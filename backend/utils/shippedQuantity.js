/**
 * HOW MANY UNITS OF A BOOKING LINE HAVE PHYSICALLY LEFT THE BUILDING.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────
 *
 * An `Order` line records what was CONFIRMED (`confirmedQty`). Nothing on it
 * is labelled "shipped", and the first reading of the schema says so — which
 * is how the post-PO amendment work concluded that protecting shipped units
 * would need a new field.
 *
 * It does not. The information is already there, in two places:
 *
 *   1. THE LINE'S OWN STATUS. The whole booking moves together
 *      (bookingStatus.service.js updates every line in one `updateMany`), so a
 *      line reading 'Dispatched' or 'Delivered' has had its base quantity
 *      picked and sent.
 *
 *   2. EACH ALLOCATION'S OWN STATUS. An allocation — stock that arrived after
 *      the booking and was assigned to it — carries `status`, `statusAt` and
 *      `statusBy` of its own, precisely because "an allocation is picked and
 *      dispatched on its own" (models/Order.js). An allocation can therefore
 *      be dispatched while the line it belongs to is still at 'PO Received',
 *      and the reverse.
 *
 * `confirmedQty` INCLUDES the allocations, so the base quantity — what the
 * booking confirmed on day one — is `confirmedQty - sum(allocations.quantity)`.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT IT IS FOR
 * ─────────────────────────────────────────────────────────────────────────
 *
 * A floor under every amendment. Reducing a line gives units back to stock
 * (`adjustConsumedQty` raises `totalAvailableQuantity` and `availableForSale`
 * together), and units that have already gone to a customer must never be
 * among them: that is inventory invented out of nothing, and it is invisible
 * until a stock count finds it.
 *
 * Pure. No I/O, no model import, no database. Give it a plain line.
 */

/** Stages at which the goods are with the customer, or on their way. */
import { baseDispatchQty, inwardOwnQty, liveDispatches } from './dispatchBatches.js';

export const SHIPPED_STATUSES = Object.freeze(['Dispatched', 'Delivered']);

/** Cancelled units went back to stock; they are not shipped and not live. */
const CANCELLED = 'Cancelled';

const whole = (n) => {
  const v = Math.trunc(Number(n));
  return Number.isFinite(v) ? v : 0;
};

const hasShipped = (status) => SHIPPED_STATUSES.includes(String(status ?? ''));

/**
 * The part of `confirmedQty` that was confirmed at booking time, i.e. not
 * covered by a later allocation. Never negative, even on a malformed row.
 */
export const baseQtyOf = (row = {}) => {
  const confirmed = Math.max(0, whole(row.confirmedQty));
  const allocated = (row.allocations || [])
    .reduce((n, a) => n + Math.max(0, whole(a?.quantity)), 0);
  // Booking-time units on a live dispatch picklist ship with that picklist.
  return Math.max(0, confirmed - allocated - baseDispatchQty(row));
};

/**
 * Units of this line that have physically shipped.
 *
 * The base quantity counts only when the LINE has shipped; each allocation
 * counts only when THAT allocation has shipped. A cancelled allocation counts
 * for nothing — its units were released back to stock, which is the opposite
 * of having gone out of the door.
 */
export const shippedQtyOf = (row = {}) => {
  if (!row) return 0;
  const fromBase = hasShipped(row.status) && row.status !== CANCELLED ? baseQtyOf(row) : 0;
  // An inward allocation counts only its own units: those drawn onto a
  // dispatch picklist are counted by the picklist's own status below.
  const fromAllocations = (row.allocations || []).reduce((n, a) => {
    if (!a || a.status === CANCELLED || !hasShipped(a.status)) return n;
    return n + Math.max(0, whole(inwardOwnQty(row, a)));
  }, 0);
  const fromPicklists = liveDispatches(row)
    .filter((d) => hasShipped(d.status))
    .reduce((n, d) => n + Math.max(0, whole(d.quantity)), 0);
  return fromBase + fromAllocations + fromPicklists;
};

/**
 * The refusal message for an amendment that would un-ship goods, or null when
 * `newConfirmed` is allowed.
 *
 * Phrased for the person at the desk: it names the SKU, what has gone, and
 * what the lowest honest number is — not "validation failed".
 */
export const shippedFloorError = (row, newConfirmed) => {
  const shipped = shippedQtyOf(row);
  if (shipped <= 0 || whole(newConfirmed) >= shipped) return null;
  return `${shipped} unit(s) of ${row.skuCode} have already been dispatched. `
    + `This booking cannot be reduced below ${shipped} — those goods have left the warehouse, `
    + 'and crediting them back would invent stock that is not on the shelf.';
};

export default { SHIPPED_STATUSES, baseQtyOf, shippedQtyOf, shippedFloorError };
