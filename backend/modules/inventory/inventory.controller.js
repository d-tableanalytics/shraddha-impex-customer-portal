import { Product } from '../../models/Product.js';
import StockBalance from '../../models/StockBalance.js';
import StockHealth from '../../models/StockHealth.js';
import { allowedBrands, canAccessBrand } from '../../utils/brandAccess.js';
import { bifurcateSku } from '../../utils/bookingBifurcation.js';
import { hasPermission, PERMISSIONS } from '../../middlewares/rbac.js';
import { recordAudit } from '../../utils/auditLog.js';
import { registerMsilCode } from '../../utils/msilRegistry.js';
import { msilAppliesTo } from '../../utils/msilVisibility.js';
import { prefixMatch } from '../../utils/searchQuery.js';
import { readStock } from '../../utils/stockAvailability.js';
import { recomputeHealthForSkus } from './health.service.js';
import {
  checkSkuAvailability, createSku, renameSku, deleteSku, skuReferences,
} from './sku.service.js';

/**
 * Inventory master reads and planning-parameter maintenance (Module M1).
 *
 * This is the unified replacement for the per-brand product endpoints. Because
 * all three brands now live in one collection, brand scoping is a single `$in`
 * clause and paging is done by the database — the previous implementation had
 * to fetch (skip + limit) rows from each of three collections, concatenate,
 * re-sort in JavaScript and slice.
 *
 * Deliberately NOT here (later modules own them):
 *   • balances and movements   → M3
 *   • Max Level, %, health band → M4
 * The list therefore reports quantities from the legacy product fields and no
 * health at all. Adding a half-computed band now would be worse than none.
 */

// Sort keys accepted by the list, mapped to Mongo sort specs. Allow-listed so a
// caller cannot sort by an unindexed field and table-scan the collection.
const SORT_SPECS = {
  'sku-asc': { skuCode: 1 },
  'sku-desc': { skuCode: -1 },
  // Sorts on the SAME stored field the rows display — see
  // utils/stockAvailability.js. This is `{ brand: 1, availableForSale: -1 }`
  // on the schema, so the sort is served by an index rather than a $lookup
  // across the whole catalogue.
  'stock-asc': { availableForSale: 1 },
  'stock-desc': { availableForSale: -1 },
  'updated-desc': { updatedAt: -1 },
};


// Fields a caller may change through the master API. Everything else is either
// identity that must not drift or a balance that only the stock ledger may
// touch (BR-03) — passing req.body wholesale to the model is what let an admin
// write the four stock counters into an inconsistent state before.
const PLANNING_FIELDS = [
  // Identity-adjacent but NOT the business key: nothing stores the MSIL code as
  // a foreign key, so unlike skuCode it can simply be edited. It is checked for
  // uniqueness below, because the Fresh Inventory sheet finds a product BY MSIL
  // code and one code pointing at two SKUs imports nothing.
  'msilCode',
  'description',
  'uom',
  'itemParameter',
  'currentSeason',
  'leadTime',
  'safetyFactor',
  'moq',
  'vendorName',
  'status',
  'category',
];

// The SKU → box number mapping. NOT in PLANNING_FIELDS, because it is not a
// planning input and does not carry the same permission: it is the physical
// picking location quoted on every PO, so only MANAGE_BOX_NUMBER (Admin) may
// set it. Handled on its own below so a caller without that permission gets a
// 403 saying why, rather than having the field silently dropped from a save
// that otherwise succeeds.
const BOX_NUMBER_FIELD = 'boxNo';

/**
 * Normalise a submitted box number, or throw for an invalid one.
 *
 * Empty string means "no mapping" and is stored as null, so a cleared field and
 * a never-set field read identically everywhere downstream.
 */
const normaliseBoxNo = (raw) => {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new Error('Box number must be text.');
  }
  const value = String(raw).trim();
  if (!value) return null;
  if (value.length > 40) throw new Error('Box number cannot be longer than 40 characters.');
  return value;
};

// Nested planning inputs, handled separately so a partial update does not wipe
// the siblings it did not mention.
const DAC_KEYS = ['low', 'normal', 'peak'];

// Non-negative numerics. Zero is meaningful (it means "not set" for lead time
// and safety factor), negatives never are.
const NUMERIC_FIELDS = ['leadTime', 'safetyFactor', 'moq'];

// Derived from the schema so the API and the model can never disagree about
// what a valid value is.
const PRODUCT_STATUSES = Product.schema.path('status').enumValues;
const SEASONS = Product.schema.path('currentSeason').enumValues.filter(Boolean);

/**
 * Coerce a query-string value to a plain string, or undefined.
 *
 * Express parses the query string with `qs` in extended mode, so
 * `?status[$ne]=Active` arrives as the OBJECT `{ $ne: 'Active' }`. Assigning
 * that straight into a Mongo filter injects an operator. Every value that
 * reaches a query must pass through here first — `sort` is allow-listed and
 * `limit`/`page` go through Number(), which are equally safe, but anything
 * free-text needs this.
 */
const asString = (value) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value.trim() || undefined;
  // Arrays and objects are the injection shapes — reject rather than coerce,
  // so `?category[$ne]=x` becomes "no category filter" and never an operator.
  return undefined;
};

/**
 * Shape a product document for the API.
 *
 * Balances come from the product document itself, through the SHARED reader in
 * utils/stockAvailability.js — the same function the Product Catalogue uses, so
 * the two screens cannot print different numbers for the same SKU. See that
 * file for why the product document is the authoritative side and what this
 * does not fix.
 *
 * The screens that are ABOUT the ledger — Stock Ledger, Health, Adjustments,
 * Counts, Reconciliation — still read the projection. A discrepancy belongs
 * there, where somebody can act on it.
 */
const shapeItem = (doc, { showMsil }) => {
  const { onHand, reserved, available, inTransit } = readStock(doc);
  return {
    id: doc._id,
    skuCode: doc.skuCode,
    msilCode: showMsil ? (doc.msilCode || null) : null,
    brand: doc.brand,
    description: doc.description || null,
    category: Array.isArray(doc.category) ? doc.category : [],
    uom: doc.uom || 'PCS',
    status: doc.status,
    moq: doc.moq ?? 0,
    boxNo: doc.boxNo || null,
    vendorName: doc.vendorName || null,
    // Planning inputs — the values M4 will derive Max Level from.
    planning: {
      dailyAvgConsumption: {
        low: doc.dailyAvgConsumption?.low ?? 0,
        normal: doc.dailyAvgConsumption?.normal ?? 0,
        peak: doc.dailyAvgConsumption?.peak ?? 0,
      },
      currentSeason: doc.currentSeason || null,
      leadTime: doc.leadTime ?? 0,
      safetyFactor: doc.safetyFactor ?? 0,
      itemParameter: doc.itemParameter || null,
    },
    // The authoritative, bookable position — see utils/stockAvailability.js.
    balances: {
      onHand,
      reserved,
      available,
      inTransit,
    },
    // Whether this SKU has the inputs a health calculation needs. Computed here
    // rather than stored — M4 owns the real projection with its reason list.
    // Surfaced now because ~90% of the catalogue is missing these, and the list
    // is unusable without a way to see which rows are plannable.
    hasPlanningInputs: Boolean(
      (doc.leadTime ?? 0) > 0 &&
      (doc.dailyAvgConsumption?.[String(doc.currentSeason || 'Normal').toLowerCase()] ?? 0) > 0,
    ),
    updatedAt: doc.updatedAt,
  };
};

/** Ceiling on one lookup. Large enough for a real sheet, bounded all the same. */
const LOOKUP_MAX = 5000;

/**
 * POST /api/v1/inventory/items/lookup
 *
 * Given a list of SKU codes, report what the catalogue holds for each.
 *
 * READ ONLY. Nothing is created, nothing is staged, no import job exists — this
 * answers "what have I actually got for these codes" and stops there. It is
 * deliberately NOT the import pipeline: that one writes, and a person checking a
 * supplier's list against their own stock should not have to go near something
 * that can change it.
 *
 * A code that is not in the catalogue is RETURNED, marked as missing, rather
 * than dropped. Silence would read as "found it, zero stock", which is the one
 * answer this must never give by accident.
 */
export const lookupItems = async (req, res, next) => {
  try {
    const brands = allowedBrands(req.user);
    if (brands.length === 0) return res.status(200).json({ success: true, data: [], summary: null });

    const raw = Array.isArray(req.body?.skuCodes) ? req.body.skuCodes : null;
    if (!raw || raw.length === 0) {
      return res.status(400).json({ success: false, message: 'Send a skuCodes array.' });
    }

    // Order is preserved so the preview reads in the order of the uploaded file.
    const seen = new Set();
    const codes = [];
    for (const c of raw) {
      const code = typeof c === 'string' ? c.trim() : String(c ?? '').trim();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      codes.push(code);
      if (codes.length >= LOOKUP_MAX) break;
    }
    if (codes.length === 0) {
      return res.status(400).json({ success: false, message: 'No usable SKU codes were found in the file.' });
    }

    const showMsil = msilAppliesTo(req.user);
    const [products, health] = await Promise.all([
      // The stock fields come from the product itself, through the shared
      // reader — the same figures this SKU shows on the master list and in the
      // catalogue. Reading the balance projection here reported a different
      // quantity for the same SKU depending on which screen asked.
      Product.find(
        { skuCode: { $in: codes }, brand: { $in: brands } },
        'skuCode brand msilCode description uom status '
        + 'totalAvailableQuantity bookedQuantity availableForSale inTransitQty',
      ).lean(),
      StockHealth.find({ skuCode: { $in: codes }, brand: { $in: brands } }, 'skuCode band').lean(),
    ]);

    const P = new Map(products.map((p) => [p.skuCode, p]));
    const H = new Map(health.map((h) => [h.skuCode, h]));

    const data = codes.map((code) => {
      const p = P.get(code);
      if (!p) return { skuCode: code, found: false };
      const { onHand, reserved, available } = readStock(p);
      return {
        skuCode: code,
        found: true,
        brand: p.brand,
        msilCode: showMsil ? (p.msilCode || null) : null,
        description: p.description || null,
        uom: p.uom || 'PCS',
        status: p.status,
        onHand,
        reserved,
        available,
        band: H.get(code)?.band ?? null,
      };
    });

    const found = data.filter((d) => d.found);
    res.status(200).json({
      success: true,
      data,
      summary: {
        requested: raw.length,
        unique: codes.length,
        found: found.length,
        missing: data.length - found.length,
        totalAvailable: found.reduce((n, d) => n + d.available, 0),
        truncated: raw.length > LOOKUP_MAX,
      },
    });
  } catch (error) { next(error); }
};

/**
 * GET /api/v1/inventory/items
 * Paginated, filtered inventory list across every brand the caller may see.
 */
/**
 * Build the product query from the request's filters.
 *
 * Shared by the list and the select-all codes endpoint, so "everything matching
 * my filter" can never mean something different from what the table is showing.
 *
 * Returns { query } on success, or { error } describing what to send back.
 */
const buildItemQuery = (req) => {
  const brands = allowedBrands(req.user);
  // A user with no brand access matches nothing rather than everything — the
  // same deliberate choice brandFilter() makes.
  if (brands.length === 0) return { empty: true };

  const showMsil = msilAppliesTo(req.user);
  const query = { brand: { $in: brands } };

  const brandParam = asString(req.query.brand);
  if (brandParam) {
    // Reject rather than silently ignore a brand the caller cannot see.
    if (!canAccessBrand(req.user, brandParam)) {
      return { error: { status: 403, message: 'Access to this brand is restricted for your account.' } };
    }
    query.brand = brandParam;
  }

  const category = asString(req.query.category);
  if (category) query.category = category;

  // Enum-constrained, so validate rather than trust — an unrecognised value is
  // a client error, not something to silently ignore.
  const status = asString(req.query.status);
  if (status) {
    if (!PRODUCT_STATUSES.includes(status)) {
      return { error: { status: 400, message: `Status must be one of: ${PRODUCT_STATUSES.join(', ')}.` } };
    }
    query.status = status;
  }

  const search = asString(req.query.search);
  const anchored = prefixMatch(search);
  if (anchored) {
    query.$or = [{ skuCode: anchored }];
    if (showMsil) query.$or.push({ msilCode: anchored });
  }

  return { query, showMsil, filtered: Boolean(search || category || status || brandParam) };
};

/**
 * GET /api/v1/inventory/items/codes
 *
 * Every SKU code matching the current filter, and nothing else. This is what
 * the table's select-all checkbox uses: the list endpoint pages at 200, so
 * without this "select everything matching" would mean 40+ round trips to
 * learn what the user already asked for in one filter.
 */
export const listItemCodes = async (req, res, next) => {
  try {
    const built = buildItemQuery(req);
    if (built.empty) return res.status(200).json({ success: true, data: [], total: 0 });
    if (built.error) {
      return res.status(built.error.status).json({ success: false, message: built.error.message });
    }

    const total = await Product.countDocuments(built.query);
    if (total > SELECT_ALL_MAX) {
      return res.status(413).json({
        success: false,
        code: 'TOO_MANY_MATCHES',
        message: `${total.toLocaleString()} SKUs match this filter, which is more than the `
          + `${SELECT_ALL_MAX.toLocaleString()} that can be selected at once. Narrow the filter first.`,
      });
    }

    const rows = await Product.find(built.query, 'skuCode').sort({ skuCode: 1 }).lean();
    res.status(200).json({
      success: true,
      data: rows.map((r) => r.skuCode).filter(Boolean),
      total,
    });
  } catch (error) {
    next(error);
  }
};

export const listItems = async (req, res, next) => {
  try {
    const built = buildItemQuery(req);
    if (built.empty) {
      return res.status(200).json({
        success: true,
        data: [],
        pagination: { total: 0, page: 1, pages: 1, limit: 0 },
        totals: { catalogue: 0 },
      });
    }
    if (built.error) {
      return res.status(built.error.status).json({ success: false, message: built.error.message });
    }
    const { query, showMsil } = built;
    const brands = allowedBrands(req.user);

    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 200);
    const page = Math.max(Number(req.query.page) || 1, 1);
    // Allow-listed: an unknown or object-valued sort falls back to the default
    // rather than reaching the database.
    const sortSpec = SORT_SPECS[asString(req.query.sort)] || SORT_SPECS['sku-asc'];

    // Every sort, stock included, now orders on a STORED product field, so
    // all of them page straight off an index — no $lookup across the catalogue.
    // See utils/stockAvailability.js for why the stored figure is the one the
    // list both sorts by and displays.
    const findDocs = Product.find(query).sort(sortSpec).skip((page - 1) * limit).limit(limit).lean();

    const [docs, total, catalogue] = await Promise.all([
      findDocs,
      Product.countDocuments(query),
      // Unfiltered count for the KPI tile — describes the catalogue, not the
      // current search. Skipped when there is no filter, since it is the same
      // number we already have.
      built.filtered
        ? Product.countDocuments({ brand: { $in: brands } })
        : Promise.resolve(null),
    ]);

    res.status(200).json({
      success: true,
      data: docs.map((d) => shapeItem(d, { showMsil })),
      pagination: {
        total,
        page,
        pages: Math.ceil(total / limit) || 1,
        limit,
      },
      totals: { catalogue: catalogue ?? total },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * THE ONE PRODUCT A REQUEST ABOUT `:sku` MEANS.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS EXISTS
 * ---------------------------------------------------------------------------
 *
 * A SKU code is NOT unique on its own. The unique index is `{ brand, skuCode }`
 * (models/Product.js), the Add form warns when a code is already claimed by
 * another brand (`checkSkuAvailable` -> `otherBrands`), and `deleteItem` and
 * `renameItemCode` below both REFUSE to act without a brand, in as many words:
 * "a code can exist under more than one".
 *
 * The read and edit handlers did not. They asked
 *
 *     Product.findOne({ skuCode: req.params.sku, brand: { $in: allowedBrands } })
 *
 * which answers with whichever document the index yields first. For a code held
 * by two brands that is a coin toss, and `updatePlanning` then WROTE to the
 * product it won — so editing the Ko-ken SKU's MSIL code could move the BIX
 * product's code instead, leaving both wrong and the response reporting the
 * brand the caller never asked for.
 *
 * That is worse than a stale read, because the master is where every other
 * screen now reads the code from (utils/msilResolver.js resolves bookings,
 * indents, documents and mails against it). One mis-targeted write propagates
 * to every record of the brand it landed on.
 *
 * ---------------------------------------------------------------------------
 * THE RULE
 * ---------------------------------------------------------------------------
 *
 *   brand given      -> that brand, or 404. Checked against the caller's own
 *                       brand access first, so naming a brand they may not see
 *                       is a 404 like any other, never a probe.
 *   brand omitted,
 *     one match      -> that one. This is almost every SKU, and the reason the
 *                       brand stays OPTIONAL rather than required: making it
 *                       mandatory would break every existing caller for a
 *                       hazard that does not apply to them.
 *     several        -> 400, naming the brands. Refusing is the whole point:
 *                       picking one silently is the defect.
 *     none           -> 404.
 *
 * `resolveBrand` in adjustment.controller.js is the STRICTER sibling of this:
 * the adjust and pricing endpoints make the brand mandatory outright. They
 * could, because they were written with it; the handlers here could not,
 * because callers without a brand already existed and a code only one brand
 * holds has no ambiguity to resolve. Both answer 404 rather than 403 for a brand the
 * caller may not see, for the same reason.
 *
 * Returns the mongoose DOCUMENT (for the handler that saves it) or a lean
 * object, and `null` once it has already answered on `res`.
 */
const resolveRequestedSku = async (req, res, { lean = false } = {}) => {
  const brands = allowedBrands(req.user);
  const skuCode = req.params.sku;
  const asked = asString(req.query?.brand) ?? asString(req.body?.brand);

  if (asked) {
    // Brand access first: an unauthorised brand answers 404, exactly as an
    // unknown SKU does, so this cannot be used to learn which brands exist.
    if (!canAccessBrand(req.user, asked)) {
      res.status(404).json({ success: false, message: 'Product not found' });
      return null;
    }
    // Matched against the caller's own canonical names rather than the string
    // as typed, so 'koken', 'Koken' and the brand key all find the same brand.
    const match = brands.find((b) => b.toLowerCase() === String(asked).toLowerCase());
    const q = Product.findOne({ skuCode, brand: match ?? asked });
    const doc = lean ? await q.lean() : await q;
    if (!doc) {
      res.status(404).json({ success: false, message: 'Product not found' });
      return null;
    }
    return doc;
  }

  // No brand named. Read every candidate the caller may see rather than one, so
  // an ambiguous code can be DETECTED instead of silently resolved.
  const q = Product.find({ skuCode, brand: { $in: brands } });
  const found = lean ? await q.lean() : await q;

  if (found.length === 0) {
    res.status(404).json({ success: false, message: 'Product not found' });
    return null;
  }
  if (found.length > 1) {
    res.status(400).json({
      success: false,
      message: `Give the brand of the SKU — ${skuCode} exists under `
        + `${found.map((p) => p.brand).join(' and ')}.`,
    });
    return null;
  }
  return found[0];
};

/**
 * GET /api/v1/inventory/items/:sku
 * Single item detail. Answers 404 rather than 403 for a brand the caller cannot
 * see, so the endpoint cannot be used to probe which SKUs exist.
 *
 * `?brand=` is optional and disambiguates a code two brands share — see
 * resolveRequestedSku().
 */
export const getItem = async (req, res, next) => {
  try {
    const doc = await resolveRequestedSku(req, res, { lean: true });
    if (!doc) return undefined;

    return res.status(200).json({
      success: true,
      data: shapeItem(doc, {
        showMsil: msilAppliesTo(req.user),
      }),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/v1/inventory/items/:sku/bookings
 *
 * SKU-WISE BOOKING BIFURCATION — the split across every booking for one SKU:
 *
 *   totalBookedQty = allocatedQty + pendingIndentQty
 *
 * The question the inventory side has to ask and no booking-level figure can
 * answer: "of the units people are waiting for on this SKU, how many are
 * covered by stock we have set aside, and how many still need buying". It is
 * the number that decides whether to raise a purchase order, and it is NOT the
 * same as `availableForSale`, which is unreserved stock nobody has claimed.
 * The two are reported side by side here precisely so they stop being treated
 * as interchangeable.
 *
 * Derived by utils/bookingBifurcation.js from the booking rows and the live
 * reservations — the same two sources, read the same way, as the booking-wise
 * split on the sales desk and in the customer's own Order History. Sum one
 * SKU's bookings here and you get what each of those screens shows for it.
 *
 * Brand-scoped: an inaccessible SKU is a 404, never an empty split, so the
 * answer can never read as "nobody has booked this" when it means "not yours".
 *
 * Read-only. On VIEW_INVENTORY, the permission that already governs knowing
 * what stock exists — this adds no commercial information to it, only how the
 * same units are spoken for.
 */
export const getItemBookings = async (req, res, next) => {
  try {
    const brands = allowedBrands(req.user);
    // Disambiguated like getItem: the panel reports a brand and a product name
    // beside the split, and reporting the wrong brand's is how a reader
    // concludes the figures belong to the product they were looking at.
    const doc = await resolveRequestedSku(req, res, { lean: true });
    if (!doc) return undefined;

    const split = await bifurcateSku(doc.skuCode, brands);

    res.status(200).json({
      success: true,
      data: {
        ...split,
        brand: doc.brand,
        productName: doc.description || null,
        /*
         * UNRESERVED stock — what is left to sell to the NEXT customer. Sent
         * alongside the split, and named differently from it, because the
         * whole point of the bifurcation is that this figure and
         * `allocatedQty` are not the same thing and must never be added
         * together or swapped for one another.
         */
        availableForSale: doc.availableForSale ?? 0,
        reservedAgainstBookings: doc.bookedQuantity ?? 0,
        physicalStock: doc.totalAvailableQuantity ?? 0,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /api/v1/inventory/items/:sku/planning
 *
 * Maintains the planning INPUTS. Deliberately cannot touch a balance field
 * (BR-03) — those move only through the stock ledger, and letting them be set
 * here would recreate exactly the inconsistency the audit found.
 *
 * `brand` in the body is honoured and NOT guessed. This handler WRITES, so
 * resolving an ambiguous code to "whichever product came back first" put the
 * edit on a different brand's product — see resolveRequestedSku() for what that
 * cost. `brand` is already in PLANNING_FIELDS' blind spot (it is not settable),
 * so sending it only ever selects which product is being edited.
 */
export const updatePlanning = async (req, res, next) => {
  try {
    const doc = await resolveRequestedSku(req, res);
    if (!doc) return undefined;

    const updates = {};
    const errors = [];

    for (const field of PLANNING_FIELDS) {
      if (!(field in req.body)) continue;
      updates[field] = req.body[field];
    }

    // ── Box number, on its own permission ───────────────────────────────────
    // The UI disables the field for everyone but an Admin, but the UI is never
    // the control: an Inventory Manager posting the field directly is refused
    // here. A no-op submission (same value re-sent by a form that renders the
    // field read-only) is allowed through so a planning save is not blocked by
    // a value nobody is actually changing.
    let boxNoChange = null;
    if (BOX_NUMBER_FIELD in req.body) {
      let nextBoxNo;
      try {
        nextBoxNo = normaliseBoxNo(req.body[BOX_NUMBER_FIELD]);
      } catch (e) {
        errors.push(e.message);
      }

      if (nextBoxNo !== undefined && nextBoxNo !== (doc.boxNo ?? null)) {
        if (!hasPermission(req.user, PERMISSIONS.MANAGE_BOX_NUMBER)) {
          return res.status(403).json({
            success: false,
            message:
              'Only an administrator can add or change a box number. '
              + 'The rest of your changes were not saved — resubmit without the box number.',
          });
        }
        updates[BOX_NUMBER_FIELD] = nextBoxNo;
        boxNoChange = { from: doc.boxNo ?? null, to: nextBoxNo };
      }
    }

    // Nested consumption figures, merged so a partial update keeps its siblings.
    if (req.body.dailyAvgConsumption && typeof req.body.dailyAvgConsumption === 'object') {
      for (const key of DAC_KEYS) {
        if (!(key in req.body.dailyAvgConsumption)) continue;
        const value = Number(req.body.dailyAvgConsumption[key]);
        if (!Number.isFinite(value) || value < 0) {
          errors.push(`Daily average consumption (${key}) must be zero or greater.`);
          continue;
        }
        updates[`dailyAvgConsumption.${key}`] = value;
      }
    }

    for (const field of NUMERIC_FIELDS) {
      if (!(field in updates)) continue;
      const value = Number(updates[field]);
      if (!Number.isFinite(value) || value < 0) {
        errors.push(`${field} must be a number greater than or equal to zero.`);
        continue;
      }
      updates[field] = value;
    }

    if ('currentSeason' in updates && updates.currentSeason !== null) {
      if (!SEASONS.includes(updates.currentSeason)) {
        errors.push(`Current season must be one of: ${SEASONS.join(', ')}.`);
      }
    }

    if ('status' in updates && !PRODUCT_STATUSES.includes(updates.status)) {
      errors.push(`Status must be one of: ${PRODUCT_STATUSES.join(', ')}.`);
    }

    // BR-06: a SKU still holding or owing stock cannot be retired, or its
    // balance would vanish from every report while remaining in the ledger.
    //
    // The guard is on the TARGET state and the live balance — not on the state
    // being left. An earlier version only fired when transitioning away from
    // Active, which let Inactive → Discontinued through with stock on hand.
    if (updates.status && updates.status !== 'Active') {
      // READ FROM THE M3 PROJECTION, NOT THE PRODUCT DOCUMENT.
      //
      // This is a SAFETY FENCE, not a displayed figure, and it stays on the
      // ledger deliberately even though the screens now show the product's own
      // position (see utils/stockAvailability.js). The two can disagree, and
      // for retiring a SKU the conservative side is the right one: a product
      // whose movement history still shows stock must not be retired and
      // vanish from every report while those movements remain.
      //
      // The message below names the ledger as its source, so a blocked retire
      // cannot read as a contradiction of the balance shown on the row.
      //
      // Summed across locations: the product is retired as a whole, so stock
      // anywhere blocks it.
      const [bal] = await StockBalance.aggregate([
        { $match: { skuCode: doc.skuCode, brand: doc.brand } },
        { $group: { _id: null, onHand: { $sum: '$onHand' }, reserved: { $sum: '$reserved' } } },
      ]);
      const onHand = bal?.onHand ?? 0;
      const reserved = bal?.reserved ?? 0;
      if (onHand !== 0 || reserved > 0) {
        errors.push(
          `Cannot set status to ${updates.status} while the stock ledger still `
          + `holds a position for this SKU (on hand ${onHand}, reserved ${reserved}). `
          + 'This is the ledger position, which can differ from the balance shown '
          + 'on the row. Clear it first.',
        );
      }
    }

    // An MSIL code may be cleared, but it may not be pointed at a second SKU.
    if ('msilCode' in updates) {
      const msil = String(updates.msilCode ?? '').trim();
      updates.msilCode = msil === '' ? null : msil;
      if (updates.msilCode) {
        const escaped = updates.msilCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const clash = await Product.findOne(
          { msilCode: { $regex: `^${escaped}$`, $options: 'i' }, _id: { $ne: doc._id } },
          'skuCode brand',
        ).lean();
        if (clash) {
          errors.push(
            `MSIL code ${updates.msilCode} already belongs to ${clash.skuCode} (${clash.brand}). `
            + 'Two SKUs sharing one MSIL code cannot be told apart by the Fresh Inventory import.',
          );
        }
      }
    }

    if ('category' in updates) {
      updates.category = Array.isArray(updates.category)
        ? updates.category.map((c) => String(c).trim()).filter(Boolean)
        : String(updates.category).split(',').map((c) => c.trim()).filter(Boolean);
    }

    if (errors.length) {
      return res.status(400).json({ success: false, message: errors.join(' '), errors });
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, message: 'No editable fields supplied.' });
    }

    // Before/after detail so the trail answers "what changed", not just "it was
    // edited" — the same shape the sales controller records for booking edits.
    const before = {};
    for (const key of Object.keys(updates)) {
      before[key] = key.startsWith('dailyAvgConsumption.')
        ? doc.dailyAvgConsumption?.[key.split('.')[1]]
        : doc[key];
    }

    const updated = await Product.findOneAndUpdate(
      { _id: doc._id },
      { $set: updates },
      { new: true, runValidators: true },
    ).lean();

    // A code moved onto this SKU has to be on the allowlist booking checks, or
    // the edit leaves the SKU unorderable by the very customers the code is
    // for. Registering only ADDS: a code somebody deliberately set to Inactive
    // stays Inactive. See utils/msilRegistry.js.
    if (updates.msilCode) await registerMsilCode(updated.msilCode);

    await recordAudit(
      req.user,
      'Inventory Planning Updated',
      `Planning parameters updated for ${doc.brand} ${doc.skuCode}.`,
      req,
      { meta: { skuCode: doc.skuCode, brand: doc.brand, before, after: updates } },
    );

    // A box number change gets its OWN trail entry, separate from the planning
    // one above. It is expected to be rare and it changes what the warehouse
    // picks and what every subsequent PO quotes, so "when did this SKU move
    // box, and who moved it" has to be answerable without reading the diff of
    // an unrelated planning edit.
    if (boxNoChange) {
      await recordAudit(
        req.user,
        'Box Number Updated',
        `Box number for ${doc.brand} ${doc.skuCode} changed from `
        + `${boxNoChange.from ?? 'none'} to ${boxNoChange.to ?? 'none'}. `
        + 'Subsequent POs will quote the new box number.',
        req,
        { meta: { skuCode: doc.skuCode, brand: doc.brand, ...boxNoChange } },
      );
    }

    // HEALTH TRIGGER 2 of 3 — BR-04. Lead time, consumption, season, safety
    // factor and status all feed Max Level, so an edit here changes the band.
    // Recomputed synchronously so the response the caller receives already
    // reflects the new classification.
    await recomputeHealthForSkus([doc.skuCode], { brand: doc.brand });

    res.status(200).json({
      success: true,
      data: shapeItem(updated, {
        showMsil: msilAppliesTo(req.user),
      }),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/v1/inventory/categories
 * Distinct categories across the caller's permitted brands, for the filter.
 *
 * Query: brand (optional) — narrows to that one brand's categories, for the
 * dependent Brand -> Category filter on the dashboard. Still checked against
 * the caller's own brand scope, the same way every other brand-filtered read
 * in this controller is.
 */
export const listCategories = async (req, res, next) => {
  try {
    const brands = allowedBrands(req.user);
    if (brands.length === 0) {
      return res.status(200).json({ success: true, data: [] });
    }

    const brand = typeof req.query.brand === 'string' ? req.query.brand.trim() : '';
    if (brand && !canAccessBrand(req.user, brand)) {
      return res.status(403).json({
        success: false,
        message: 'Access to this brand is restricted for your account.',
      });
    }

    const raw = await Product.distinct('category', { brand: brand || { $in: brands } });
    const categories = [...new Set(raw.filter(Boolean).map((c) => String(c).trim()))].sort();

    res.status(200).json({ success: true, data: categories });
  } catch (error) {
    next(error);
  }
};

/**
 * Apply one set of planning values to many SKUs at once (Module M1).
 *
 * The case this exists for is the seasonal switch: when the season turns, every
 * SKU in a category moves from Normal to Peak together. Doing that one row at a
 * time is 400 round trips and 400 audit rows for what is a single business
 * decision.
 *
 * DELIBERATELY NARROWER THAN THE SINGLE-SKU EDIT. Only the fields that are
 * genuinely uniform across a selection can be set here — season, lead time,
 * safety factor, MOQ, status, vendor. Per-SKU identity (description, box no,
 * item parameter, category) and the consumption figures are excluded: writing
 * one consumption rate across a mixed selection would silently destroy the
 * per-SKU rates that Max Level depends on, and the damage would only surface
 * later as wrong bands.
 */
const BULK_FIELDS = ['currentSeason', 'leadTime', 'safetyFactor', 'moq', 'status', 'vendorName'];

/** How many SKUs one call may touch. Beyond this, use an import. */
const BULK_MAX = 500;

/** Ceiling on a single select-all, so one checkbox cannot pull the whole catalogue. */
const SELECT_ALL_MAX = 10000;

export const bulkUpdatePlanning = async (req, res, next) => {
  try {
    const brands = allowedBrands(req.user);

    const skuCodes = Array.isArray(req.body?.skuCodes)
      ? [...new Set(req.body.skuCodes.map((s) => String(s).trim()).filter(Boolean))]
      : [];
    if (skuCodes.length === 0) {
      return res.status(400).json({ success: false, message: 'Select at least one SKU.' });
    }
    if (skuCodes.length > BULK_MAX) {
      return res.status(400).json({
        success: false,
        message: `A bulk edit is limited to ${BULK_MAX} SKUs at once. Use an import for larger changes.`,
      });
    }

    // ── Validate the single value set, once ─────────────────────────────────
    const updates = {};
    const errors = [];

    for (const field of BULK_FIELDS) {
      if (!(field in req.body)) continue;
      updates[field] = req.body[field];
    }

    for (const field of NUMERIC_FIELDS) {
      if (!(field in updates)) continue;
      const value = Number(updates[field]);
      if (!Number.isFinite(value) || value < 0) {
        errors.push(`${field} must be a number greater than or equal to zero.`);
        continue;
      }
      updates[field] = value;
    }

    if ('currentSeason' in updates && updates.currentSeason !== null
        && !SEASONS.includes(updates.currentSeason)) {
      errors.push(`Current season must be one of: ${SEASONS.join(', ')}.`);
    }
    if ('status' in updates && !PRODUCT_STATUSES.includes(updates.status)) {
      errors.push(`Status must be one of: ${PRODUCT_STATUSES.join(', ')}.`);
    }
    if (errors.length) {
      return res.status(400).json({ success: false, message: errors.join(' '), errors });
    }
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, message: 'No editable fields supplied.' });
    }

    // ── Resolve the selection within the caller's brands ────────────────────
    const docs = await Product.find(
      { skuCode: { $in: skuCodes }, brand: { $in: brands } },
      'skuCode brand currentSeason leadTime safetyFactor moq status vendorName',
    ).lean();

    const found = new Set(docs.map((d) => d.skuCode));
    // Named rather than counted: "3 not updated" leaves the user guessing which.
    const skipped = skuCodes.filter((s) => !found.has(s));

    // ── BR-06, evaluated per SKU against the ledger ─────────────────────────
    // Retiring in bulk must not become a way around the guard that stops a
    // single SKU being retired with stock. One aggregate for the whole
    // selection rather than a query per row.
    const blocked = [];
    if (updates.status && updates.status !== 'Active') {
      const held = await StockBalance.aggregate([
        { $match: { skuCode: { $in: [...found] }, brand: { $in: brands } } },
        { $group: { _id: '$skuCode', onHand: { $sum: '$onHand' }, reserved: { $sum: '$reserved' } } },
        { $match: { $or: [{ onHand: { $ne: 0 } }, { reserved: { $gt: 0 } }] } },
      ]);
      for (const h of held) blocked.push({ skuCode: h._id, onHand: h.onHand, reserved: h.reserved });
    }
    const blockedSet = new Set(blocked.map((b) => b.skuCode));
    const targets = docs.filter((d) => !blockedSet.has(d.skuCode));

    if (targets.length === 0) {
      return res.status(400).json({
        success: false,
        message: blocked.length
          ? 'Every selected SKU still holds stock and cannot be retired.'
          : 'None of the selected SKUs are within the brands you can access.',
        blocked, skipped,
      });
    }

    const result = await Product.updateMany(
      { _id: { $in: targets.map((d) => d._id) } },
      { $set: updates },
      { runValidators: true },
    );

    // ONE audit row for one decision, carrying the per-SKU before values so the
    // change is still reversible from the trail. A row per SKU would bury the
    // fact that this was a single deliberate action.
    await recordAudit(
      req.user,
      'Inventory Planning Bulk Updated',
      `Planning parameters updated for ${result.modifiedCount} SKU(s): ` +
      `${Object.entries(updates).map(([k, v]) => `${k}=${v}`).join(', ')}.`,
      req,
      {
        meta: {
          fields: updates,
          matched: targets.length,
          modified: result.modifiedCount,
          before: targets.map((d) => {
            const prev = { skuCode: d.skuCode, brand: d.brand };
            for (const k of Object.keys(updates)) prev[k] = d[k];
            return prev;
          }),
          blocked, skipped,
        },
      },
    );

    // Every bulk field feeds Max Level, so the bands must be re-projected.
    // Grouped by brand because the projection is scoped per brand.
    const byBrand = targets.reduce((acc, d) => {
      (acc[d.brand] ||= []).push(d.skuCode);
      return acc;
    }, {});
    for (const [brand, skus] of Object.entries(byBrand)) {
      await recomputeHealthForSkus(skus, { brand });
    }

    res.status(200).json({
      success: true,
      data: {
        matched: targets.length,
        modified: result.modifiedCount,
        applied: updates,
        // Not errors — the caller asked for these and deserves to know why the
        // number it gets back is smaller than the number it sent.
        blocked,
        skipped,
      },
    });
  } catch (error) {
    next(error);
  }
};

export default { listItems, getItem, updatePlanning, bulkUpdatePlanning, listCategories };

/* ── SKU lifecycle (M1) ─────────────────────────────────────────────────────
 *
 * Adding a catalogue entry and removing one. EDITING is updatePlanning() above
 * — it already validates every field, honours the box-number permission,
 * guards retirement against live stock and recomputes the band, and a second
 * edit path would be a second copy of all four to keep in step.
 *
 * The rules themselves live in sku.service.js; these are the HTTP shell.
 */

const skuFail = (error, res, next) => {
  if (error?.status) {
    return res.status(error.status).json({
      success: false,
      message: error.message,
      code: error.code,
      ...(error.existing ? { existing: error.existing } : {}),
      ...(error.references ? { references: error.references } : {}),
    });
  }
  return next(error);
};

/**
 * GET /api/v1/inventory/items/available?skuCode=&brand=&msilCode=
 *
 * The duplicate check, on its own endpoint so the Add form can ask BEFORE the
 * user has filled in the rest. Asking the same question the save asks — same
 * function, not a second implementation — is what stops the form saying a code
 * is free and the save then refusing it.
 */
export const checkSkuAvailable = async (req, res, next) => {
  try {
    const skuCode = asString(req.query.skuCode);
    if (!skuCode) {
      return res.status(400).json({ success: false, message: 'Give a skuCode to check.' });
    }
    const brand = asString(req.query.brand) ?? null;
    const result = await checkSkuAvailability({
      skuCode, brand, msilCode: asString(req.query.msilCode) ?? null,
    });
    res.status(200).json({ success: true, ...result });
  } catch (error) { skuFail(error, res, next); }
};

/**
 * POST /api/v1/inventory/items
 *
 * Create one SKU. Refuses a duplicate — case-insensitively, because `14405m-10`
 * and `14405M-10` are the same part to everyone who will ever type either.
 */
export const createItem = async (req, res, next) => {
  try {
    const { product, brand, warnings } = await createSku({
      payload: req.body ?? {},
      actor: req.user,
      allowedBrandList: allowedBrands(req.user),
    });

    await recordAudit(
      req.user,
      'Inventory Master Updated',
      `SKU ${product.skuCode} created under ${brand}.`,
      req,
      { meta: { skuCode: product.skuCode, brand, created: true } },
    );

    // A new SKU has planning inputs, so it has a band from the moment it
    // exists — without this it would sit Unknown until the next rebuild and
    // read as a data problem rather than a new row.
    await recomputeHealthForSkus([product.skuCode], { brand });

    const fresh = await Product.findById(product._id).lean();
    res.status(201).json({
      success: true,
      warnings,
      data: shapeItem(fresh, {
        showMsil: msilAppliesTo(req.user),
      }),
    });
  } catch (error) { skuFail(error, res, next); }
};

/**
 * GET /api/v1/inventory/items/:sku/references?brand=
 *
 * What would break if this SKU were deleted. Read by the confirmation dialog,
 * so the person clicking Delete is told what it costs BEFORE they click it
 * rather than by the refusal afterwards.
 */
export const getItemReferences = async (req, res, next) => {
  try {
    // Same disambiguation as getItem: this reports what would break if the SKU
    // were deleted, and reporting it for the WRONG brand's product is how a
    // delete gets confirmed on the strength of another product's references.
    const product = await resolveRequestedSku(req, res, { lean: true });
    if (!product) return undefined;

    const refs = await skuReferences({ skuCode: product.skuCode, brand: product.brand });
    res.status(200).json({ success: true, skuCode: product.skuCode, brand: product.brand, ...refs });
  } catch (error) { skuFail(error, res, next); }
};

/**
 * DELETE /api/v1/inventory/items/:sku?brand=
 *
 * Removes a SKU nothing has ever referenced. Anything with history is refused
 * and the caller is pointed at Discontinued, which is what retiring a SKU has
 * always meant here — see the note at the top of sku.service.js.
 */
export const deleteItem = async (req, res, next) => {
  try {
    const brands = allowedBrands(req.user);
    // The brand is required rather than guessed: the same code can exist under
    // two brands, and deleting "whichever one we found first" is not a thing
    // this endpoint should ever do.
    const brand = asString(req.query.brand) ?? asString(req.body?.brand);
    if (!brand) {
      return res.status(400).json({
        success: false,
        message: 'Give the brand of the SKU to delete — a code can exist under more than one.',
      });
    }

    const { product, removed } = await deleteSku({
      skuCode: req.params.sku,
      brand,
      actor: req.user,
      allowedBrandList: brands,
    });

    await recordAudit(
      req.user,
      'Inventory Master Updated',
      `SKU ${product.skuCode} (${product.brand}) DELETED from the catalogue. `
      + `Nothing referenced it. Also removed: ${removed.health} health row(s), `
      + `${removed.balances} balance row(s), ${removed.alertsClosed} alert(s) closed, `
      + `${removed.productDetail} content row(s), ${removed.images} image file(s).`,
      req,
      { meta: { skuCode: product.skuCode, brand: product.brand, deleted: true, removed } },
    );

    res.status(200).json({
      success: true,
      message: `${product.skuCode} was removed from the catalogue.`,
      removed,
    });
  } catch (error) { skuFail(error, res, next); }
};

/**
 * PATCH /api/v1/inventory/items/:sku/code
 * Body: { brand, newSkuCode }
 *
 * Change a SKU's CODE — the one field updatePlanning() will not touch, because
 * it is the business key rather than a description of the part.
 *
 * Refused for a SKU anything has transacted against. The stock ledger is
 * append-only and stores the code as text, so a rename cannot be carried into
 * it; see the note on renameSku(). What this is for is fixing a code that was
 * mistyped when the SKU was created or imported.
 */
export const renameItemCode = async (req, res, next) => {
  try {
    const brand = asString(req.body?.brand);
    if (!brand) {
      return res.status(400).json({
        success: false,
        message: 'Give the brand of the SKU to rename — a code can exist under more than one.',
      });
    }

    const result = await renameSku({
      skuCode: req.params.sku,
      brand,
      newSkuCode: req.body?.newSkuCode,
      actor: req.user,
      allowedBrandList: allowedBrands(req.user),
    });

    await recordAudit(
      req.user,
      'Inventory Master Updated',
      `SKU code changed from ${result.from} to ${result.to} under ${result.brand}. `
      + `Carried across: ${result.carried.health} health row(s), ${result.carried.balances} `
      + `balance row(s), ${result.carried.productDetail} content row(s); `
      + `${result.carried.alertsClosed} alert(s) closed. Nothing had transacted against it.`,
      req,
      { meta: { from: result.from, to: result.to, brand: result.brand, carried: result.carried } },
    );

    // The band is keyed on the code, so the projection is rebuilt under the new
    // one — without this the SKU would read Unknown until the next full rebuild.
    await recomputeHealthForSkus([result.to], { brand: result.brand });

    const fresh = await Product.findOne({ skuCode: result.to, brand: result.brand }).lean();
    res.status(200).json({
      success: true,
      message: `${result.from} is now ${result.to}.`,
      from: result.from,
      to: result.to,
      carried: result.carried,
      data: shapeItem(fresh, {
        showMsil: msilAppliesTo(req.user),
      }),
    });
  } catch (error) { skuFail(error, res, next); }
};
