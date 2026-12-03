import OversoldException from '../models/OversoldException.js';
import Order from '../models/Order.js';

/**
 * Reporting stock a movement could not account for — instead of inventing it.
 *
 * THE RULE THIS FILE EXISTS TO HOLD
 * ---------------------------------
 *     availableForSale + bookedQuantity === totalAvailableQuantity
 *     all three >= 0
 *
 * Before this, a release of 7 units against a `bookedQuantity` of 4 credited
 * `availableForSale` with the full 7 while giving back only 4 — so three units
 * that existed nowhere became sellable. The fix is not to credit the
 * difference. But a difference is still a fact about the data, and silently
 * dropping it is how the original problem stayed invisible for three months.
 *
 * So the shortfall is written down. `OversoldException` already exists for
 * exactly this question — "stock has been promised that does not exist, which
 * bookings are affected, a person must decide" — and already drives a worklist.
 * This reuses it rather than inventing a second place to look.
 *
 * NEVER THROWS. These helpers run inside the booking, cancellation and PO
 * transactions. A reporting failure must not fail a customer's request, for
 * the same reason the dual-write swallows its own errors: the stock mutation
 * has already been decided, and refusing it now would turn a bookkeeping
 * problem into a customer-facing one.
 */

/** The bookings whose units are implicated, oldest confirmation first. */
const affectedBookings = async (skuCode, session) => {
  const opts = session ? { session } : {};
  const rows = await Order.find(
    { skuCode, stockState: { $in: ['reserved', null] }, status: { $ne: 'Cancelled' } },
    'orderId company skuCode confirmedQty orderTimestamp createdAt',
    opts,
  ).sort({ orderTimestamp: 1, createdAt: 1 }).limit(50).lean();
  return rows.map((r) => ({
    orderId: r.orderId,
    company: r.company || null,
    skuCode: r.skuCode,
    confirmedQty: r.confirmedQty || 0,
    confirmedAt: r.orderTimestamp || r.createdAt || null,
  }));
};

/**
 * How many units OTHER live bookings hold for this SKU.
 *
 * WHY THIS IS NEEDED. `bookedQuantity` is one number per SKU, summed across
 * every booking — the legacy schema has no per-booking allocation. So when the
 * aggregate is understated, settling one booking can take back more than that
 * booking's own share and drain the units another customer is holding. The
 * second customer's ORDER is untouched, so the commitment survives on paper;
 * but the counter no longer reserves anything for them, and their stock becomes
 * sellable to someone else. That is the defect this answers.
 *
 * The commitment register (`orders`) is the only source that still knows who
 * holds what, so it is what the cap is computed from.
 *
 * `excludeReferenceId` is the booking being settled. settleBooking() claims a
 * line — flipping `stockState` away from 'reserved' — BEFORE moving stock, so
 * the booking being settled is normally excluded already; the filter is belt
 * and braces, and makes the helper correct when called directly.
 *
 * Deliberately consulted ONLY on the corrupted path (see stockLedger.js). On a
 * healthy row the cap is arithmetically equal to the quantity being settled, so
 * computing it would cost a query to learn nothing.
 */
export const committedElsewhere = async (skuCode, excludeReferenceId, session = null) => {
  const opts = session ? { session } : {};
  const [row] = await Order.aggregate([
    {
      $match: {
        skuCode,
        status: { $ne: 'Cancelled' },
        stockState: { $in: ['reserved', null] },
        ...(excludeReferenceId ? { orderId: { $ne: excludeReferenceId } } : {}),
      },
    },
    { $group: { _id: null, held: { $sum: { $ifNull: ['$confirmedQty', 0] } } } },
  ], opts);
  return Math.max(0, row?.held ?? 0);
};

/**
 * How many of a booking line's units NEVER ACTUALLY LEFT inventory.
 *
 * WHY THIS IS NEEDED. `consumeStock` clamps the physical deduction at what is
 * on hand, so a line confirmed for 7 against 4 real units ships 4 and files an
 * oversold exception for the other 3. Nothing on the order line records that
 * split — `confirmedQty` still reads 7 — so every later reversal
 * (`adjustConsumedQty`) credited 7 units back to inventory when only 4 had
 * gone. That is the mirror of the release defect this file already guards, and
 * it is how 14305M-19 gained three units out of nothing on 27 Nov 2026:
 *
 *     14:28  PO raised   — confirmedQty 7, on hand 4 → 4 issued, 3 reported
 *     15:41  line amended to 0 → +7 credited, stock 0 → 7
 *     16:12  a person noticed and hand-adjusted it back to 4
 *
 * The exception raised at 14:28 is the only record of the shortfall, so it is
 * what the reversal has to consult. Scoped to (sku, booking) because that is
 * the granularity `consumeStock` reports at, and to `source: 'consume'` so a
 * discrepancy raised by a RELEASE can never be subtracted twice.
 *
 * Only OPEN exceptions count. Resolving one is a person stating the shortfall
 * has been dealt with — by a recount, by found stock, by reducing the booking
 * — and from that point the line's own figures are the truth again.
 */
export const unaccountedConsume = async (skuCode, referenceId, session = null) => {
  if (!skuCode || !referenceId) return 0;
  const opts = session ? { session } : {};
  const [row] = await OversoldException.aggregate([
    {
      $match: {
        skuCode, transactionId: referenceId, source: 'consume', status: 'Open',
      },
    },
    { $group: { _id: null, short: { $sum: { $ifNull: ['$shortfall', 0] } } } },
  ], opts);
  return Math.max(0, row?.short ?? 0);
};

/**
 * Record that `requested` units were asked for and only `applied` could be
 * accounted for. The remainder is a discrepancy, not stock.
 *
 * @param {object}  input
 * @param {object}  input.product    the product document being mutated
 * @param {number}  input.requested  what the workflow asked to move
 * @param {number}  input.applied    what inventory could actually account for
 * @param {'release'|'consume'|'sync'} input.operation
 * @param {object}  [input.ctx]      ledger provenance ({ workflow, referenceId })
 * @param {object}  [input.session]
 */
export const reportStockDiscrepancy = async ({
  product, requested, applied, operation, ctx = null, session = null,
}) => {
  const shortfall = (requested ?? 0) - (applied ?? 0);
  if (shortfall <= 0) return null;

  try {
    const opts = session ? { session } : {};
    const [doc] = await OversoldException.create([{
      skuCode: product.skuCode,
      brand: product.brand,
      onHand: product.totalAvailableQuantity ?? 0,
      reserved: product.bookedQuantity ?? 0,
      shortfall,
      source: operation,
      transactionId: ctx?.referenceId ?? null,
      affectedBookings: await affectedBookings(product.skuCode, session),
    }], opts);

    console.warn(
      `[StockInvariant] ${operation} on ${product.skuCode}: asked for ${requested}, ` +
      `inventory could account for ${applied}. ${shortfall} unit(s) NOT credited ` +
      `(ref ${ctx?.referenceId ?? 'n/a'}). Raised ${doc?._id}.`,
    );
    return doc;
  } catch (error) {
    // See the header: reporting may not fail the workflow it reports on.
    console.error(
      `[StockInvariant] Could not record a ${operation} discrepancy for ` +
      `${product?.skuCode ?? 'unknown SKU'}: ${error.message}`,
    );
    return null;
  }
};

export default { reportStockDiscrepancy, committedElsewhere, unaccountedConsume };
