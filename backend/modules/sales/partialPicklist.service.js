/**
 * TATA PARTIAL PICKLISTS — book the full quantity once, dispatch it in pieces.
 *
 * ===========================================================================
 * THE SHAPE OF THE RULE
 * ===========================================================================
 *
 * A Tata customer's booking is reserved in full at confirmation, exactly like
 * any other customer's (confirmBooking / runConfirmBooking — nothing here
 * changes that path). What is different is what happens AFTER the PO is
 * raised: instead of one pick-and-dispatch of the whole line, staff may carve
 * it into several partial picklists, each dispatched on its own date, until
 * nothing of the line remains.
 *
 * `Order.allocations` already models exactly this shape — a batch of units
 * picked and dispatched together, with its own status, tracked separately from
 * the line's own status (see models/Order.js and modules/orders/
 * order.controller.js#updateAllocationBatchStatus) — for a DIFFERENT reason:
 * stock that arrived LATER against an indent. This reuses the same mechanism
 * for a Tata booking's OWN already-reserved quantity, distinguished by
 * `source: 'split'` so the two are never confused:
 *
 *                              source: 'inward'      source: 'split'
 *   where the quantity         later indent stock,    the line's own
 *   comes from                 added on top            confirmedQty
 *   confirmedQty                INCREASES               UNCHANGED
 *   stock ledger on cancel       units restored          nothing moves —
 *                                                         nothing was taken
 *   indent reopened on cancel   yes                      n/a — no indent
 *
 * `eligibleQty` (picklist.service.js) — confirmedQty minus every live
 * allocation — already reports "what is left to pick" correctly for BOTH
 * kinds without needing to know which one it is, which is what lets a split
 * batch reuse it unmodified, and lets `buildPicklist` and the frontend's
 * `allocationBatches()` keep working on split batches with no changes of
 * their own.
 *
 * ===========================================================================
 * THE STOCK NEVER MOVES HERE
 * ===========================================================================
 *
 * The units left inventory when the PO was raised (settleBooking 'consume',
 * the same for every customer type). Generating, editing, cancelling and
 * dispatching a partial picklist therefore write nothing to the product
 * counters, the stock ledger or the balance engine — each is an Activity
 * (audit) event on the booking, never a stock movement. Only cancelling the
 * BOOKING moves stock, and then only what has not shipped (cancelBooking).
 *
 * ===========================================================================
 * PROGRESSING, EDITING AND CANCELLING A BATCH
 * ===========================================================================
 *
 * Moving a split batch through PO Received -> Ready for Dispatch -> Dispatched
 * -> Delivered reuses the EXISTING
 * PUT /orders/booking/:orderId/allocation-batches/status endpoint — forward
 * only for a split batch, see updateAllocationBatchStatus. This file adds the
 * completion check that runs afterwards (`afterBatchStatusChange`).
 *
 * An UNPROCESSED batch (still 'PO Received') may have its quantities, its
 * requested dispatch date or its remarks changed (`updatePartialPicklist`), or
 * be cancelled (`cancelPartialPicklist`). Cancelling is its own function rather
 * than a reuse of `cancelInwardAllocation`, because that one releases stock to
 * the ledger and reopens an indent — wrong on both counts here. Cancelling is
 * exactly one write: flip the entry to 'Cancelled'. `eligibleQty` then reports
 * the quantity as pickable again, on THIS booking, by construction — never
 * touching `availableForSale`.
 *
 * ===========================================================================
 * CONCURRENCY
 * ===========================================================================
 *
 * No two requests may carve out more than what is actually left. Reading
 * eligibility and writing the batch happen inside ONE transaction
 * (utils/transaction.js): two requests racing on the same line each write to
 * the SAME Order document, so MongoDB resolves the race itself — the loser
 * gets a transient conflict and `runInTransaction` re-runs it from a fresh
 * read, which re-checks eligibility against whatever the winner left.
 */

import Order, { LINE_ORDER } from '../../models/Order.js';
import User from '../../models/User.js';
import Reservation from '../../models/Reservation.js';
import { runInTransaction } from '../../utils/transaction.js';
import { recordAudit } from '../../utils/auditLog.js';
import { picklistBlockedBecause, eligibleQty } from './picklist.service.js';
import {
  bookingFullyDispatched, followsPartialDispatch, lineBreakdown, batchNumbers, isOverdue, DONE_STAGES,
  picklistReference,
} from '../../utils/tataDispatch.js';
import { openBookingIndentQty } from '../../utils/stockSettlement.js';
import { isPlaceholderPo } from '../../utils/bookingLock.js';
import { bookingStatusOf, stageIndex } from '../../utils/bookingLifecycle.js';
import { applyBookingStatus } from '../orders/bookingStatus.service.js';
import { parseIstDay, istDayStart, istYmd } from '../../utils/businessDay.js';

const fail = (status, message, code = 'TATA_PICKLIST') =>
  Object.assign(new Error(message), { statusCode: status, code });

const qty = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);
const NOT_PARTIAL = 'Partial picklists apply to Tata customer bookings only.';

/** The booking's owning customer, or null. Same shape every caller here needs. */
const ownerOf = async (rows) => {
  const id = rows[0]?.user;
  return id ? User.findById(id, 'customerCategory company user customerName email preferences').lean() : null;
};

const poNumberOf = (rows) => rows.map((r) => r.poNumber).find((p) => !isPlaceholderPo(p)) || null;
const batchLabel = (number) => `Partial Dispatch ${number}`;
// The name stamped on a picklist as its creator: the same order of fields the
// booking-status timeline uses for "changed by".
const actorName = (actor) => actor?.user || actor?.customerName || actor?.company || actor?.email || null;
const sameAt = (a, at) => a?.at && new Date(a.at).getTime() === new Date(at).getTime();

const parseDispatchDate = (raw) => {
  const day = parseIstDay(raw);
  if (!day) throw fail(400, 'Enter the requested dispatch date as a date (YYYY-MM-DD).');
  return istDayStart(day);
};

/**
 * Validate the booking is one a partial picklist can be worked on right now.
 * Throws; never returns a reason object, unlike `picklistBlockedBecause`,
 * because every caller here needs to stop on the first problem.
 */
const assertSplittable = async (orderId, session = null) => {
  const rows = await Order.find({ orderId }, null, session ? { session } : {}).sort(LINE_ORDER);
  const blocked = picklistBlockedBecause(rows);
  if (blocked) throw fail(blocked.status, blocked.message);

  const customer = await ownerOf(rows);
  if (!followsPartialDispatch(rows, customer)) throw fail(400, NOT_PARTIAL, 'NOT_TATA');
  return { rows, customer };
};

/** Open indent balance per SKU for the booking's own PI indent. */
const waitingBySku = async (orderId) => {
  const lines = await Reservation.find(
    { indentNumber: orderId.replace(/^[A-Z]+-/, 'PI-'), status: { $in: ['Pending', 'Partially Confirmed'] } },
    'skuCode quantity',
  ).lean();
  const out = new Map();
  for (const l of lines) out.set(l.skuCode, (out.get(l.skuCode) || 0) + qty(l.quantity));
  return out;
};

/**
 * The booking's batches, one entry per batch (`at`), oldest first: what the
 * screen lists and what the Tata Dispatches list flattens across bookings.
 */
export const batchesOf = (rows, now = new Date()) => {
  const numbers = { split: batchNumbers(rows, 'split'), inward: batchNumbers(rows, 'inward') };
  const byAt = new Map();
  for (const r of rows) {
    for (const a of r.allocations || []) {
      if (!a.at) continue;
      const key = new Date(a.at).getTime();
      if (!byAt.has(key)) byAt.set(key, { at: a.at, entries: [] });
      byAt.get(key).entries.push({ row: r, a });
    }
  }
  return [...byAt.entries()].sort(([x], [y]) => x - y).map(([time, { at, entries }]) => {
    const kind = entries.every(({ a }) => a.source === 'split') ? 'split' : 'inward';
    const live = entries.filter(({ a }) => a.status !== 'Cancelled');
    const stages = new Set(live.map(({ a }) => a.status || 'PO Received'));
    const first = entries[0].a;
    const status = live.length === 0 ? 'Cancelled' : stages.size === 1 ? [...stages][0] : 'mixed';
    return {
      at,
      kind,
      number: numbers[kind].get(time) ?? null,
      reference: kind === 'split' ? picklistReference(entries[0].row.orderId, numbers.split.get(time)) : null,
      createdAt: at,
      createdByName: first.createdByName || null,
      label: kind === 'split' ? batchLabel(numbers.split.get(time)) : `Inward allocation ${numbers.inward.get(time)}`,
      status,
      quantity: live.reduce((n, { a }) => n + qty(a.quantity), 0),
      requestedDispatchDate: first.requestedDispatchDate || null,
      remarks: first.remarks || null,
      overdue: live.some(({ a }) => isOverdue(a, now)),
      entries: entries.map(({ row, a }) => ({
        lineId: String(row._id),
        skuCode: row.skuCode,
        seq: a.seq,
        quantity: qty(a.quantity),
        status: a.status || 'PO Received',
        statusAt: a.statusAt || null,
        cancelledAt: a.cancelledAt || null,
        cancellationReason: a.cancellationReason || null,
      })),
    };
  });
};

/**
 * What the screen needs to offer: per live SKU line every quantity the desk
 * reads (see lineBreakdown), plus the batch history, so staff can see every
 * partial dispatch against this booking without leaving it.
 */
export const partialPicklistView = async (orderId) => {
  const { rows, customer } = await assertSplittable(orderId);
  const live = rows.filter((r) => r.status !== 'Cancelled');
  const waiting = await waitingBySku(orderId);
  const awaitingIndent = [...waiting.values()].reduce((n, v) => n + v, 0);

  const lines = live.map((r) => {
    const b = lineBreakdown(r, { waitingOnIndent: waiting.get(r.skuCode) || 0 });
    return {
      lineId: String(r._id),
      skuCode: r.skuCode,
      brand: r.brand ?? null,
      confirmedQty: qty(r.confirmedQty),
      ...b,
      // Kept under their earlier names for existing readers.
      pickedNotDispatchedQty: b.onPicklistQty,
      eligibleForPicklistQty: eligibleQty(r),
    };
  });

  const sum = (key) => lines.reduce((n, l) => n + qty(l[key]), 0);
  return {
    orderId,
    poNumber: poNumberOf(rows),
    customer: customer
      ? { name: customer.customerName || customer.user, company: customer.company, category: customer.customerCategory || null }
      : null,
    lines,
    batches: batchesOf(rows).filter((b) => b.kind === 'split'),
    totals: {
      bookedQty: sum('bookedQty'),
      reservedQty: sum('reservedQty'),
      pendingIndentQty: awaitingIndent,
      onPicklistQty: sum('onPicklistQty'),
      dispatchedQty: sum('dispatchedQty'),
      deliveredQty: sum('deliveredQty'),
      remainingReservedQty: sum('remainingReservedQty'),
      unallocatedQty: sum('unallocatedQty'),
    },
    awaitingIndentQty: awaitingIndent,
    fullyDispatched: bookingFullyDispatched(live, 'Dispatched', { awaitingIndent }),
  };
};

const normaliseLines = (lines) => {
  const requested = (lines || [])
    .map((l) => ({ lineId: String(l.lineId ?? l.id ?? ''), quantity: Number(l.quantity) }))
    .filter((l) => l.lineId);
  for (const l of requested) {
    if (!Number.isInteger(l.quantity) || l.quantity < 1) {
      throw fail(400, 'Enter a whole quantity of at least 1 for every SKU on the picklist.');
    }
  }
  const seen = new Set();
  for (const l of requested) {
    if (seen.has(l.lineId)) throw fail(400, 'The same SKU line was listed twice.');
    seen.add(l.lineId);
  }
  return requested;
};

/**
 * Generate one partial picklist: one allocation batch, one or more SKU lines,
 * one shared timestamp. Mirrors an inward allocation run in every way except
 * where it takes its quantity from (see the file header).
 *
 * @param {object}   args
 * @param {string}   args.orderId
 * @param {{lineId: string, quantity: number}[]} args.lines
 * @param {string}   args.requestedDispatchDate  'YYYY-MM-DD', required.
 * @param {string}   [args.remarks]
 */
export const generatePartialPicklist = async ({
  orderId, lines, requestedDispatchDate, remarks, actor, req,
}) => {
  const requested = normaliseLines(lines);
  if (!requested.length) throw fail(400, 'Choose at least one SKU line to put on the picklist.');

  // Mandatory: the customer is told which date to expect each partial
  // dispatch by, and the desk schedules the warehouse against it.
  const dispatchOn = parseDispatchDate(requestedDispatchDate);
  const note = remarks ? String(remarks).trim().slice(0, 500) || null : null;

  const result = await runInTransaction(async (session) => {
    const opts = session ? { session } : {};
    const { rows } = await assertSplittable(orderId, session);

    const at = new Date();
    const made = [];
    for (const { lineId, quantity } of requested) {
      const row = rows.find((r) => String(r._id) === lineId);
      if (!row) throw fail(404, `Booking line ${lineId} not found on ${orderId}.`);
      if (row.status === 'Cancelled') throw fail(409, `${row.skuCode} on this booking has been cancelled.`);

      const eligible = eligibleQty(row);
      if (quantity > eligible) {
        throw fail(
          409,
          `Only ${eligible} unit(s) of ${row.skuCode} are left to put on a picklist `
          + `(the rest is already dispatched or on another active picklist).`,
        );
      }

      const existingSeqs = (row.allocations || []).map((a) => a.seq || 0);
      const seq = (existingSeqs.length ? Math.max(...existingSeqs) : 0) + 1;
      row.allocations = [...(row.allocations || []), {
        seq,
        quantity,
        indentNumber: null,
        reservationId: null,
        at,
        status: 'PO Received',
        source: 'split',
        requestedDispatchDate: dispatchOn,
        remarks: note,
        createdBy: actor?._id || null,
        createdByName: actorName(actor),
      }];
      await row.save(opts);
      made.push({ lineId, skuCode: row.skuCode, quantity, seq });
    }
    const number = batchNumbers(rows, 'split').get(at.getTime()) ?? null;
    return { at, lines: made, number, reference: picklistReference(orderId, number), poNumber: poNumberOf(rows) };
  }, { label: 'generatePartialPicklist' });

  await recordAudit(
    actor,
    'Partial Picklist Generated',
    `${batchLabel(result.number)} (${result.reference}) drawn against ${orderId}${result.poNumber ? ` (PO ${result.poNumber})` : ''}: `
    + `${result.lines.map((l) => `${l.skuCode} x${l.quantity}`).join(', ')}, `
    + `requested for ${istYmd(dispatchOn)}.${note ? ` Remarks: ${note}` : ''}`,
    req,
    {
      meta: {
        orderId,
        poNumber: result.poNumber,
        batch: result.number,
        reference: result.reference,
        at: result.at,
        lines: result.lines,
        skuCodes: [...new Set(result.lines.map((l) => l.skuCode))],
        units: result.lines.reduce((n, l) => n + l.quantity, 0),
        requestedDispatchDate: istYmd(dispatchOn),
        remarks: note,
      },
    },
  );

  return {
    orderId,
    at: result.at,
    batch: result.number,
    reference: result.reference,
    createdByName: actorName(actor),
    requestedDispatchDate: istYmd(dispatchOn),
    remarks: note,
    lines: result.lines,
  };
};

/**
 * Change an UNPROCESSED partial picklist: the quantity of any SKU already on
 * it, its requested dispatch date, its remarks — any or all of them.
 *
 * A quantity may rise only as far as the line still has unallocated; lowering
 * it hands the difference back to the booking's own eligible balance. Nothing
 * here touches stock (see the file header). Every entry of the batch must
 * still be at 'PO Received' — once it is being picked, it is a fact in the
 * warehouse, not a plan.
 *
 * @param {object}   args
 * @param {string}   args.orderId
 * @param {string}   args.at            The batch, as its timestamp.
 * @param {{lineId: string, quantity: number}[]} [args.lines]
 * @param {string}   [args.requestedDispatchDate]  'YYYY-MM-DD'.
 * @param {string}   [args.remarks]     '' clears them.
 */
export const updatePartialPicklist = async ({
  orderId, at, lines, requestedDispatchDate, remarks, actor, req,
}) => {
  const when = new Date(at);
  if (!at || Number.isNaN(when.getTime())) throw fail(400, 'Say which picklist to change.');
  const requested = normaliseLines(lines);
  const dispatchOn = requestedDispatchDate === undefined || requestedDispatchDate === null
    ? undefined
    : parseDispatchDate(requestedDispatchDate);
  const note = remarks === undefined || remarks === null ? undefined : (String(remarks).trim().slice(0, 500) || null);
  if (!requested.length && dispatchOn === undefined && note === undefined) {
    throw fail(400, 'Nothing to change — give a new quantity, dispatch date or remarks.');
  }

  const result = await runInTransaction(async (session) => {
    const opts = session ? { session } : {};
    const { rows } = await assertSplittable(orderId, session);

    const entries = rows.flatMap((row) => (row.allocations || [])
      .filter((a) => a.source === 'split' && a.status !== 'Cancelled' && sameAt(a, when))
      .map((a) => ({ row, a })));
    if (!entries.length) throw fail(404, 'Picklist not found.');
    const moved = entries.find(({ a }) => (a.status || 'PO Received') !== 'PO Received');
    if (moved) {
      throw fail(
        409,
        `This picklist is already at "${moved.a.status}" and can no longer be changed — only an unprocessed picklist may be.`,
      );
    }

    const changes = [];
    for (const { lineId, quantity } of requested) {
      const hit = entries.find(({ row }) => String(row._id) === lineId);
      if (!hit) throw fail(400, 'Only SKUs already on this picklist can be changed here. Generate another picklist for a different SKU.');
      const { row, a } = hit;
      if (quantity === a.quantity) continue;
      const ceiling = a.quantity + eligibleQty(row);
      if (quantity > ceiling) {
        throw fail(409, `${row.skuCode} can go up to ${ceiling} unit(s) on this picklist — the rest is already dispatched or on another active picklist.`);
      }
      changes.push({ field: 'quantity', lineId, skuCode: row.skuCode, seq: a.seq, from: a.quantity, to: quantity });
      a.quantity = quantity;
    }

    const first = entries[0].a;
    const fromDate = first.requestedDispatchDate ? istYmd(first.requestedDispatchDate) : null;
    if (dispatchOn !== undefined && istYmd(dispatchOn) !== fromDate) {
      changes.push({ field: 'requestedDispatchDate', from: fromDate, to: istYmd(dispatchOn) });
      for (const { a } of entries) a.requestedDispatchDate = dispatchOn;
    }
    if (note !== undefined && note !== (first.remarks || null)) {
      changes.push({ field: 'remarks', from: first.remarks || null, to: note });
      for (const { a } of entries) a.remarks = note;
    }
    if (!changes.length) return { changes, number: null, poNumber: null };

    for (const row of new Set(entries.map(({ row }) => row))) {
      row.markModified('allocations');
      await row.save(opts);
    }
    return {
      changes,
      number: batchNumbers(rows, 'split').get(when.getTime()) ?? null,
      poNumber: poNumberOf(rows),
      skuCodes: [...new Set(entries.map(({ row }) => row.skuCode))],
    };
  }, { label: 'updatePartialPicklist' });

  if (!result.changes.length) {
    return { orderId, at: when, changed: false, changes: [] };
  }

  const describe = (c) => (c.field === 'quantity'
    ? `${c.skuCode} ${c.from} → ${c.to}`
    : c.field === 'requestedDispatchDate'
      ? `dispatch date ${c.from || '—'} → ${c.to}`
      : `remarks "${c.from || '—'}" → "${c.to || '—'}"`);
  await recordAudit(
    actor,
    'Partial Picklist Updated',
    `${batchLabel(result.number)} on ${orderId}${result.poNumber ? ` (PO ${result.poNumber})` : ''} changed: `
    + `${result.changes.map(describe).join('; ')}.`,
    req,
    {
      meta: {
        orderId,
        poNumber: result.poNumber,
        batch: result.number,
        reference: picklistReference(orderId, result.number),
        at: when,
        changes: result.changes,
        skuCodes: result.skuCodes,
      },
    },
  );

  return { orderId, at: when, batch: result.number, changed: true, changes: result.changes };
};

/**
 * Cancel one UNPROCESSED split batch entry. Refused once it has moved past
 * 'PO Received' — picked or dispatched units are not simply undone.
 *
 * No stock moves and no indent is touched (see the file header); the only
 * write is the status flip, guarded the same way `cancelInwardAllocation`
 * guards its own, so two cancellations of the same batch cannot both succeed.
 */
export const cancelPartialPicklist = async ({ orderId, lineId, seq, reason, actor, req }) => {
  const seqNo = Number(seq);
  if (!orderId || !lineId || !Number.isInteger(seqNo)) throw fail(400, 'Say which picklist to cancel.');
  const note = String(reason || '').trim().slice(0, 300) || null;

  const rows = await Order.find({ orderId }).sort(LINE_ORDER).lean();
  const row = rows.find((r) => String(r._id) === String(lineId));
  if (!row) throw fail(404, 'Booking line not found.');

  // A split entry exists only on a booking delivered in partial picklists, so
  // finding one is the whole eligibility test — whatever the customer's
  // category says today (see followsPartialDispatch).
  const allocation = (row.allocations || []).find((a) => a.seq === seqNo && a.source === 'split');
  if (!allocation) throw fail(404, 'Picklist not found.');
  if (allocation.status === 'Cancelled') throw fail(409, 'This picklist is already cancelled.');
  const stage = allocation.status || 'PO Received';
  if (stage !== 'PO Received') {
    throw fail(409, `This picklist is already at "${stage}" and can no longer be cancelled — only an unprocessed picklist may be.`);
  }

  const now = new Date();
  const flipped = await Order.updateOne(
    {
      _id: lineId,
      orderId,
      status: { $ne: 'Cancelled' },
      allocations: { $elemMatch: { seq: seqNo, source: 'split', status: 'PO Received' } },
    },
    {
      $set: {
        'allocations.$[a].status': 'Cancelled',
        'allocations.$[a].statusAt': now,
        'allocations.$[a].statusBy': actor?._id ?? null,
        'allocations.$[a].cancelledAt': now,
        'allocations.$[a].cancelledBy': actor?._id ?? null,
        'allocations.$[a].cancellationReason': note,
      },
    },
    { arrayFilters: [{ 'a.seq': seqNo, 'a.source': 'split', 'a.status': 'PO Received' }] },
  );
  if (flipped.modifiedCount !== 1) {
    throw fail(409, 'This picklist was just changed or dispatched. Refresh and check.');
  }

  const number = batchNumbers(rows, 'split').get(new Date(allocation.at).getTime()) ?? null;
  const poNumber = poNumberOf(rows);
  await recordAudit(
    actor,
    'Partial Picklist Cancelled',
    `${batchLabel(number)} on ${orderId}${poNumber ? ` (PO ${poNumber})` : ''}: `
    + `${allocation.quantity} unit(s) of ${row.skuCode} cancelled (was ${stage})`
    + (note ? `. Reason: ${note}` : '.')
    + ' The quantity is available for another picklist on this booking; no stock moved.',
    req,
    {
      meta: {
        orderId,
        poNumber,
        batch: number,
        reference: picklistReference(orderId, number),
        at: allocation.at,
        lineId,
        seq: seqNo,
        skuCode: row.skuCode,
        quantity: allocation.quantity,
        previousStatus: stage,
        newStatus: 'Cancelled',
        reason: note,
      },
    },
  );

  return { orderId, lineId, seq: seqNo, skuCode: row.skuCode, quantity: allocation.quantity, status: 'Cancelled' };
};

/**
 * Move a booking delivered in partial picklists to 'Dispatched' or
 * 'Delivered' once — and only once — every unit of the ORIGINAL booking has
 * reached that stage: every live line fully out under its batches, and nothing
 * still waiting on the booking's indent. Never moves a booking backwards.
 *
 * Goes through applyBookingStatus, the exact path a manual whole-booking
 * change takes — same email, same timeline entry, same notification — with an
 * actor of `null` because nobody clicked it.
 *
 * @returns {Promise<string|null>} the stage it moved the booking to, if any.
 */
export const completeIfFullyShipped = async ({ orderId, req = null }) => {
  const rows = await Order.find({ orderId }).sort(LINE_ORDER).lean();
  if (!rows.length || rows.every((r) => r.status === 'Cancelled')) return null;
  const awaitingIndent = await openBookingIndentQty(orderId);
  const target = bookingFullyDispatched(rows, 'Delivered', { awaitingIndent })
    ? 'Delivered'
    : bookingFullyDispatched(rows, 'Dispatched', { awaitingIndent }) ? 'Dispatched' : null;
  if (!target) return null;
  if (stageIndex(bookingStatusOf(rows)) >= stageIndex(target)) return null;

  const result = await applyBookingStatus({
    orderId,
    status: target,
    remarks: `All partial dispatches complete — every unit has reached "${target}".`,
    actor: null,
    req,
  });
  return result.ok && result.changed ? target : null;
};

/**
 * Run after ANY allocation batch (inward or split) is moved to a new status —
 * called from updateAllocationBatchStatus. A no-op for every booking that is
 * not delivered in partial picklists, and for every status that is not a
 * dispatch milestone, so it costs nothing on the hot path it shares with the
 * inward-allocation screen.
 */
export const afterBatchStatusChange = async ({ orderId, status, req }) => {
  if (!DONE_STAGES.includes(status)) return;
  try {
    const rows = await Order.find({ orderId }).sort(LINE_ORDER).lean();
    if (!rows.length) return;
    const customer = await ownerOf(rows);
    if (!followsPartialDispatch(rows, customer)) return;
    await completeIfFullyShipped({ orderId, req });
  } catch (error) {
    // Never let the completion check fail the batch-status update it rode in
    // on; the batch itself already moved and that write must stand.
    console.error(`[TataPartialPicklist] completion check failed for ${orderId}:`, error.message);
  }
};

export default {
  partialPicklistView,
  generatePartialPicklist,
  updatePartialPicklist,
  cancelPartialPicklist,
  completeIfFullyShipped,
  afterBatchStatusChange,
  batchesOf,
};
