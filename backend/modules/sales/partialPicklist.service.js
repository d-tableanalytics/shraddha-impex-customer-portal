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
 * only for a split batch, see updateAllocationBatchStatus. This file adds what
 * runs afterwards (`afterBatchStatusChange`): the completion check, and — when
 * the batch has just been moved to Dispatched — ONE email to the customer about
 * that partial dispatch (`notifyPartialDispatch`). Creating, editing,
 * cancelling or readying a picklist emails nobody.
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
  bookingFullyDispatched, followsPartialDispatch, followsPiecewiseDispatch, lineBreakdown, batchNumbers, isOverdue, DONE_STAGES,
  picklistReference,
} from '../../utils/tataDispatch.js';
import { openBookingIndentQty } from '../../utils/stockSettlement.js';
import { isPlaceholderPo } from '../../utils/bookingLock.js';
import { bookingStatusOf, stageIndex } from '../../utils/bookingLifecycle.js';
import { applyBookingStatus } from '../orders/bookingStatus.service.js';
import { parseIstDay, istDayStart, istYmd } from '../../utils/businessDay.js';
import { sendPartialDispatchMail } from '../../utils/partialDispatchMail.js';
import { notifyAdmins } from '../../utils/notify.js';
import { currentProductFacts, boxKey } from './booking.shape.js';
import { allocationOwnQty } from '../../utils/dispatchBatches.js';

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
 * `mailCoveredBy`: set when the move to 'Dispatched' was made by the LAST
 * partial dispatch going out, whose own email (notifyPartialDispatch) already
 * tells the customer the booking is fully dispatched — so the booking's status
 * email is not sent on top of it. Everything else about the move is unchanged.
 *
 * @returns {Promise<string|null>} the stage it moved the booking to, if any.
 */
export const completeIfFullyShipped = async ({ orderId, req = null, mailCoveredBy = null }) => {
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
    ...(target === 'Dispatched' && mailCoveredBy ? { customerMailCoveredBy: mailCoveredBy } : {}),
  });
  return result.ok && result.changed ? target : null;
};

/** The customer fields the partial-dispatch email needs. Never the password. */
const MAIL_CUSTOMER_FIELDS = 'email user company customerName customerCategory preferences bookingCcEmails';

/**
 * Email the customer about ONE partial dispatch that has just been moved to
 * Dispatched — once, and only once.
 *
 * Called from afterBatchStatusChange, which reaches it only when the request
 * actually moved a split batch to 'Dispatched'; a repeat of that move is
 * answered `changed:false` by the status route before it gets here. What a
 * repeat cannot catch is two requests racing on a batch spread over several
 * lines: `updateMany` is atomic per document, so each could move some of the
 * lines and both report a change. The CLAIM settles that in the database: the
 * mail belongs to whichever request stamps `dispatchMailAt` on the batch's
 * first live entry — one conditional write on one document, which MongoDB
 * lets exactly one request win.
 *
 * Built from the booking as it stands NOW (after the completion check), so
 * every quantity is the latest: the table lists only this dispatch's SKUs, the
 * fulfilment line the whole booking (lineBreakdown, as on the Sales Desk).
 *
 * Runs after the dispatch is saved and never throws. A mail that does not go
 * is recorded on the batch (`dispatchMailState`) and raised to the admin bell;
 * the dispatch itself stands either way.
 *
 * @param {object} args
 * @param {string} args.orderId
 * @param {Date}   args.at            The batch (its creation time).
 * @param {Date}  [args.dispatchedAt] When it was marked Dispatched.
 * @returns {Promise<object|null>} the mail outcome, `{ state: 'duplicate' }`
 *          when another request owns it, or null when there is nothing to send.
 */
export const notifyPartialDispatch = async ({ orderId, at, dispatchedAt = null }) => {
  try {
    const batchAt = new Date(at);
    const rows = await Order.find({ orderId }).sort(LINE_ORDER).lean();
    const live = rows.filter((r) => r.status !== 'Cancelled');
    const onBatch = (r) => (r.allocations || [])
      .filter((a) => a.source === 'split' && a.status !== 'Cancelled' && sameAt(a, batchAt));
    const batchRows = live.filter((r) => onBatch(r).length > 0);
    if (!batchRows.length) return null;

    const claimedAt = new Date();
    const claim = await Order.updateOne(
      {
        _id: batchRows[0]._id,
        allocations: { $elemMatch: { at: batchAt, source: 'split', status: { $ne: 'Cancelled' }, dispatchMailAt: null } },
      },
      { $set: { 'allocations.$[b].dispatchMailAt': claimedAt, 'allocations.$[b].dispatchMailState': 'pending' } },
      { arrayFilters: [{ 'b.at': batchAt, 'b.source': 'split' }] },
    );
    if (claim.modifiedCount !== 1) return { state: 'duplicate' };

    const number = batchNumbers(rows, 'split').get(batchAt.getTime()) ?? null;
    const reference = picklistReference(orderId, number);
    const [customer, waiting, facts] = await Promise.all([
      rows[0]?.user ? User.findById(rows[0].user).select(MAIL_CUSTOMER_FIELDS).lean() : null,
      waitingBySku(orderId),
      currentProductFacts(batchRows),
    ]);
    const figures = (r) => lineBreakdown(r, { waitingOnIndent: waiting.get(r.skuCode) || 0 });
    const remainingOf = (b) => b.remainingReservedQty + b.pendingIndentQty;

    const items = batchRows.map((r) => {
      const b = figures(r);
      return {
        productName: facts.productNames.get(boxKey(r.skuCode, r.brand)) || null,
        skuCode: r.skuCode,
        bookedQty: b.bookedQty,
        // Own units only: any drawn onto a dispatch picklist went out with it.
        dispatchQty: onBatch(r).reduce((t, a) => t + allocationOwnQty(r, a), 0),
        dispatchedQty: b.dispatchedQty,
        remainingQty: remainingOf(b),
      };
    });

    // The whole booking, as the drawer's Original Booking table totals it:
    // every live line, plus SKUs booked entirely on the indent.
    const all = live.map(figures);
    const liveSkus = new Set(live.map((r) => r.skuCode));
    const indentOnly = [...waiting.entries()]
      .filter(([sku]) => !liveSkus.has(sku))
      .reduce((t, [, q]) => t + q, 0);
    const awaitingIndent = [...waiting.values()].reduce((t, q) => t + q, 0);
    const fulfilment = {
      bookedQty: all.reduce((t, b) => t + b.bookedQty, 0) + indentOnly,
      dispatchedQty: all.reduce((t, b) => t + b.dispatchedQty, 0),
      remainingQty: all.reduce((t, b) => t + remainingOf(b), 0) + indentOnly,
      complete: bookingFullyDispatched(live, 'Dispatched', { awaitingIndent }),
    };

    const result = await sendPartialDispatchMail({
      customer,
      rows,
      orderId,
      poNumber: poNumberOf(rows),
      number,
      reference,
      dispatchedAt: dispatchedAt || onBatch(batchRows[0])[0]?.statusAt || claimedAt,
      items,
      fulfilment,
    });

    await Order.updateMany(
      { orderId, 'allocations.at': batchAt },
      { $set: { 'allocations.$[b].dispatchMailAt': claimedAt, 'allocations.$[b].dispatchMailState': result.state } },
      { arrayFilters: [{ 'b.at': batchAt, 'b.source': 'split', 'b.status': { $ne: 'Cancelled' } }] },
    ).catch((e) => console.error(`[TataPartialPicklist] could not record the ${reference} mail outcome:`, e.message));

    if (result.state !== 'sent') {
      const why = String(result.error || result.reason || 'reason unknown').replace(/\.\s*$/, '');
      console.error(`[TataPartialPicklist] ${reference} dispatched but the customer was NOT emailed: ${why}.`);
      notifyAdmins({
        title: 'Partial dispatch email not delivered',
        message: `${reference} on ${orderId} was marked Dispatched but the customer was not emailed — ${why}. `
          + 'The dispatch itself is saved.',
        type: 'order',
      });
    }
    return result;
  } catch (error) {
    console.error(`[TataPartialPicklist] partial dispatch email failed for ${orderId}:`, error.message);
    return { state: 'failed', error: error.message };
  }
};

/**
 * Run after ANY allocation batch (inward or split) is moved to a new status —
 * called from updateAllocationBatchStatus, only when that request actually
 * moved it. A no-op for every booking that is not delivered in partial
 * picklists, and for every status that is not a dispatch milestone, so it
 * costs nothing on the hot path it shares with the inward-allocation screen.
 *
 * A SPLIT batch moved to 'Dispatched' is announced to the customer
 * (notifyPartialDispatch), after the completion check so the mail reads the
 * booking's final state. If that dispatch completes the booking, its mail
 * already says so, and the booking's own "Dispatched" email is not sent as
 * well. Delivered, inward batches and every other stage email nobody here.
 *
 * @param {object} args
 * @param {string} args.orderId
 * @param {string} args.status      The stage the batch was moved to.
 * @param {object} [args.req]
 * @param {Date}   [args.at]         The batch (its creation time).
 * @param {string} [args.kind]       'split' | 'inward'.
 * @param {Date}   [args.changedAt]  When it was moved.
 */
export const afterBatchStatusChange = async ({ orderId, status, req, at = null, kind = null, changedAt = null }) => {
  if (!DONE_STAGES.includes(status)) return;
  const announce = status === 'Dispatched' && kind === 'split' && at != null;
  try {
    const rows = await Order.find({ orderId }).sort(LINE_ORDER).lean();
    if (rows.length) {
      const customer = await ownerOf(rows);
      if (followsPiecewiseDispatch(rows, customer)) {
        const number = announce ? batchNumbers(rows, 'split').get(new Date(at).getTime()) ?? null : null;
        await completeIfFullyShipped({
          orderId,
          req,
          mailCoveredBy: announce
            ? `the Partial Dispatch ${number} email (${picklistReference(orderId, number)})`
            : null,
        });
      }
    }
  } catch (error) {
    // Never let the completion check fail the batch-status update it rode in
    // on; the batch itself already moved and that write must stand.
    console.error(`[TataPartialPicklist] completion check failed for ${orderId}:`, error.message);
  }
  if (announce) await notifyPartialDispatch({ orderId, at, dispatchedAt: changedAt });
};

export default {
  partialPicklistView,
  generatePartialPicklist,
  updatePartialPicklist,
  cancelPartialPicklist,
  completeIfFullyShipped,
  afterBatchStatusChange,
  notifyPartialDispatch,
  batchesOf,
};
