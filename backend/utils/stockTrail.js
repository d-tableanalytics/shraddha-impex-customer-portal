import StockMovement, { MOVEMENT_CLASS, MOVEMENT_TYPES } from '../models/StockMovement.js';
import StockOutbox from '../models/StockOutbox.js';
import Reservation from '../models/Reservation.js';
import { Product } from '../models/Product.js';
import { readStock } from './stockAvailability.js';

/**
 * The availability trail — what AVAILABLE STOCK was, before and after every
 * transaction in a SKU's history.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * The ledger records two balances and neither of them is the one a Sales user
 * needs. A PHYSICAL movement carries on-hand before/after; an ALLOCATION
 * movement carries booked before/after (models/StockMovement.js). So the
 * Activity Log could say "stock 64 → 59" on one row and "booked 0 → 5" on the
 * next, and a person reading it could not answer the only question they came
 * with: how many units can I still sell?
 *
 * Worse, the two columns under one heading is what made a PO raise read as a
 * second deduction. Raising a PO for an already-reserved booking posts
 *
 *     RELEASE  −5   booked   5 → 0      ("released back to available stock")
 *     ISSUE    −5   on hand  64 → 59    ("5 Units Issued")
 *
 * — two red-looking rows against a booking whose five units had already come
 * out of availability days earlier. Available stock did not move at all. The
 * ledger was right; the rendering was the lie.
 *
 * THE IDENTITY THAT MAKES THIS EXACT
 * ----------------------------------
 * Across every stock primitive in utils/stockLedger.js:
 *
 *     available = onHand − reserved
 *
 * holds as a DELTA rule, not merely as a coincidence of the stored fields:
 *
 *     RESERVE  +q   onHand  0   reserved +q   →  available −q
 *     RELEASE  −q   onHand  0   reserved −q   →  available +q
 *     consume       onHand −p   reserved −a   →  available −(p−a) = −fromAfs
 *     RECEIPT  +q   onHand +q   reserved  0   →  available +q
 *
 * So the two ledger classes between them determine all three figures, and a
 * walk over the movements reconstructs availability exactly — no third store,
 * no new write path, no number that can drift. This is a projection of the
 * existing ledger, which is what the brief asked for.
 *
 * WHY IT WALKS BACKWARDS FROM THE PRODUCT DOCUMENT
 * ------------------------------------------------
 * Forwards from zero would be wrong here. The ledger is INCOMPLETE on this
 * deployment — 495 order lines carry no movements at all (see utils/
 * dualWrite.js) — so a forward sum lands somewhere other than where the product
 * document actually sits, and the newest row, the one everybody reads, would
 * disagree with the Catalogue and with what a booking will actually grant.
 *
 * Anchoring at the product document and undoing each movement inverts that
 * failure: the NEWEST rows are exact and provably equal to what the storefront
 * shows (utils/stockAvailability.js is the agreed source), and any hole in the
 * history pushes its error into the OLDEST rows, where it is both less often
 * read and detectable — see `reconciliation` below, which reports it instead of
 * hiding it.
 *
 * NOTHING HERE IS WRITTEN. This module only reads.
 */

/**
 * How far back a single request will walk.
 *
 * The default view is the newest 40 activities, so this is never reached in
 * normal use. It exists so that a deep page on a SKU with a decade of history
 * cannot turn one request into an unbounded scan. Rows past the cap get `null`
 * availability rather than a guessed figure, and `truncated` says so.
 */
export const MAX_TRAIL_DEPTH = Number(process.env.IMS_TRAIL_DEPTH) || 5000;

/** The three figures, as one value. */
const position = (onHand, reserved, available) => ({ onHand, reserved, available });

/**
 * THE MOVEMENTS THAT HAVE HAPPENED BUT ARE NOT IN THE LEDGER YET.
 *
 * Stock is mutated on the product document first and recorded in the ledger
 * afterwards, through a durable outbox (utils/dualWrite.js). The gap is
 * normally milliseconds and occasionally much longer -- a slow drain, a
 * retry, a worker that died mid-pass.
 *
 * That gap breaks a backwards walk in a way worth spelling out, because it is
 * the one failure mode that would put a WRONG number at the TOP of the screen
 * rather than the bottom. Book 5 units against 64: the product document
 * immediately reads 59 available, but if the RESERVE movement has not posted,
 * the only movement to walk back over is the original receipt of 64. Undoing
 * it from an anchor of 59 gives an opening availability of -5, and the stock
 * receipt -- the newest row with a figure on it -- prints "-5 to 59".
 *
 * So the anchor is rewound past anything still in flight. The result is the
 * position AS THE LEDGER KNOWS IT, which is exactly the position the rows
 * being displayed add up to, because those rows ARE the ledger. The in-flight
 * booking is not shown, which is correct -- it is not recorded yet -- and it
 * appears with the right figures the moment it posts.
 *
 * The CARDS are unaffected and still read the product document, so the
 * Available figure a person quotes is never stale. Only the reconstruction of
 * HISTORY steps back, and only as far as the ledger actually reaches.
 */
const PENDING_STATES = ['pending', 'claimed', 'failed'];

const inFlight = async (skuCode) => {
  let rows = [];
  try {
    rows = await StockOutbox.find(
      { 'payload.skuCode': skuCode, state: { $in: PENDING_STATES } },
      'payload.movements',
    ).lean();
  } catch {
    // The outbox is an optimisation for accuracy, not a dependency. If it
    // cannot be read, the walk proceeds without it and the reconciliation
    // residual reports whatever that costs.
    return { onHand: 0, reserved: 0, available: 0, count: 0 };
  }

  let onHand = 0;
  let reserved = 0;
  let count = 0;
  for (const row of rows) {
    for (const m of row.payload?.movements || []) {
      const qty = m.quantity ?? 0;
      if (!qty) continue;
      // The class is not stored on the outbox line, so it is read from the
      // movement-type registry -- the same registry the ledger validates
      // against, so the two cannot disagree about what a RESERVE is.
      const klass = MOVEMENT_TYPES[m.movementType]?.class;
      if (klass === MOVEMENT_CLASS.ALLOCATION) reserved += qty;
      else if (klass === MOVEMENT_CLASS.PHYSICAL) onHand += qty;
      else continue;
      count += 1;
    }
  }
  return { onHand, reserved, available: onHand - reserved, count };
};

/**
 * What a movement of this TYPE and quantity does to the position.
 *
 * Exported so the capture path (utils/dualWrite.js) and the replay path (this
 * file) derive availability from ONE rule. Two copies of `available = onHand -
 * reserved` would be two things to keep in step, and the whole reason the
 * replay is trustworthy is that the rule is stated once.
 *
 * Keyed on the movement TYPE rather than the class, because the outbox line
 * carries the type and the class is looked up from the same registry the
 * ledger validates against.
 */
export const effectOfType = (movementType, quantity = 0) => {
  const qty = quantity ?? 0;
  const klass = MOVEMENT_TYPES[movementType]?.class;
  if (klass === MOVEMENT_CLASS.ALLOCATION) return { onHand: 0, reserved: qty, available: -qty };
  if (klass === MOVEMENT_CLASS.PHYSICAL) return { onHand: qty, reserved: 0, available: qty };
  return { onHand: 0, reserved: 0, available: 0 };
};

/** What one movement did to the position. */
const effectOf = (m) => {
  const qty = m.quantity ?? 0;
  if (m.movementClass === MOVEMENT_CLASS.ALLOCATION) {
    // Spoken for: physical stock untouched, availability falls by the same
    // amount the booked count rises.
    return { onHand: 0, reserved: qty, available: -qty };
  }
  return { onHand: qty, reserved: 0, available: qty };
};

/**
 * The open Pending Indent quantity, and the events that changed it.
 *
 * An indent holds NO STOCK — that is the whole point of it, and the figure is
 * reported beside availability rather than inside it so nobody reads a
 * backorder as a claim on the shelf. It is still the fourth number a Sales user
 * needs, because "44 available, 15 already indented" is a different sales
 * conversation from "44 available".
 *
 * Reconstructed from the reservation documents' own lifecycle timestamps, which
 * is the only record of when an indent opened and closed:
 *
 *   opened   confirmedAt      the booking confirmed and the PI number was stamped
 *   closed   cancelledAt / expiredAt / autoBookedAt, else the last write
 *
 * A row with no usable date contributes to the CURRENT total (which is read
 * from status, not from dates) but posts no historical event — so the current
 * figure stays right even where the history cannot be dated.
 */
const OPEN_INDENT_STATUSES = ['Pending', 'Partially Confirmed'];

const indentEvents = async (skuCode) => {
  const rows = await Reservation.find(
    { skuCode, indentNumber: { $ne: null } },
    'quantity status confirmedAt cancelledAt expiredAt autoBookedAt updatedAt createdAt indentNumber',
  ).lean();

  let openNow = 0;
  const events = [];
  for (const r of rows) {
    const qty = r.quantity ?? 0;
    if (qty <= 0) continue;
    const open = OPEN_INDENT_STATUSES.includes(r.status);
    if (open) openNow += qty;

    const opened = r.confirmedAt || r.createdAt || null;
    if (opened) events.push({ at: new Date(opened), delta: qty });
    if (!open) {
      const closed = r.cancelledAt || r.expiredAt || r.autoBookedAt || r.updatedAt || null;
      // Never dated BEFORE it opened: a closing stamp older than the opening
      // one is a data defect, and ordering the pair by it would make the
      // running figure go negative for reasons that have nothing to do with
      // stock. Fall back to the opening instant, so the pair nets to zero.
      if (closed) {
        const at = new Date(closed);
        events.push({ at: opened && at < new Date(opened) ? new Date(opened) : at, delta: -qty });
      }
    }
  }
  // Newest first, to be consumed by the same backwards walk as the movements.
  events.sort((a, b) => b.at.getTime() - a.at.getTime());
  return { openNow, events };
};

/**
 * The SKU's CURRENT position, as the rest of the application displays it.
 *
 * Read through utils/stockAvailability.js rather than from the balance
 * projection, deliberately. The projection and the product document disagree on
 * 122 live SKUs (that file documents the count and the decision), and the
 * product document is the figure the booking guard enforces — so it is the only
 * one a Sales user can safely quote to a customer. The Activity Log showing a
 * different "available" from the Catalogue is the defect, not the fix.
 */
export const getSkuPosition = async (skuCode, brands = null) => {
  const product = await Product.findOne(
    { skuCode, ...(Array.isArray(brands) && brands.length ? { brand: { $in: brands } } : {}) },
    'skuCode brand description uom totalAvailableQuantity bookedQuantity availableForSale inTransitQty',
  ).lean();

  const stock = readStock(product);
  const { openNow } = await indentEvents(skuCode);

  return {
    skuCode,
    brand: product?.brand ?? null,
    productName: product?.description ?? null,
    found: Boolean(product),
    physical: stock.onHand,
    reserved: stock.reserved,
    available: stock.available,
    inTransit: stock.inTransit,
    pendingIndent: openNow,
    /**
     * Whether the stored fields obey `available + reserved === onHand`.
     *
     * False on the eleven SKUs the 4 Dec review found already broken. Surfaced
     * rather than silently corrected: recomputing `available` here would
     * produce a third figure that disagrees with what a booking will actually
     * grant, which is the exact mistake utils/stockAvailability.js exists to
     * stop. The screen shows the real numbers and says they do not add up.
     */
    consistent: stock.available + stock.reserved === stock.onHand,
  };
};

/**
 * Build the trail for one SKU.
 *
 * @param {string}   skuCode
 * @param {string[]} [brands]    brand fence, as every other read has
 * @param {number}   [depth]     how many movements to walk back
 * @returns {Promise<object>} see the shape returned at the bottom
 */
export const buildStockTrail = async (skuCode, brands = null, { depth = MAX_TRAIL_DEPTH } = {}) => {
  const [anchor, movements, indents, pending] = await Promise.all([
    getSkuPosition(skuCode, brands),
    StockMovement.find(
      { skuCode, ...(Array.isArray(brands) && brands.length ? { brand: { $in: brands } } : {}) },
      'transactionId quantity movementClass movementType effectiveDate batchId',
    )
      // The SAME total order the activity feed sorts by, so a row's place in
      // the trail is its place on the screen. Ties on effectiveDate are
      // constant — a consume posts its RELEASE and its ISSUE on one instant —
      // and resolving them differently in the two places would hand a row the
      // neighbouring row's figures.
      .sort({ effectiveDate: -1, transactionId: -1 })
      .limit(depth + 1)
      .lean(),
    indentEvents(skuCode),
    inFlight(skuCode),
  ]);

  const truncated = movements.length > depth;
  const walked = truncated ? movements.slice(0, depth) : movements;

  // ── The walk ──────────────────────────────────────────────────────────────
  // `after` starts at today's position and becomes each movement's "before" in
  // turn, which is the next (older) movement's "after".
  // Rewound past anything the ledger has not been told about yet, so the walk
  // starts where the movements below it actually end.
  let after = position(
    anchor.physical - pending.onHand,
    anchor.reserved - pending.reserved,
    anchor.available - pending.available,
  );
  let indentAfter = anchor.pendingIndent;
  let indentCursor = 0;

  /** transactionId → { before, after, indentBefore, indentAfter } */
  const byTransaction = new Map();
  /**
   * The position at a point in time, for rows that are not ledger movements.
   * Sorted newest first alongside the movements, so a lookup is a scan from the
   * top that stops at the first entry at or before the instant asked for.
   */
  const timeline = [];

  const unwindIndentsAfter = (boundary) => {
    // Indent events that happened AFTER this movement have to be undone first,
    // so the indent figure attached to the movement is the one that was true
    // at the movement's own instant.
    while (
      indentCursor < indents.events.length
      && indents.events[indentCursor].at.getTime() > boundary
    ) {
      indentAfter -= indents.events[indentCursor].delta;
      indentCursor += 1;
    }
  };

  for (const m of walked) {
    const at = m.effectiveDate ? new Date(m.effectiveDate).getTime() : 0;
    unwindIndentsAfter(at);

    const e = effectOf(m);
    const before = position(after.onHand - e.onHand, after.reserved - e.reserved, after.available - e.available);

    byTransaction.set(m.transactionId, {
      before, after, indentBefore: indentAfter, indentAfter,
    });
    timeline.push({ at, before, after, indent: indentAfter });
    after = before;
  }

  /**
   * The position before the oldest movement we walked.
   *
   * On a SKU whose complete history is in the ledger this is zero — the item
   * did not exist before its first receipt. Anything else is a MEASURED hole:
   * movements the ledger never received (the outbox gap), or stock set by a
   * direct write that bypassed it. It is reported, never papered over, because
   * "the first 300 units came from nowhere" is a finding, not a rounding error.
   */
  const residual = position(after.onHand, after.reserved, after.available);
  const reconciles = residual.onHand === 0 && residual.reserved === 0 && residual.available === 0;

  /**
   * Whether any reconstructed position is impossible.
   *
   * A negative on-hand or booked count partway back means the walk has passed
   * the point where the ledger stopped agreeing with reality. Rows older than
   * that are flagged rather than printed as fact.
   */
  let brokeAt = null;
  for (const entry of timeline) {
    // AVAILABILITY counts too, and it is the one that catches the commonest
    // case. A hole in the middle of a SKU's history often leaves on-hand and
    // booked both plausible while their difference goes negative -- and a
    // negative availability is not a stock level, it is proof the
    // reconstruction has passed the point where the ledger agrees with
    // reality. Flagged, so the rows beyond it print a dash rather than a
    // number nobody should act on.
    if (entry.before.onHand < 0 || entry.before.reserved < 0 || entry.before.available < 0) {
      brokeAt = entry.at;
      break;
    }
  }

  const at = (when) => {
    if (!when) return null;
    const t = new Date(when).getTime();
    if (Number.isNaN(t)) return null;
    // Newest first: the first entry at or before `t` is the state that was
    // current at that instant.
    for (const entry of timeline) {
      if (entry.at <= t) return { ...entry.after, pendingIndent: entry.indent };
    }
    // Later than every movement — today's position still stands.
    if (timeline.length === 0 || t >= timeline[0].at) {
      return {
        ...position(
          anchor.physical - pending.onHand,
          anchor.reserved - pending.reserved,
          anchor.available - pending.available,
        ),
        pendingIndent: anchor.pendingIndent,
      };
    }
    // Older than everything we walked.
    return null;
  };

  return {
    skuCode,
    anchor,
    /** Look a movement's own before/after pair up by transaction id. */
    forTransaction: (transactionId) => byTransaction.get(transactionId) || null,
    /** The position as at an instant, for rows that moved no stock. */
    at,
    depth: walked.length,
    truncated,
    /**
     * Movements that have happened but are not in the ledger yet. Reported so
     * a reader who finds the newest booking missing has an explanation rather
     * than a reason to distrust the whole screen.
     */
    pending: pending.count,
    /** Everything that is wrong with this SKU's history, measured not guessed. */
    reconciliation: {
      reconciles,
      residual,
      /** Movements older than this instant carry an impossible position. */
      unreliableBefore: brokeAt,
      invariantHolds: anchor.consistent,
    },
  };
};

/**
 * A trail that answers nothing, for the cross-SKU feed.
 *
 * The feed spans every SKU a user can see, and building one walk per SKU on a
 * mixed page would be dozens of scans for a screen whose own columns are about
 * to say "various". Rows come back with null availability, which the renderers
 * print as an em dash — the honest answer — and selecting a SKU gives the real
 * thing.
 */
export const EMPTY_TRAIL = Object.freeze({
  skuCode: null,
  anchor: null,
  forTransaction: () => null,
  at: () => null,
  depth: 0,
  truncated: false,
  reconciliation: { reconciles: true, residual: position(0, 0, 0), unreliableBefore: null, invariantHolds: true },
});

export default { buildStockTrail, getSkuPosition, EMPTY_TRAIL, MAX_TRAIL_DEPTH };
