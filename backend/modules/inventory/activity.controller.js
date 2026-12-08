import mongoose from 'mongoose';
import { allowedBrands, canAccessBrand } from '../../utils/brandAccess.js';
import { Product } from '../../models/Product.js';
import StockBalance from '../../models/StockBalance.js';
import { getActivity, getStockSummary, ACTIVITY_TYPES } from './activity.service.js';
import { getSkuPosition } from '../../utils/stockTrail.js';
import { hasPermission } from '../../middlewares/rbac.js';
import { PERMISSIONS } from '../../config/permissions.js';

/**
 * May this reader see price amounts on the Activity Log?
 *
 * These routes are behind VIEW_STOCK_LEDGER, which is NOT a pricing grant —
 * the warehouse holds it, and §20 says the warehouse must not see prices. So
 * the price source is admitted on its own permission, checked per request and
 * passed down into the service, where it decides whether those rows exist at
 * all rather than whether they are rendered.
 *
 * VIEW_PRICING is enough. Reading what a price was changed from and to is
 * reading the schedule; MANAGE_PRICING is for rewriting it, and every holder
 * of that also needs the read.
 */
const mayReadPricing = (user) => hasPermission(user, PERMISSIONS.VIEW_PRICING)
  || hasPermission(user, PERMISSIONS.MANAGE_PRICING);

/**
 * SKU Activity Log — read endpoints.
 *
 * Read-only, like the ledger it projects. Nothing here can write, so adding the
 * screen cannot change a single stock figure.
 *
 * Brand scope is applied in the service, not here, so a caller that forgets to
 * pass it gets an empty list rather than another brand's history.
 */

// Express parses the query string with `qs` in extended mode, so
// `?activityType[$ne]=ISSUE` arrives as an object. Anything that is not a plain
// string is dropped rather than coerced, so it can never reach a Mongo filter
// as an operator.
const asString = (value) => {
  if (typeof value !== 'string') return undefined;
  return value.trim() || undefined;
};

/** Parse a date query param. Returns undefined for absent, null for invalid. */
const asDate = (value) => {
  const raw = asString(value);
  if (!raw) return undefined;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
};

const VALID_TYPES = new Set(ACTIVITY_TYPES.map((t) => t.type));

/**
 * Shared query parsing.
 *
 * `limit` is capped at 100. The feed merges two paginated sources by
 * over-fetching `skip + limit` from each (see activity.service.js), so an
 * uncapped limit or an unbounded page would turn one request into two
 * collection scans.
 */
/**
 * How many activities "recent" means, for one SKU.
 *
 * Raised from 20 to 40 on the client's request (2026-11-28). It is applied HERE
 * — as the page size handed to getActivity() — which means each source is
 * queried for the newest 40 rows FOR THIS SKU and the merge is sliced to 40.
 * It is emphatically not "fetch some activities and keep 40 of them": the SKU
 * filter is inside every source query (activity.service.js), so a SKU whose
 * last 40 movements are a year old still returns all 40.
 *
 * Nothing is deleted or truncated in the database — this is a page size, and
 * `?limit=&page=` still pages through the complete history behind it.
 */
export const RECENT_ACTIVITY_LIMIT = 40;
/** An export is a convenience, not a bulk extract. */
const EXPORT_LIMIT = Number(process.env.IMS_ACTIVITY_EXPORT_LIMIT) || 5000;

/** Exposed so the screen can state the cap rather than truncate in silence. */
export const exportLimit = EXPORT_LIMIT;

const parse = (req, { defaultLimit = RECENT_ACTIVITY_LIMIT } = {}) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || defaultLimit, 1), 100);
  const page = Math.min(Math.max(Number(req.query.page) || 1, 1), 500);

  const activityType = asString(req.query.activityType);
  if (activityType && !VALID_TYPES.has(activityType)) {
    return {
      error: {
        status: 400,
        message: `Unknown activity type. Valid types: ${[...VALID_TYPES].join(', ')}.`,
      },
    };
  }

  const from = asDate(req.query.from);
  const to = asDate(req.query.to);
  if (from === null || to === null) {
    return { error: { status: 400, message: 'from/to must be valid dates.' } };
  }
  if (from && to && to.getTime() < from.getTime()) {
    return { error: { status: 400, message: '"to" cannot be earlier than "from".' } };
  }

  return {
    query: {
      activityType: activityType || null,
      /**
       * A booking id, PO number or indent number.
       *
       * Matched as a PREFIX/substring rather than exactly. It was exact on the
       * reasoning that an id is copied whole, which is true of a paste and
       * false of everything else a desk does -- typing "4821" to find
       * PO-260713-4821 returned nothing at all, which reads as "that PO does
       * not exist". The value is escaped before it reaches a RegExp
       * (activity.service.js), so a metacharacter in a real id is matched as
       * itself rather than compiled.
       */
      reference: asString(req.query.reference) || null,
      /** Free text over SKU code and product description. */
      search: asString(req.query.search) || null,
      /** Free text over customer name, company and email. */
      customerName: asString(req.query.customer) || null,
      /**
       * One row per business transaction, with the rest nested inside it.
       *
       * Opt-in, so every existing caller -- the Stock Ledger, the export, any
       * integration -- keeps the flat feed it was written against. Only the
       * Activity Log screen asks for grouping.
       */
      group: asString(req.query.group) === 'transaction',
      customerId: mongoose.isValidObjectId(asString(req.query.customerId))
        ? asString(req.query.customerId) : null,
      userId: mongoose.isValidObjectId(asString(req.query.userId))
        ? asString(req.query.userId) : null,
      from: from || null,
      // Inclusive of the whole "to" day, which is what a user picking a date
      // means — the same rule the ledger filter uses.
      to: to ? new Date(to.getTime() + 86_399_999) : null,
      page,
      limit,
    },
  };
};

/**
 * GET /api/v1/inventory/activity
 * The cross-SKU feed: what has happened across every SKU this user may see.
 */
export const listActivity = async (req, res, next) => {
  try {
    const brands = allowedBrands(req.user);
    const { query, error } = parse(req);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const brand = asString(req.query.brand);
    if (brand && !canAccessBrand(req.user, brand)) {
      return res.status(403).json({
        success: false, message: 'Access to this brand is restricted for your account.',
      });
    }

    const result = await getActivity({
      ...query,
      skuCode: asString(req.query.skuCode) || null,
      brands: brand ? [brand] : brands,
      canSeePricing: mayReadPricing(req.user),
    });

    res.status(200).json({
      success: true,
      data: result.records,
      pagination: {
        total: result.total, page: result.page, pages: result.pages, limit: result.limit,
        // Present only in grouped mode. `total` stays the count of RECORDS, so
        // nothing that already reads it changes meaning; `groups` is the count
        // of business transactions, which is what a grouped page counts in.
        ...(result.groups === undefined ? {} : { groups: result.groups, hasMore: result.hasMore }),
      },
      trail: result.trail ?? null,
    });
  } catch (error) { next(error); }
};

/**
 * GET /api/v1/inventory/items/:sku/activity
 *
 * One SKU's history, newest first. Defaults to the latest
 * RECENT_ACTIVITY_LIMIT (40) and pages through the complete history from the
 * same endpoint, because "show me everything" is the same question with a
 * bigger answer, not a different screen.
 */
export const getSkuActivity = async (req, res, next) => {
  try {
    const brands = allowedBrands(req.user);
    const { query, error } = parse(req);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const skuCode = req.params.sku;

    // The product is looked up so the header can name the material, and so an
    // inaccessible brand 404s here rather than silently returning an empty
    // history that reads as "this SKU has never moved".
    const product = await Product.findOne({ skuCode }, 'skuCode description brand uom').lean();
    if (product && !canAccessBrand(req.user, product.brand)) {
      return res.status(404).json({ success: false, message: 'SKU not found' });
    }

    const result = await getActivity({
      ...query, skuCode, brands, canSeePricing: mayReadPricing(req.user),
    });

    res.status(200).json({
      success: true,
      data: result.records,
      item: product
        ? {
          skuCode: product.skuCode,
          productName: product.description || null,
          brand: product.brand,
          uom: product.uom || 'PCS',
        }
        : { skuCode, productName: null, brand: null, uom: 'PCS' },
      pagination: {
        total: result.total, page: result.page, pages: result.pages, limit: result.limit,
        ...(result.groups === undefined ? {} : { groups: result.groups, hasMore: result.hasMore }),
      },
      /**
       * How far the availability reconstruction got, and whether it adds up.
       *
       * Sent with every page rather than hidden in a log. An availability
       * column with a hole in it is survivable; one with a hole in it that
       * looks complete is how a Sales user quotes a figure that is not there.
       */
      trail: result.trail ?? null,
    });
  } catch (error) { next(error); }
};

/**
 * GET /api/v1/inventory/items/:sku/activity/summary
 * Opening stock, stock in, stock out, closing stock for the chosen window.
 */
export const getSkuActivitySummary = async (req, res, next) => {
  try {
    const brands = allowedBrands(req.user);
    const { query, error } = parse(req);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const skuCode = req.params.sku;
    const product = await Product.findOne({ skuCode }, 'brand').lean();
    if (product && !canAccessBrand(req.user, product.brand)) {
      return res.status(404).json({ success: false, message: 'SKU not found' });
    }

    /**
     * THE FOUR CARDS, AND WHY THEY ARE NOT READ FROM THE BALANCE PROJECTION.
     *
     * `getStockSummary` answers "what moved in this window" from the ledger,
     * which is the right source for opening/in/out/closing. It is the WRONG
     * source for "what can I sell right now": its reserved and available
     * figures come from `stockbalances`, and that projection disagrees with
     * the product document on 122 live SKUs (utils/stockAvailability.js records
     * the count, the date and the decision). A Sales user quoting availability
     * to a customer has to be quoting the number the booking engine will
     * actually enforce, or the quote is refused at checkout.
     *
     * So the position comes from `getSkuPosition`, which reads the same
     * function the Catalogue and the Inventory Master read. The two cannot
     * drift, because there is no second number -- only one, shown in three
     * places.
     */
    const [summary, position] = await Promise.all([
      getStockSummary(skuCode, brands, { from: query.from, to: query.to }),
      getSkuPosition(skuCode, brands),
    ]);

    res.status(200).json({
      success: true,
      data: {
        ...(summary || {
          skuCode, openingStock: 0, stockIn: 0, stockOut: 0, closingStock: 0,
          netChange: 0, movementCount: 0, derivedFromBalance: true,
        }),
        /**
         * The period figures keep their own names; the live position gets
         * explicit ones. `reserved` and `available` are OVERWRITTEN here on
         * purpose -- the summary's versions were the projection's, and two
         * fields with the same name holding different numbers is precisely
         * the confusion this work exists to end.
         */
        reserved: position.reserved,
        available: position.available,
        position: {
          physical: position.physical,
          reserved: position.reserved,
          available: position.available,
          pendingIndent: position.pendingIndent,
          inTransit: position.inTransit,
          // False where available + reserved !== physical on the stored
          // document. Shown, never silently corrected: recomputing would make
          // a third figure that disagrees with what a booking will grant.
          consistent: position.consistent,
          found: position.found,
        },
      },
    });
  } catch (error) { next(error); }
};

/**
 * GET /api/v1/inventory/activity/skus
 *
 * The SKU picker: which items have a history worth opening, most recently
 * active first. Read from the balance projection rather than by aggregating the
 * ledger — `lastMovementAt` is already maintained there, and grouping millions
 * of movements to sort a dropdown would be absurd.
 */
export const listActivitySkus = async (req, res, next) => {
  try {
    const brands = allowedBrands(req.user);
    if (brands.length === 0) return res.status(200).json({ success: true, data: [] });

    const search = asString(req.query.search);
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);

    const filter = { brand: { $in: brands } };
    if (search) {
      // Escaped: a SKU code may legitimately contain regex characters, and an
      // unescaped one would either throw or match far too much.
      filter.skuCode = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    }

    const rows = await StockBalance.find(
      filter, 'skuCode brand onHand reserved lastMovementAt movementCount',
    )
      .sort({ lastMovementAt: -1 })
      .limit(limit)
      .lean();

    // One lookup for the page's names, not one per row.
    const products = await Product.find(
      { skuCode: { $in: rows.map((r) => r.skuCode) } }, 'skuCode description',
    ).lean();
    const nameBySku = new Map(products.map((p) => [p.skuCode, p.description || null]));

    res.status(200).json({
      success: true,
      data: rows.map((r) => ({
        skuCode: r.skuCode,
        productName: nameBySku.get(r.skuCode) || null,
        brand: r.brand,
        onHand: r.onHand ?? 0,
        reserved: r.reserved ?? 0,
        movementCount: r.movementCount ?? 0,
        lastActivityAt: r.lastMovementAt ?? null,
      })),
    });
  } catch (error) { next(error); }
};

/**
 * GET /api/v1/inventory/activity/types — the filter list.
 *
 * Price Update is dropped for a reader who may not see prices. Leaving it in
 * would offer a filter that can only ever return an empty page, which reads as
 * a broken screen rather than as a permission they do not hold.
 */
export const listActivityTypes = async (req, res, next) => {
  try {
    const canPrice = mayReadPricing(req.user);
    const types = ACTIVITY_TYPES
      .filter((t) => canPrice || !t.pricing)
      // `pricing` is a server-side gate flag, not something a screen needs.
      .map(({ pricing, ...t }) => t);
    res.status(200).json({ success: true, data: types });
  } catch (error) { next(error); }
};

export default {
  listActivity, getSkuActivity, getSkuActivitySummary, listActivitySkus, listActivityTypes,
};

/**
 * GET /api/v1/inventory/items/:sku/activity/export
 *
 * The SKU's whole history as a workbook, honouring the same filters as the
 * screen. Built from getActivity() rather than its own query, so an export
 * can never show something the screen does not — a report that disagrees with
 * the page it was exported from is worse than no report.
 *
 * Capped: an export is a convenience, not a bulk extract, and an unbounded
 * one on a busy SKU would hold a request open while it built.
 */
export const exportSkuActivity = async (req, res, next) => {
  try {
    const parsed = parse(req, { defaultLimit: EXPORT_LIMIT });
    if (parsed.error) {
      return res.status(parsed.error.status).json({ success: false, message: parsed.error.message });
    }
    const skuCode = String(req.params.sku || "").trim();
    if (!skuCode) return res.status(400).json({ success: false, message: "A SKU is required." });

    const { records: top } = await getActivity({
      ...parsed.query,
      skuCode,
      brands: allowedBrands(req.user),
      page: 1,
      limit: EXPORT_LIMIT,
      // ALWAYS flat, whatever the screen is showing. An export is for totalling
      // and filtering, and nesting a transaction's movements inside its parent
      // would hide exactly the rows an auditor opened the file to add up. The
      // grouping is still legible: every row carries its Transaction Group.
      group: false,
      // Same gate as the screen. An export that carried rows the page refuses
      // to show would be the way around the permission.
      canSeePricing: mayReadPricing(req.user),
    });

    // Correlation metadata on a flat feed: the same keys the screen groups by,
    // attached without changing the shape of the list.
    const { correlate } = await import("../../utils/activityCorrelation.js");
    const records = correlate(top);

    const ExcelJS = (await import("exceljs")).default;
    const wb = new ExcelJS.Workbook();
    wb.creator = "Shraddha Impex ERP";
    wb.created = new Date();
    const sheet = wb.addWorksheet("Activity");

    sheet.columns = [
      { header: "Date & Time", key: "at", width: 20 },
      { header: "Recorded At", key: "postedAt", width: 20 },
      { header: "Activity", key: "label", width: 16 },
      { header: "Type", key: "activityType", width: 20 },
      { header: "Action", key: "action", width: 30 },
      { header: "Description", key: "description", width: 46 },
      { header: "SKU", key: "skuCode", width: 18 },
      { header: "Product", key: "productName", width: 34 },
      { header: "Brand", key: "brand", width: 10 },
      { header: "Qty", key: "quantity", width: 9 },
      // THE THREE COLUMNS THE BRIEF ASKS FOR, and the ones a Sales user reads.
      // Placed before the ledger's own before/after pair, which counts a
      // different thing on different rows and is detail rather than headline.
      { header: "Prev Available", key: "previousAvailable", width: 14 },
      { header: "Qty Change", key: "availableChange", width: 12 },
      { header: "Remaining Available", key: "updatedAvailable", width: 19 },
      { header: "Prev Physical", key: "previousPhysical", width: 13 },
      { header: "Physical After", key: "updatedPhysical", width: 14 },
      { header: "Prev Reserved", key: "previousReserved", width: 13 },
      { header: "Reserved After", key: "updatedReserved", width: 14 },
      { header: "Prev Indent", key: "previousIndent", width: 12 },
      { header: "Indent After", key: "updatedIndent", width: 12 },
      { header: "Transaction Group", key: "correlationKey", width: 30 },
      { header: "Row", key: "role", width: 8 },
      { header: "Affects Stock", key: "affectsStock", width: 12 },
      { header: "Balance Of", key: "balanceKind", width: 11 },
      { header: "Before", key: "previousStock", width: 9 },
      { header: "After", key: "updatedStock", width: 9 },
      { header: "Requested", key: "requestedQty", width: 10 },
      { header: "Confirmed", key: "confirmedQty", width: 10 },
      { header: "Pending", key: "pendingQty", width: 9 },
      { header: "Customer", key: "customer", width: 24 },
      { header: "Company", key: "company", width: 26 },
      { header: "Placed By", key: "placedBy", width: 18 },
      { header: "Performed By", key: "actor", width: 18 },
      { header: "Role", key: "actorRole", width: 14 },
      { header: "Trigger", key: "trigger", width: 11 },
      { header: "Booking", key: "bookingId", width: 18 },
      { header: "Indent", key: "indentNumber", width: 18 },
      { header: "PO", key: "poNumber", width: 18 },
      { header: "Reference", key: "referenceNumber", width: 20 },
      { header: "Status", key: "status", width: 18 },
      { header: "Price Tier", key: "priceTier", width: 18 },
      { header: "Previous Price", key: "previousPrice", width: 14 },
      { header: "Updated Price", key: "updatedPrice", width: 14 },
      { header: "Source Module", key: "sourceModule", width: 24 },
      { header: "Reason", key: "reasonCode", width: 16 },
      { header: "Remarks", key: "remarks", width: 44 },
      { header: "Transaction", key: "id", width: 24 },
    ];

    const iso = (d) => (d ? new Date(d).toISOString().replace("T", " ").slice(0, 19) : "");
    for (const r of records) {
      const d = r.details || {};
      const a = r.availability || {};
      const c = r.correlation || {};
      sheet.addRow({
        previousAvailable: a.previousAvailable ?? "",
        availableChange: a.availableChange ?? "",
        updatedAvailable: a.updatedAvailable ?? "",
        previousPhysical: a.previousPhysical ?? "",
        updatedPhysical: a.updatedPhysical ?? "",
        previousReserved: a.previousReserved ?? "",
        updatedReserved: a.updatedReserved ?? "",
        previousIndent: a.previousIndent ?? "",
        updatedIndent: a.updatedIndent ?? "",
        // So a reader can see which rows belong to one transaction even in a
        // flat sheet, and sort or pivot on it. The export stays FLAT on
        // purpose: a spreadsheet with hidden child rows is a spreadsheet
        // nobody can total.
        correlationKey: c.key || "",
        role: c.role || "",
        at: iso(r.at),
        postedAt: r.postedAt && r.at && new Date(r.postedAt).getTime() !== new Date(r.at).getTime()
          ? iso(r.postedAt) : "",
        label: r.label, activityType: r.activityType, action: r.action || "",
        description: r.description, skuCode: r.skuCode, productName: r.productName || "",
        brand: r.brand || "", quantity: r.quantity ?? "",
        affectsStock: r.affectsStock ? "yes" : "no",
        balanceKind: r.balanceKind || "", previousStock: r.previousStock ?? "",
        updatedStock: r.updatedStock ?? "",
        requestedQty: d.requestedQty ?? "", confirmedQty: d.confirmedQty ?? "",
        pendingQty: d.pendingQty ?? "",
        customer: d.customer || "", company: d.company || "", placedBy: d.placedBy || "",
        actor: r.actor?.name || "", actorRole: d.actorRole || "", trigger: r.trigger || "",
        bookingId: d.bookingId || "", indentNumber: d.indentNumber || "", poNumber: d.poNumber || "",
        referenceNumber: r.referenceNumber || "", status: r.status || "",
        priceTier: d.priceTier || "",
        // "" for a row that is not a price change; "" ALSO for a tier that had
        // no price on file, because null is not zero and a 0 in a money column
        // reads as a free line (see config/pricing.js).
        previousPrice: d.previousPrice ?? "",
        updatedPrice: d.updatedPrice ?? "",
        sourceModule: d.sourceModule || "", reasonCode: r.reasonCode || "",
        remarks: r.remarks || "", id: r.id,
      });
    }

    const head = sheet.getRow(1);
    head.font = { bold: true, color: { argb: "FFFFFFFF" } };
    head.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F3864" } };
    sheet.views = [{ state: "frozen", ySplit: 1 }];
    sheet.autoFilter = { from: "A1", to: { row: 1, column: sheet.columns.length } };

    const safe = skuCode.replace(/[^A-Za-z0-9._-]/g, "_");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="sku-activity-${safe}.xlsx"`);
    await wb.xlsx.write(res);
    return res.end();
  } catch (error) {
    return next(error);
  }
};