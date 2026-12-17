/**
 * READY TO DISPATCH → PICKLIST → DISPATCHED — the quantity rules, in one place.
 *
 * Every customer type (Tata's partial picklists are a separate flow, see
 * utils/tataDispatch.js). Material held for a booking line comes from ARRIVALS:
 *
 *   'booking'  the stock reserved for the line at booking time — the line's
 *              confirmedQty minus every live inward allocation. Ready when the
 *              LINE's status is 'Ready for Dispatch' (the booking status).
 *   'inward'   one inward allocation (stock that arrived later against the
 *              indent, Order.allocations[] with source 'inward'). Ready when
 *              THAT allocation's own status is 'Ready for Dispatch'.
 *   'split'    one Tata partial dispatch (allocations[] with source 'split'),
 *              ready when ITS status is 'Ready for Dispatch'. Same rule: any
 *              allocated entry marked ready appears under Ready to Dispatch.
 *
 * A DISPATCH PICKLIST is one or more `Order.dispatches[]` entries sharing a
 * moment `at`, each drawn from one arrival of its line. They are kept OUT of
 * `allocations` on purpose: a dozen readers treat every non-'split' allocation
 * as indent stock that ADDED to confirmedQty (cancel releases it to the ledger,
 * reopens its indent, counts it in the Activity Log). A dispatch picklist is
 * none of that — it is a slice of units the line already holds.
 *
 *   state on the entry      meaning
 *   'Ready for Dispatch'    picklist generated, waiting to go out
 *   'Dispatched'            actually dispatched (dispatchedAt)
 *   'Delivered'             delivered
 *   'Cancelled'             picklist cancelled before dispatch — its units
 *                           are back on the arrival, ready for another one
 *
 * NOTHING HERE MOVES STOCK. The units left inventory when the PO was raised;
 * generating, dispatching or cancelling a picklist only records which units go
 * when. Pure: no I/O, no model import. Mirrored in frontend
 * utils/dispatchWorkflow.js — keep the two in step.
 */

const qty = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);

export const READY = 'Ready for Dispatch';
export const DISPATCH_DONE = Object.freeze(['Dispatched', 'Delivered']);

const isLive = (e) => e?.status !== 'Cancelled';
const sumQty = (list) => list.reduce((n, e) => n + qty(e.quantity), 0);
const isInward = (a) => (a?.source || 'inward') === 'inward';

/** The line's live dispatch-picklist entries. */
export const liveDispatches = (row) => (row?.dispatches || []).filter(isLive);

/** Live entries drawn from one arrival of this line. */
export const dispatchesFrom = (row, kind, seq = null) => liveDispatches(row)
  .filter((d) => d.arrivalKind === kind && (kind === 'booking' || Number(d.arrivalSeq) === Number(seq)));

/** Units of the line on live picklists drawn from its booking-time stock. */
export const baseDispatchQty = (row) => sumQty(dispatchesFrom(row, 'booking'));

/** 'inward' | 'split' — the arrival kind an allocation is, as a picklist names it. */
export const allocationKind = (a) => (isInward(a) ? 'inward' : 'split');

/**
 * What an allocation (inward or Tata split) still holds as its OWN units: its
 * quantity minus whatever live dispatch picklists have been drawn from it.
 * Those units are tracked (and shipped) by the picklists; the allocation's own
 * status speaks only for the rest.
 */
export const allocationOwnQty = (row, a) =>
  Math.max(0, qty(a?.quantity) - sumQty(dispatchesFrom(row, allocationKind(a), a?.seq)));
// Kept under its first name for the readers that import it.
export const inwardOwnQty = allocationOwnQty;

/** Whether any line of the booking carries a live dispatch picklist. */
export const hasDispatchBatches = (rows = []) => (rows || []).some((r) => liveDispatches(r).length > 0);

/**
 * The line's arrivals, each with what it holds and what is ready to pick now.
 *
 *   allocatedQty   units this arrival brought to the line
 *   onPicklistQty  of those, on a live picklist not yet dispatched
 *   dispatchedQty  of those, dispatched or delivered through a picklist
 *   readyQty       eligible for a new picklist right now (0 unless the
 *                  arrival's status is exactly 'Ready for Dispatch')
 *
 * Booking-time stock also gives up the units on Tata partial picklists
 * ('split' allocations): those are carved from the same reservation, so the
 * two flows can never pick the same unit twice.
 */
export const arrivalsOf = (row) => {
  if (!row || row.status === 'Cancelled') return [];
  const allocations = (row.allocations || []).filter(isLive);
  const inward = allocations.filter(isInward);
  const split = allocations.filter((a) => a.source === 'split');
  const out = [];

  const baseAllocated = Math.max(0, qty(row.confirmedQty) - sumQty(inward));
  if (baseAllocated > 0) {
    const fromBase = dispatchesFrom(row, 'booking');
    const free = Math.max(0, baseAllocated - sumQty(split) - sumQty(fromBase));
    out.push({
      kind: 'booking',
      seq: null,
      at: row.orderTimestamp || row.date || row.createdAt || null,
      indentNumber: null,
      status: row.status || 'PO Received',
      allocatedQty: baseAllocated,
      onPicklistQty: sumQty(fromBase.filter((d) => !DISPATCH_DONE.includes(d.status))),
      dispatchedQty: sumQty(fromBase.filter((d) => DISPATCH_DONE.includes(d.status))),
      readyQty: row.status === READY ? free : 0,
    });
  }

  for (const a of inward) {
    const from = dispatchesFrom(row, 'inward', a.seq);
    const status = a.status || 'PO Received';
    out.push({
      kind: 'inward',
      seq: a.seq,
      at: a.at || null,
      indentNumber: a.indentNumber || a.reservationId || null,
      status,
      allocatedQty: qty(a.quantity),
      onPicklistQty: sumQty(from.filter((d) => !DISPATCH_DONE.includes(d.status))),
      dispatchedQty: sumQty(from.filter((d) => DISPATCH_DONE.includes(d.status))),
      readyQty: status === READY ? allocationOwnQty(row, a) : 0,
    });
  }

  for (const a of split) {
    const from = dispatchesFrom(row, 'split', a.seq);
    const status = a.status || 'PO Received';
    out.push({
      kind: 'split',
      seq: a.seq,
      at: a.at || null,
      indentNumber: null,
      status,
      allocatedQty: qty(a.quantity),
      onPicklistQty: sumQty(from.filter((d) => !DISPATCH_DONE.includes(d.status))),
      dispatchedQty: sumQty(from.filter((d) => DISPATCH_DONE.includes(d.status))),
      readyQty: status === READY ? allocationOwnQty(row, a) : 0,
    });
  }
  return out;
};

/** The one arrival of `row` a selection names, or null. */
export const findArrival = (row, kind, seq = null) => arrivalsOf(row)
  .find((x) => x.kind === kind && (kind === 'booking' || Number(x.seq) === Number(seq))) || null;

/**
 * "Picklist N": numbered among the booking's dispatch picklists, oldest first,
 * cancelled included (they stay listed) — the frontend numbers them the same
 * way, so the number on screen, on paper and in the audit trail agree.
 *
 * @returns {Map<number, number>} batch time (ms) -> number
 */
export const dispatchNumbers = (rows = []) => {
  const times = [...new Set((rows || []).flatMap((r) => (r.dispatches || [])
    .filter((d) => d.at)
    .map((d) => new Date(d.at).getTime())))].sort((a, b) => a - b);
  return new Map(times.map((t, i) => [t, i + 1]));
};

/**
 * A dispatch picklist's unique reference, e.g. "BO-2026-000777-PL2". Derived,
 * never stored, so it can never collide. "PL" keeps it apart from a Tata
 * partial picklist's "PD" series on the same booking.
 */
export const dispatchReference = (orderId, number) => (orderId && number ? `${orderId}-PL${number}` : null);

export default {
  READY,
  DISPATCH_DONE,
  liveDispatches,
  dispatchesFrom,
  baseDispatchQty,
  allocationKind,
  allocationOwnQty,
  inwardOwnQty,
  hasDispatchBatches,
  arrivalsOf,
  findArrival,
  dispatchNumbers,
  dispatchReference,
};
