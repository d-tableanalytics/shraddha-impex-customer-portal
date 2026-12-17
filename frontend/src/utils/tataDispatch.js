/**
 * TATA PARTIAL DISPATCH — the client's copy of backend/utils/tataDispatch.js.
 *
 * A Tata booking reserves its full quantity once, at booking; staff then carve
 * it into partial picklists ('split' allocations), each dispatched on its own
 * date. These helpers name every quantity a desk reads off one line, with the
 * SAME arithmetic the server uses, so the drawer, the Sales Desk list and the
 * server's completion rule can never disagree about a number. The server
 * re-checks everything on every write; nothing here is trusted for a decision.
 */
import { isTataCustomer } from "./tataCustomer";
import { BOOKING_LIFECYCLE } from "../constants/bookingLifecycle";
import { liveDispatches, baseDispatchQty, inwardOwnQty, DISPATCH_DONE } from "./dispatchWorkflow";

const IST_OFFSET_MS = 330 * 60 * 1000;
const qty = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);

export const DONE_STAGES = Object.freeze(["Dispatched", "Delivered"]);

const stageOf = (a) => a?.status || "PO Received";
const isLive = (a) => a?.status !== "Cancelled";
const sumQty = (list) => list.reduce((n, a) => n + qty(a.quantity), 0);

/** 'YYYY-MM-DD' of the IST calendar day containing `date` (what a date input holds). */
export const istYmd = (date = new Date()) =>
  new Date(new Date(date).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

const istDayStartMs = (date) => {
  const s = new Date(new Date(date).getTime() + IST_OFFSET_MS);
  return Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate()) - IST_OFFSET_MS;
};

/**
 * A partial picklist's unique reference, e.g. "BO-2026-000777-PD2" — the
 * server's picklistReference(): the booking and its Partial Dispatch number.
 */
export const picklistReference = (orderId, number) => (orderId && number ? `${orderId}-PD${number}` : null);

/** Whether any line carries a LIVE partial picklist. */
export const hasSplitBatches = (lines) => (lines || [])
  .some((l) => (l.allocations || []).some((a) => a.source === "split" && isLive(a)));

/**
 * Whether this booking is fulfilled by partial picklists: a Tata customer's,
 * or one already carrying a live partial picklist whatever its customer's
 * category is today (category is read live, never stamped — see the server's
 * followsPartialDispatch for why the second half matters).
 */
export const followsPartialDispatch = (customer, lines) => isTataCustomer(customer) || hasSplitBatches(lines);

/**
 * Units of a line still free to put on a new picklist: confirmed minus every
 * live allocation, minus booking-time units already on a Ready-to-Dispatch
 * picklist (utils/dispatchWorkflow.js) — so the two flows never pick a unit twice.
 */
export const eligibleQty = (line) =>
  Math.max(0, qty(line?.confirmedQty) - sumQty((line?.allocations || []).filter(isLive)) - baseDispatchQty(line));

/**
 * A batch still waiting to go out after its requested day (IST) has passed.
 * Flagged only: nothing is ever released for it.
 */
export const isOverdue = (allocation, now = new Date()) => Boolean(
  allocation?.requestedDispatchDate
  && isLive(allocation)
  && !DONE_STAGES.includes(stageOf(allocation))
  && new Date(allocation.requestedDispatchDate).getTime() < istDayStartMs(now),
);

/**
 * Every quantity of one line, named — mirrors the server's lineBreakdown().
 * `waitingOnIndent` is the live open-indent balance when the caller has it
 * (the drawer's `indent.lines`); otherwise the line's own pendingQty.
 */
export const lineBreakdown = (line, { waitingOnIndent } = {}) => {
  const confirmed = qty(line?.confirmedQty);
  const all = line?.allocations || [];
  const live = all.filter(isLive);
  const picklists = liveDispatches(line);
  const cancelledLine = line?.status === "Cancelled";
  // Inward allocations count their own units; units drawn onto a dispatch
  // picklist are counted by the picklist — as the server does.
  const own = (list) => list.reduce((n, a) => n + inwardOwnQty(line, a), 0);
  const dispatchedQty = own(live.filter((a) => DONE_STAGES.includes(a.status)))
    + sumQty(picklists.filter((d) => DISPATCH_DONE.includes(d.status)));
  return {
    bookedQty: qty(line?.bookedQty) || confirmed + qty(line?.pendingQty),
    reservedQty: confirmed,
    pendingIndentQty: cancelledLine ? 0 : qty(waitingOnIndent ?? line?.pendingQty),
    onPicklistQty: cancelledLine ? 0 : own(live.filter((a) => !DONE_STAGES.includes(stageOf(a))))
      + sumQty(picklists.filter((d) => !DISPATCH_DONE.includes(d.status))),
    dispatchedQty,
    deliveredQty: own(live.filter((a) => a.status === "Delivered"))
      + sumQty(picklists.filter((d) => d.status === "Delivered")),
    remainingReservedQty: cancelledLine ? 0 : Math.max(0, confirmed - dispatchedQty),
    unallocatedQty: cancelledLine ? 0 : Math.max(0, confirmed - sumQty(live) - baseDispatchQty(line)),
    releasedQty: cancelledLine ? Math.max(0, confirmed - dispatchedQty) : 0,
    cancelledPicklistQty: sumQty(all.filter((a) => a.source === "split" && a.status === "Cancelled" && a.cancelledAt)),
  };
};

/** What a line still has to dispatch: reserved units not yet out, plus any still on the indent. */
export const remainingQty = (breakdown) => breakdown.remainingReservedQty + breakdown.pendingIndentQty;

/**
 * THE ORIGINAL BOOKING, SKU BY SKU: the rows of the drawer's Original Booking
 * table and the source of its totals (and of the desk's partial-dispatch
 * summary), so the two can never disagree.
 *
 * Every live line, then each SKU booked entirely on the indent. No order row
 * stands for one of those, so it is read off the indent: booked and still
 * owed, nothing confirmed yet, nothing to pick. Cancelled lines are left out;
 * what they held went back to stock with them.
 *
 * @param {object[]} lines  The booking's lines.
 * @param {object}   [opts.indentBySku]     { [skuCode]: units still open on the indent }.
 * @param {object[]} [opts.indentOnlyLines] SKUs with no order row: [{ skuCode, productName, quantity }].
 * @returns {{ key, skuCode, productName, indentOnly, breakdown }[]}
 */
export const originalBookingRows = (lines, { indentBySku, indentOnlyLines } = {}) => [
  ...(lines || []).filter((l) => l.status !== "Cancelled").map((line) => ({
    key: String(line.lineId ?? line.id ?? line.skuCode),
    skuCode: line.skuCode,
    productName: line.productName || null,
    indentOnly: false,
    breakdown: lineBreakdown(line, { waitingOnIndent: indentBySku ? indentBySku[line.skuCode] || 0 : undefined }),
  })),
  ...(indentOnlyLines || []).map((l) => {
    const open = qty(l.quantity);
    return {
      key: `indent:${l.skuCode}`,
      skuCode: l.skuCode,
      productName: l.productName || null,
      indentOnly: true,
      breakdown: {
        bookedQty: open, reservedQty: 0, pendingIndentQty: open, onPicklistQty: 0, dispatchedQty: 0,
        deliveredQty: 0, remainingReservedQty: 0, unallocatedQty: 0, releasedQty: 0, cancelledPicklistQty: 0,
      },
    };
  }),
];

/** Column totals of originalBookingRows(). */
export const originalBookingTotals = (rows) => (rows || []).reduce((t, { breakdown: b }) => ({
  booked: t.booked + b.bookedQty,
  confirmed: t.confirmed + b.reservedQty,
  pendingIndent: t.pendingIndent + b.pendingIndentQty,
  onPicklists: t.onPicklists + b.onPicklistQty,
  dispatched: t.dispatched + b.dispatchedQty,
  remaining: t.remaining + remainingQty(b),
  unallocated: t.unallocated + b.unallocatedQty,
}), { booked: 0, confirmed: 0, pendingIndent: 0, onPicklists: 0, dispatched: 0, remaining: 0, unallocated: 0 });

/**
 * The stages a partial picklist may be moved to from `current`: itself and
 * every later stage. The server refuses a backward move for a split batch
 * (dispatched goods cannot be un-dispatched by a dropdown); the control only
 * offers what it would accept.
 */
export const forwardStages = (current) => {
  const i = BOOKING_LIFECYCLE.findIndex((s) => s.key === current);
  return i < 0 ? BOOKING_LIFECYCLE : BOOKING_LIFECYCLE.slice(i);
};

export default {
  DONE_STAGES,
  istYmd,
  picklistReference,
  hasSplitBatches,
  followsPartialDispatch,
  eligibleQty,
  isOverdue,
  lineBreakdown,
  remainingQty,
  originalBookingRows,
  originalBookingTotals,
  forwardStages,
};
