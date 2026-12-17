/**
 * TATA PARTIAL-DISPATCH COMPLETENESS — one definition, read by every caller
 * that must never disagree about it:
 *
 *   - modules/sales/partialPicklist.service.js, which calls applyBookingStatus
 *     to move the WHOLE booking on to 'Dispatched' / 'Delivered' the moment
 *     every line's units have actually gone out that way;
 *   - modules/orders/bookingStatus.service.js, which refuses a STAFF member
 *     moving a Tata booking to 'Dispatched' / 'Delivered' by hand while units
 *     are still outstanding — the manual whole-booking button is for every
 *     other customer type; a Tata booking's units leave only through a partial
 *     picklist's own batch status (see Order.allocations[].source);
 *   - modules/orders/order.controller.js#cancelBooking, which releases only
 *     what has not already shipped.
 *
 * Kept here, not in either service, so neither has to import the other.
 */

import { isTataCustomer } from './tataCustomer.js';
import { istDayStart } from './businessDay.js';
import {
  liveDispatches, baseDispatchQty, inwardOwnQty, hasDispatchBatches, DISPATCH_DONE,
} from './dispatchBatches.js';

const qty = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);

export const DONE_STAGES = Object.freeze(['Dispatched', 'Delivered']);

const stageOf = (a) => a?.status || 'PO Received';
const isLive = (a) => a?.status !== 'Cancelled';
const sumQty = (list) => list.reduce((n, a) => n + qty(a.quantity), 0);

/**
 * Units of this line that have not yet actually left the building: whatever is
 * not yet assigned to any batch (confirmedQty minus every live allocation,
 * exactly what picklist.service.js's eligibleQty reports as pickable) PLUS
 * whatever is sitting in a batch that has not itself reached `through`.
 *
 * @param {object} row       An Order document (lean or hydrated).
 * @param {string} [through] 'Dispatched' (default) or 'Delivered' — the stage
 *                            every batch must have reached for nothing to be
 *                            outstanding.
 */
export const outstandingQty = (row, through = 'Dispatched') => {
  const confirmed = qty(row?.confirmedQty);
  if (confirmed <= 0) return 0;
  const live = (row?.allocations || []).filter(isLive);
  // Dispatch picklists (utils/dispatchBatches.js) drawn from booking-time
  // stock are assigned units too; ones drawn from an inward allocation sit
  // INSIDE it, so that allocation speaks only for its own remainder.
  const unassigned = Math.max(0, confirmed - sumQty(live) - baseDispatchQty(row));
  const reachedThrough = through === 'Delivered' ? ['Delivered'] : DONE_STAGES;
  const notYetThere = live
    .filter((a) => !reachedThrough.includes(stageOf(a)))
    .reduce((n, a) => n + inwardOwnQty(row, a), 0);
  const picklistsNotYetThere = sumQty(liveDispatches(row).filter((d) => !reachedThrough.includes(d.status)));
  return unassigned + notYetThere + picklistsNotYetThere;
};

/** Units of this line already gone out under a batch or dispatch picklist (Dispatched or Delivered). */
export const shippedQty = (row) => (row?.allocations || [])
  .filter((a) => isLive(a) && DONE_STAGES.includes(a.status))
  .reduce((n, a) => n + inwardOwnQty(row, a), 0)
  + sumQty(liveDispatches(row).filter((d) => DISPATCH_DONE.includes(d.status)));

/** Whether this single line has nothing left outstanding. */
export const lineFullyDispatched = (row, through = 'Dispatched') =>
  qty(row?.confirmedQty) > 0 && outstandingQty(row, through) === 0;

/**
 * Whether EVERY live (non-cancelled) line of the booking has nothing left
 * outstanding — the "automatically mark the booking as completed only when all
 * its booking lines have been fully fulfilled" rule.
 *
 * A booking with no live, confirmed line at all is not "fully dispatched" —
 * there is nothing to report as fulfilled — so an empty or all-cancelled
 * booking answers false, the same as "not yet".
 *
 * `awaitingIndent` is what the booking's own indent is still waiting for (see
 * openBookingIndentQty in utils/stockSettlement.js). The ORIGINAL booking is
 * what has to be fulfilled, and units still on order are part of it: a line of
 * 20 that could only reserve 15 is not finished when those 15 ship. Closing
 * the indent (the customer no longer wants the rest) is what lets it finish.
 */
export const bookingFullyDispatched = (rows = [], through = 'Dispatched', { awaitingIndent = 0 } = {}) => {
  if (qty(awaitingIndent) > 0) return false;
  const live = (rows || []).filter((r) => r.status !== 'Cancelled' && qty(r.confirmedQty) > 0);
  return live.length > 0 && live.every((r) => lineFullyDispatched(r, through));
};

/** Whether any line carries a LIVE Tata partial picklist. */
export const hasSplitBatches = (rows = []) => (rows || [])
  .some((r) => (r.allocations || []).some((a) => a.source === 'split' && isLive(a)));

/**
 * WHETHER A BOOKING IS FULFILLED BY PARTIAL PICKLISTS.
 *
 * True for a Tata customer's booking, and ALSO for any booking that already
 * has a live partial picklist on it — whatever the customer's category says
 * today. Category is read live from the customer, never stamped on the
 * booking, so without the second half an account moved off TATA mid-delivery
 * would strand its booking: no way to finish or cancel its open picklists, the
 * manual "Dispatched" button reopened over units still reserved, and a
 * cancellation handing already-shipped units back to stock. A booking keeps
 * the terms it is being delivered under; a booking with no partial picklist
 * yet simply follows the category it has now.
 */
export const followsPartialDispatch = (rows, customer) => isTataCustomer(customer) || hasSplitBatches(rows);

/**
 * WHETHER A BOOKING GOES OUT IN PIECES, by either flow: a Tata partial picklist
 * (above) or a Ready-to-Dispatch picklist (utils/dispatchBatches.js, every
 * customer type). Such a booking is not finished until every unit has gone:
 * its whole-booking Dispatched/Delivered is refused until then, it completes
 * by itself when the last piece lands, and a cancellation releases only what
 * has not shipped. A booking with neither keeps its whole-booking dispatch.
 *
 * Deliberately NOT folded into followsPartialDispatch: that one also decides
 * who may draw a TATA partial picklist, which a dispatch picklist must not
 * open up to every customer type.
 */
export const followsPiecewiseDispatch = (rows, customer) => followsPartialDispatch(rows, customer) || hasDispatchBatches(rows);

/**
 * "Partial Dispatch N": numbered among this booking's split batches, oldest
 * first, cancelled ones included (they stay listed) — the same rule as the
 * frontend's utils/allocationBatches.js, so the number in an audit entry is the
 * number on the screen and on the printed picklist.
 *
 * @returns {Map<number, number>} batch time (ms) -> number
 */
/**
 * A partial picklist's unique reference: the booking and its Partial Dispatch
 * number, e.g. "BO-2026-000777-PD2". Derived, never stored: the number is the
 * batch's place among this booking's picklists by creation time (cancelled
 * included), so two picklists can never share one, even when generated at
 * the same moment on different lines. Mirrored in the frontend.
 */
export const picklistReference = (orderId, number) => (orderId && number ? `${orderId}-PD${number}` : null);

export const batchNumbers = (rows = [], kind = 'split') => {
  const times = [...new Set((rows || []).flatMap((r) => (r.allocations || [])
    .filter((a) => (a.source || 'inward') === kind && a.at)
    .map((a) => new Date(a.at).getTime())))].sort((a, b) => a - b);
  return new Map(times.map((t, i) => [t, i + 1]));
};

/**
 * A batch still waiting to go out after its requested day has passed.
 * Flagged only — nothing is released for it (stock left inventory at the PO).
 */
export const isOverdue = (allocation, now = new Date()) => Boolean(
  allocation?.requestedDispatchDate
  && isLive(allocation)
  && !DONE_STAGES.includes(stageOf(allocation))
  && new Date(allocation.requestedDispatchDate) < istDayStart(now),
);

/**
 * Every quantity a desk needs to read one line of a Tata booking, named.
 *
 *   bookedQty            what the customer ordered (confirmed + indent)
 *   reservedQty          held for this booking from stock (confirmedQty)
 *   pendingIndentQty     still to come in on the booking's indent
 *   onPicklistQty        on a live picklist, not yet dispatched
 *   dispatchedQty        gone out (Dispatched or Delivered)
 *   deliveredQty         of which delivered
 *   remainingReservedQty reserved and not yet gone out
 *   unallocatedQty       reserved and on no picklist yet
 *   releasedQty          given back to stock when the line was cancelled
 *   cancelledPicklistQty picklists cancelled on their own — returned to this
 *                        booking, not to stock
 *
 * @param {object} row
 * @param {object} [opts]
 * @param {number} [opts.waitingOnIndent]  The live indent balance, when the
 *        caller has it; otherwise the line's own pendingQty.
 */
export const lineBreakdown = (row, { waitingOnIndent } = {}) => {
  const confirmed = qty(row?.confirmedQty);
  const all = row?.allocations || [];
  const live = all.filter(isLive);
  const picklists = liveDispatches(row);
  const cancelledLine = row?.status === 'Cancelled';
  // An inward allocation counts only its own units; those drawn onto a
  // dispatch picklist are counted by the picklist (utils/dispatchBatches.js).
  const own = (list) => list.reduce((n, a) => n + inwardOwnQty(row, a), 0);
  const dispatchedQty = own(live.filter((a) => DONE_STAGES.includes(a.status)))
    + sumQty(picklists.filter((d) => DISPATCH_DONE.includes(d.status)));
  return {
    bookedQty: qty(row?.bookedQty) || confirmed + qty(row?.pendingQty),
    reservedQty: confirmed,
    pendingIndentQty: cancelledLine ? 0 : qty(waitingOnIndent ?? row?.pendingQty),
    onPicklistQty: cancelledLine ? 0 : own(live.filter((a) => !DONE_STAGES.includes(stageOf(a))))
      + sumQty(picklists.filter((d) => !DISPATCH_DONE.includes(d.status))),
    dispatchedQty,
    deliveredQty: own(live.filter((a) => a.status === 'Delivered'))
      + sumQty(picklists.filter((d) => d.status === 'Delivered')),
    remainingReservedQty: cancelledLine ? 0 : Math.max(0, confirmed - dispatchedQty),
    unallocatedQty: cancelledLine ? 0 : Math.max(0, confirmed - sumQty(live) - baseDispatchQty(row)),
    releasedQty: cancelledLine ? Math.max(0, confirmed - dispatchedQty) : 0,
    // A booking-wide release marks `status` only; a picklist cancelled on its
    // own also carries `cancelledAt`.
    cancelledPicklistQty: sumQty(all.filter((a) => a.source === 'split' && a.status === 'Cancelled' && a.cancelledAt)),
  };
};

export default {
  DONE_STAGES,
  outstandingQty,
  shippedQty,
  lineFullyDispatched,
  bookingFullyDispatched,
  hasSplitBatches,
  followsPartialDispatch,
  followsPiecewiseDispatch,
  batchNumbers,
  picklistReference,
  isOverdue,
  lineBreakdown,
};
