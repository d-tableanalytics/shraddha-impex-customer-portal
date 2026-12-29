/**
 * READY TO DISPATCH → PICKLIST → DISPATCHED, for every customer type.
 *
 * ===========================================================================
 * THE FLOW
 * ===========================================================================
 *
 *   1. READY. Material held for a booking line becomes eligible when its
 *      arrival is marked 'Ready for Dispatch' with the EXISTING controls: the
 *      booking status for stock reserved at booking time, an inward
 *      allocation's own status for stock that arrived later. Nothing new marks
 *      it ready. (utils/dispatchBatches.js#arrivalsOf)
 *   2. PICKLIST. Staff pick rows from the Ready to Dispatch table, each with a
 *      quantity up to what is ready, and generate picklists — one per arrival,
 *      or one for the whole selection. Each picklist is a set of
 *      `Order.dispatches[]` entries sharing a moment `at`, with its own number
 *      and derived reference ("BO-…-PL2").
 *   3. DISPATCHED. Confirming the dispatch moves the picklist to 'Dispatched'
 *      (with the actual dispatch date), later 'Delivered'. Forward only.
 *
 * The booking stays open until EVERY unit has gone out
 * (utils/tataDispatch.js#followsPiecewiseDispatch): its whole-booking
 * Dispatched/Delivered is refused until then, and the booking moves on by
 * itself — through applyBookingStatus, same email and timeline as a manual
 * change — once the last picklist lands (completeIfFullyShipped).
 *
 * Tata partial picklists are a separate flow (partialPicklist.service.js).
 * The two share one rule so they can never pick the same unit twice: both
 * read booking-time stock as confirmedQty minus every live allocation minus
 * every live booking-time dispatch picklist.
 *
 * ===========================================================================
 * NO STOCK MOVES HERE
 * ===========================================================================
 *
 * The units left inventory when the PO was raised (settleBooking 'consume').
 * Generating, dispatching, delivering and cancelling a picklist write nothing
 * to product counters, the ledger or the balance engine — each is an audit
 * event on the booking. The PO is also the gate: no picklist before it
 * (picklistBlockedBecause, the same test every other picklist uses).
 *
 * ===========================================================================
 * CONCURRENCY
 * ===========================================================================
 *
 * Generation reads eligibility and writes the entries in ONE transaction, so
 * two requests racing on a line conflict on the same document and the loser
 * re-runs against what the winner left. Status changes and cancellation are
 * single conditional writes (arrayFilters on the stage just read), so a
 * double click changes nothing the second time.
 */

import Order, { LINE_ORDER } from '../../models/Order.js';
import { runInTransaction } from '../../utils/transaction.js';
import { recordAudit } from '../../utils/auditLog.js';
import { picklistBlockedBecause } from './picklist.service.js';
import {
  READY, findArrival, dispatchNumbers, dispatchReference, dispatchesFrom, allocationOwnQty, DISPATCH_DONE,
} from '../../utils/dispatchBatches.js';
import { batchNumbers, picklistReference } from '../../utils/tataDispatch.js';
import { stageIndex } from '../../utils/bookingLifecycle.js';
import { isPlaceholderPo } from '../../utils/bookingLock.js';
import { parseIstDay, istDayStart, istYmd } from '../../utils/businessDay.js';
import { completeIfFullyShipped } from './partialPicklist.service.js';

const fail = (status, message, code = 'DISPATCH_PICKLIST') =>
  Object.assign(new Error(message), { statusCode: status, code });

const qty = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);
const poNumberOf = (rows) => rows.map((r) => r.poNumber).find((p) => !isPlaceholderPo(p)) || null;
const label = (number) => `Picklist ${number}`;
const actorName = (actor) => actor?.user || actor?.name || actor?.customerName || actor?.company || actor?.email || null;
const sameAt = (d, at) => d?.at && new Date(d.at).getTime() === new Date(at).getTime();
const arrivalText = (row, kind, seq, rows = null) => {
  if (kind === 'booking') return 'booking stock';
  const a = (row.allocations || []).find((x) => Number(x.seq) === Number(seq));
  if (kind === 'split') {
    const n = rows && a?.at ? batchNumbers(rows, 'split').get(new Date(a.at).getTime()) : null;
    return n ? `Partial Dispatch ${n} (${picklistReference(row.orderId, n)})` : 'partial dispatch';
  }
  return `inward allocation${a?.indentNumber ? ` from ${a.indentNumber}` : ` #${seq}`}`;
};

/**
 * Validate and normalise the selection: [{ lineId, arrivalKind, arrivalSeq, quantity }].
 * Each (line, arrival) may appear once; every quantity is a whole number ≥ 1.
 */
const normaliseItems = (items) => {
  const out = [];
  const seen = new Set();
  for (const raw of items || []) {
    const lineId = String(raw?.lineId ?? '').trim();
    const arrivalKind = ['booking', 'inward', 'split'].includes(raw?.arrivalKind) ? raw.arrivalKind : null;
    const arrivalSeq = arrivalKind === 'booking' ? null : Number(raw?.arrivalSeq);
    const quantity = Number(raw?.quantity);
    if (!lineId || !arrivalKind) throw fail(400, 'Every selected row needs its booking line and arrival.');
    if (arrivalKind !== 'booking' && !Number.isInteger(arrivalSeq)) throw fail(400, 'Say which allocation each row comes from.');
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw fail(400, 'Enter a whole dispatch quantity of at least 1 for every selected row.');
    }
    const key = `${lineId}|${arrivalKind}|${arrivalSeq ?? ''}`;
    if (seen.has(key)) throw fail(400, 'The same row was selected twice.');
    seen.add(key);
    out.push({ lineId, arrivalKind, arrivalSeq, quantity });
  }
  return out;
};

/**
 * Generate one picklist per dispatch batch from the Ready to Dispatch rows
 * chosen.
 *
 * @param {object}  args
 * @param {string}  args.orderId
 * @param {{lineId: string, arrivalKind: 'booking'|'inward', arrivalSeq?: number, quantity: number}[]} args.items
 * @param {boolean} [args.separateByArrival=true]  One picklist per arrival
 *        (booking stock, each inward allocation run); false puts the whole
 *        selection on one picklist.
 * @param {string}  [args.remarks]
 * @param {boolean} [args.dispatchNow=false]  Record the dispatch in the same
 *        step: the entries are written straight at 'Dispatched' (the Sales
 *        drawer's "Dispatch" button — the picklist is shown automatically on
 *        the Ready to Dispatch row, so there is no separate generate step).
 * @param {string}  [args.dispatchDate]  'YYYY-MM-DD' (IST), with dispatchNow; today when omitted.
 * @returns {Promise<{ orderId, picklists: { at, number, reference, lines }[], bookingStatus? }>}
 */
export const generateDispatchPicklists = async ({
  orderId, items, separateByArrival = true, remarks, dispatchNow = false, dispatchDate, actor, req,
}) => {
  const requested = normaliseItems(items);
  if (!requested.length) throw fail(400, 'Select at least one Ready to Dispatch row.');
  const note = remarks ? String(remarks).trim().slice(0, 500) || null : null;
  // Checked before anything is written: never in the future.
  const dispatchedAt = dispatchNow ? parseDispatchDay(dispatchDate, new Date(0)) : null;
  const firstStatus = dispatchNow ? 'Dispatched' : READY;

  const result = await runInTransaction(async (session) => {
    const opts = session ? { session } : {};
    const rows = await Order.find({ orderId }, null, opts).sort(LINE_ORDER);
    const blocked = picklistBlockedBecause(rows);
    if (blocked) throw fail(blocked.status, blocked.message);

    // Validate everything before writing anything.
    const plan = requested.map((item) => {
      const row = rows.find((r) => String(r._id) === item.lineId);
      if (!row) throw fail(404, `Booking line ${item.lineId} not found on ${orderId}.`);
      if (row.status === 'Cancelled') throw fail(409, `${row.skuCode} on this booking has been cancelled.`);
      const arrival = findArrival(row, item.arrivalKind, item.arrivalSeq);
      if (!arrival) throw fail(404, `That arrival of ${row.skuCode} is no longer on this booking.`);
      if (arrival.status !== READY) {
        throw fail(409, `${row.skuCode} (${arrivalText(row, item.arrivalKind, item.arrivalSeq, rows)}) is at "${arrival.status}", `
          + 'not Ready for Dispatch. Mark it ready first.');
      }
      if (item.quantity > arrival.readyQty) {
        throw fail(409, `Only ${arrival.readyQty} unit(s) of ${row.skuCode} (${arrivalText(row, item.arrivalKind, item.arrivalSeq, rows)}) `
          + 'are ready to dispatch — the rest is already on a picklist or dispatched.');
      }
      const group = !separateByArrival
        ? 'all'
        : item.arrivalKind === 'booking' ? 'booking' : `${item.arrivalKind}:${new Date(arrival.at || 0).getTime()}`;
      return { ...item, row, group };
    });

    // One moment per picklist: entries of one picklist share `at`, and each
    // picklist's `at` is distinct (a millisecond apart) so none can merge.
    const groups = [...new Set(plan.map((p) => p.group))];
    const base = Date.now();
    const atOf = new Map(groups.map((g, i) => [g, new Date(base + i)]));
    const touched = new Set();
    for (const p of plan) {
      const seqs = (p.row.dispatches || []).map((d) => d.seq || 0);
      const seq = (seqs.length ? Math.max(...seqs) : 0) + 1;
      const at = atOf.get(p.group);
      p.row.dispatches = [...(p.row.dispatches || []), {
        seq,
        quantity: p.quantity,
        at,
        arrivalKind: p.arrivalKind,
        arrivalSeq: p.arrivalSeq,
        status: firstStatus,
        statusAt: at,
        statusBy: actor?._id || null,
        ...(dispatchNow ? { dispatchedAt, dispatchedBy: actor?._id || null } : {}),
        createdBy: actor?._id || null,
        createdByName: actorName(actor),
        remarks: note,
      }];
      p.seq = seq;
      touched.add(p.row);
    }
    for (const row of touched) {
      row.markModified('dispatches');
      await row.save(opts);
    }

    const numbers = dispatchNumbers(rows);
    return {
      poNumber: poNumberOf(rows),
      picklists: groups.map((g) => {
        const at = atOf.get(g);
        const number = numbers.get(at.getTime()) ?? null;
        return {
          at,
          number,
          reference: dispatchReference(orderId, number),
          status: firstStatus,
          lines: plan.filter((p) => p.group === g).map((p) => ({
            lineId: p.lineId,
            skuCode: p.row.skuCode,
            seq: p.seq,
            quantity: p.quantity,
            arrivalKind: p.arrivalKind,
            arrivalSeq: p.arrivalSeq,
            arrival: arrivalText(p.row, p.arrivalKind, p.arrivalSeq, rows),
          })),
        };
      }),
    };
  }, { label: 'generateDispatchPicklists' });

  for (const pl of result.picklists) {
    await recordAudit(
      actor,
      dispatchNow ? 'Dispatch Picklist Dispatched' : 'Dispatch Picklist Generated',
      `${label(pl.number)} (${pl.reference}) ${dispatchNow ? `dispatched on ${istYmd(dispatchedAt)}` : 'generated'} for ${orderId}${result.poNumber ? ` (PO ${result.poNumber})` : ''}: `
      + `${pl.lines.map((l) => `${l.skuCode} x${l.quantity} from ${l.arrival}`).join(', ')}.`
      + `${note ? ` Remarks: ${note}` : ''} No stock moved.`,
      req,
      {
        meta: {
          orderId,
          poNumber: result.poNumber,
          picklist: pl.number,
          reference: pl.reference,
          at: pl.at,
          lines: pl.lines,
          skuCodes: [...new Set(pl.lines.map((l) => l.skuCode))],
          units: pl.lines.reduce((n, l) => n + l.quantity, 0),
          remarks: note,
          ...(dispatchNow ? { newStatus: 'Dispatched', dispatchedAt } : {}),
        },
      },
    );
  }

  if (!dispatchNow) return { orderId, picklists: result.picklists };

  // Exactly what confirming a picklist's dispatch does afterwards: drawn
  // allocations follow their picklists, and the last piece out completes the
  // booking (usual customer email). Neither may fail the dispatch itself.
  const moved = result.picklists.flatMap((pl) => pl.lines.map((l) => ({
    row: { _id: l.lineId }, d: { arrivalKind: l.arrivalKind, arrivalSeq: l.arrivalSeq },
  })));
  try {
    await advanceDrawnAllocations({ orderId, actor, moved });
  } catch (error) {
    console.error(`[DispatchPicklist] could not advance allocations on ${orderId}:`, error.message);
  }
  let bookingStatus = null;
  try {
    bookingStatus = await completeIfFullyShipped({ orderId, req });
  } catch (error) {
    console.error(`[DispatchPicklist] completion check failed for ${orderId}:`, error.message);
  }
  return { orderId, picklists: result.picklists, dispatchedAt, bookingStatus };
};

/** The picklist's live entries, with their rows. */
const entriesOf = (rows, at) => rows
  .filter((r) => r.status !== 'Cancelled')
  .flatMap((row) => (row.dispatches || [])
    .filter((d) => d.status !== 'Cancelled' && sameAt(d, at))
    .map((d) => ({ row, d })));

const parseAt = (raw) => {
  const at = new Date(raw);
  if (!raw || Number.isNaN(at.getTime())) throw fail(400, 'Say which picklist.');
  return at;
};

/**
 * The actual dispatch day, 'YYYY-MM-DD' (IST). Today when omitted. Never in
 * the future, never before the picklist was generated.
 */
const parseDispatchDay = (raw, generatedAt) => {
  if (raw === undefined || raw === null || raw === '') return new Date();
  const day = parseIstDay(raw);
  if (!day) throw fail(400, 'Enter the dispatch date as a date (YYYY-MM-DD).');
  const start = istDayStart(day);
  if (start.getTime() > istDayStart(new Date()).getTime()) throw fail(400, 'The dispatch date cannot be in the future.');
  if (start.getTime() < istDayStart(generatedAt).getTime()) {
    throw fail(400, `The dispatch date cannot be before the picklist was generated (${istYmd(generatedAt)}).`);
  }
  // Today: the real moment. An earlier day: that day's start (IST).
  return istYmd(start) === istYmd(new Date()) ? new Date() : start;
};

const NEXT = { Dispatched: READY, Delivered: 'Dispatched' };

/**
 * Confirm a picklist's dispatch ('Dispatched', with its date) or delivery
 * ('Delivered'). Forward only, one stage at a time; repeating the current
 * stage is a no-op (`changed: false`, no audit).
 *
 * @param {object} args
 * @param {string} args.orderId
 * @param {string} args.at            The picklist, as its timestamp.
 * @param {'Dispatched'|'Delivered'} args.status
 * @param {string} [args.dispatchDate] 'YYYY-MM-DD' — Dispatched only.
 */
export const setDispatchPicklistStatus = async ({
  orderId, at: rawAt, status, dispatchDate, actor, req,
}) => {
  const at = parseAt(rawAt);
  if (!NEXT[status]) throw fail(400, 'A picklist can be moved to Dispatched or Delivered.');

  const rows = await Order.find({ orderId }).sort(LINE_ORDER).lean();
  const entries = entriesOf(rows, at);
  if (!entries.length) throw fail(404, 'Picklist not found.');
  const number = dispatchNumbers(rows).get(at.getTime()) ?? null;

  if (entries.every(({ d }) => d.status === status)) {
    return { orderId, at, status, changed: false };
  }
  const from = NEXT[status];
  const wrong = entries.find(({ d }) => d.status !== from && d.status !== status);
  if (wrong) {
    throw fail(409, status === 'Delivered'
      ? `${label(number)} has not been dispatched yet — confirm its dispatch first.`
      : `${label(number)} is already at "${wrong.d.status}". A picklist only moves forward.`);
  }

  const now = new Date();
  const set = {
    'dispatches.$[d].status': status,
    'dispatches.$[d].statusAt': now,
    'dispatches.$[d].statusBy': actor?._id ?? null,
  };
  let dispatchedAt = null;
  if (status === 'Dispatched') {
    dispatchedAt = parseDispatchDay(dispatchDate, at);
    set['dispatches.$[d].dispatchedAt'] = dispatchedAt;
    set['dispatches.$[d].dispatchedBy'] = actor?._id ?? null;
  }

  const result = await Order.updateMany(
    { orderId, status: { $ne: 'Cancelled' }, 'dispatches.at': at },
    { $set: set },
    { arrayFilters: [{ 'd.at': at, 'd.status': from }] },
  );
  if (!result.modifiedCount) {
    // A twin request moved it first; it has already written the audit entry.
    return { orderId, at, status, changed: false };
  }

  const moved = entries.filter(({ d }) => d.status === from);
  const poNumber = poNumberOf(rows);
  const reference = dispatchReference(orderId, number);
  await recordAudit(
    actor,
    'Dispatch Picklist Status Updated',
    `${label(number)} (${reference}) on ${orderId}${poNumber ? ` (PO ${poNumber})` : ''} → ${status}`
    + `${dispatchedAt ? ` on ${istYmd(dispatchedAt)}` : ''}: `
    + `${moved.map(({ row, d }) => `${row.skuCode} x${d.quantity}`).join(', ')}. No stock moved.`,
    req,
    {
      meta: {
        orderId,
        poNumber,
        picklist: number,
        reference,
        at,
        previousStatus: from,
        newStatus: status,
        dispatchedAt,
        units: moved.reduce((n, { d }) => n + qty(d.quantity), 0),
        skuCodes: [...new Set(moved.map(({ row }) => row.skuCode))],
        entries: moved.map(({ row, d }) => ({ lineId: String(row._id), skuCode: row.skuCode, seq: d.seq, quantity: d.quantity })),
      },
    },
  );

  // An allocation (inward or Tata partial dispatch) every unit of which has
  // now gone through picklists follows them to the same stage, so its own row
  // never reads "Ready for Dispatch" over goods that have left.
  try {
    await advanceDrawnAllocations({ orderId, actor, moved });
  } catch (error) {
    console.error(`[DispatchPicklist] could not advance allocations on ${orderId}:`, error.message);
  }

  // The last piece out (or delivered) moves the whole booking on, exactly as a
  // manual whole-booking change would. Never fails the status change itself.
  let bookingStatus = null;
  try {
    bookingStatus = await completeIfFullyShipped({ orderId, req });
  } catch (error) {
    console.error(`[DispatchPicklist] completion check failed for ${orderId}:`, error.message);
  }

  return { orderId, at, status, changed: true, dispatchedAt, bookingStatus };
};

/**
 * Move each parent allocation of the picklist just moved to Dispatched /
 * Delivered once ALL its units are on picklists (own quantity 0) and every
 * one of those picklists has reached that stage. Forward only, a conditional
 * write per allocation. No email: the booking's own completion mail covers
 * the customer. Audited as a picklist-driven status change.
 */
const advanceDrawnAllocations = async ({ orderId, actor, moved }) => {
  const parents = new Map();
  for (const { row, d } of moved) {
    if (d.arrivalKind === 'booking') continue;
    parents.set(`${row._id}|${d.arrivalKind}|${d.arrivalSeq}`, { lineId: row._id, kind: d.arrivalKind, seq: Number(d.arrivalSeq) });
  }
  if (!parents.size) return;
  const rows = await Order.find({ orderId }).sort(LINE_ORDER).lean();
  for (const { lineId, kind, seq } of parents.values()) {
    const row = rows.find((r) => String(r._id) === String(lineId));
    const a = (row?.allocations || []).find((x) => x.seq === seq && (x.source || 'inward') === kind && x.status !== 'Cancelled');
    if (!a || allocationOwnQty(row, a) > 0) continue;
    const children = dispatchesFrom(row, kind, seq);
    if (!children.length || !children.every((c) => DISPATCH_DONE.includes(c.status))) continue;
    const target = children.every((c) => c.status === 'Delivered') ? 'Delivered' : 'Dispatched';
    if (stageIndex(a.status || 'PO Received') >= stageIndex(target)) continue;
    const now = new Date();
    const res = await Order.updateOne(
      { _id: lineId, allocations: { $elemMatch: { seq, status: a.status ?? null } } },
      { $set: { 'allocations.$[a].status': target, 'allocations.$[a].statusAt': now, 'allocations.$[a].statusBy': actor?._id ?? null } },
      { arrayFilters: [{ 'a.seq': seq, 'a.status': a.status ?? null }] },
    );
    if (res.modifiedCount) {
      await recordAudit(
        actor,
        kind === 'split' ? 'Partial Picklist Status Updated' : 'Allocation Status Updated',
        `${arrivalText(row, kind, seq, rows)} on ${orderId} → ${target}: all ${a.quantity} unit(s) of ${row.skuCode} went out on dispatch picklists.`,
        null,
        { meta: { orderId, lineId: String(lineId), seq, kind, previousStatus: a.status || 'PO Received', newStatus: target, viaDispatchPicklists: true } },
      );
    }
  }
};

/**
 * Cancel a picklist that has not been dispatched. Its units go back to the
 * arrival they came from, ready for another picklist; no stock moves.
 */
export const cancelDispatchPicklist = async ({ orderId, at: rawAt, reason, actor, req }) => {
  const at = parseAt(rawAt);
  const note = String(reason || '').trim().slice(0, 300) || null;

  const rows = await Order.find({ orderId }).sort(LINE_ORDER).lean();
  const entries = entriesOf(rows, at);
  if (!entries.length) throw fail(404, 'Picklist not found.');
  const number = dispatchNumbers(rows).get(at.getTime()) ?? null;
  const gone = entries.find(({ d }) => d.status !== READY);
  if (gone) {
    throw fail(409, `${label(number)} is already "${gone.d.status}" and can no longer be cancelled.`);
  }

  const now = new Date();
  const result = await Order.updateMany(
    { orderId, 'dispatches.at': at },
    {
      $set: {
        'dispatches.$[d].status': 'Cancelled',
        'dispatches.$[d].statusAt': now,
        'dispatches.$[d].statusBy': actor?._id ?? null,
        'dispatches.$[d].cancelledAt': now,
        'dispatches.$[d].cancelledBy': actor?._id ?? null,
        'dispatches.$[d].cancellationReason': note,
      },
    },
    { arrayFilters: [{ 'd.at': at, 'd.status': READY }] },
  );
  if (!result.modifiedCount) throw fail(409, 'This picklist was just changed or dispatched. Refresh and check.');

  const poNumber = poNumberOf(rows);
  const reference = dispatchReference(orderId, number);
  await recordAudit(
    actor,
    'Dispatch Picklist Cancelled',
    `${label(number)} (${reference}) on ${orderId}${poNumber ? ` (PO ${poNumber})` : ''} cancelled: `
    + `${entries.map(({ row, d }) => `${row.skuCode} x${d.quantity}`).join(', ')}`
    + `${note ? `. Reason: ${note}` : '.'} The units are ready to dispatch again; no stock moved.`,
    req,
    {
      meta: {
        orderId,
        poNumber,
        picklist: number,
        reference,
        at,
        reason: note,
        units: entries.reduce((n, { d }) => n + qty(d.quantity), 0),
        skuCodes: [...new Set(entries.map(({ row }) => row.skuCode))],
      },
    },
  );

  return { orderId, at, status: 'Cancelled', reference };
};

export default { generateDispatchPicklists, setDispatchPicklistStatus, cancelDispatchPicklist };
