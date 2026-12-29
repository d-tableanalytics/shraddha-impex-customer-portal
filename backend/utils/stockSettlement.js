import Order, { LINE_ORDER } from '../models/Order.js';
import Reservation from '../models/Reservation.js';
import { findProductBySku, releaseStock, consumeStock, adjustConsumedQty } from './stockLedger.js';
import { isPlaceholderPo } from './bookingLock.js';
import { liveDispatches } from './dispatchBatches.js';

/**
 * Settling the stock a booking holds, safely under concurrency.
 *
 * A confirmed booking's units sit in `reserved` until exactly one of three
 * things happens to each line:
 *   cancel (customer or staff)  → released back to availability
 *   7 days with no PO           → released back to availability
 *   PO raised                   → consumed (leave inventory for good)
 *
 * All three used to read the lines, then move stock, then save — so two of them
 * running together (a customer cancelling as the nightly job expires the
 * booking, a desk raising the PO as it expires) could both act on the same
 * line: stock released twice, or released and consumed.
 *
 * settleBooking() is meant to run inside runInTransaction() (utils/transaction.js).
 * It RE-READS the lines through the session, moves stock only for lines still
 * reserved, and flips each line with a write conditional on it still being
 * reserved. A competing settlement either commits first — and this one, on its
 * retry, finds nothing left to move — or conflicts and is retried. The stock
 * counters move in the same transaction as the line, so neither can commit
 * without the other.
 */

/** A line whose stock is still held. Missing (legacy rows) reads as reserved. */
export const RESERVED = { stockState: { $in: ['reserved', null] } };

/**
 * A released line's INWARD ALLOCATIONS, marked as released too.
 *
 * An allocation is indent stock that arrived later and was booked onto this
 * line; releasing the line releases its units as well (confirmedQty includes
 * them). Each allocation says so, with when, so the allocation records match
 * the stock rather than showing a stage the units will never reach.
 */
const SHIPPED = ['Dispatched', 'Delivered'];
const isShipped = (a) => a.status !== 'Cancelled' && SHIPPED.includes(a.status);

/*
 * `keepShipped` — a booking delivered in partial picklists (utils/
 * tataDispatch.js#followsPartialDispatch). Units already Dispatched or
 * Delivered under a batch have left the building; cancelling the rest of the
 * booking does not bring them back, so their batches keep the stage they
 * reached instead of being rewritten as released. Off by default, so every
 * other booking is unchanged.
 */
export const releasedAllocations = (row, at, { keepShipped = false } = {}) => (
  row.allocations?.length
    // One already cancelled on its own keeps the date and reason it has.
    ? {
      allocations: row.allocations.map((a) => (
        a.status === 'Cancelled' || (keepShipped && isShipped(a)) ? a : { ...a, status: 'Cancelled', statusAt: at }
      )),
    }
    : {}
);

/**
 * The indents a set of released lines' stock came from, for the audit trail:
 * [{ skuCode, indentNumber, quantity }] — one entry per inward allocation.
 * With `keepShipped`, batches that had already gone out are not listed: they
 * were not released.
 */
export const indentsReleased = (rows, { keepShipped = false } = {}) => rows.flatMap((row) => (row.allocations || [])
  // An allocation cancelled earlier already went back to its indent.
  .filter((a) => a.status !== 'Cancelled' && !(keepShipped && isShipped(a)))
  .map((a) => ({
    skuCode: row.skuCode,
    indentNumber: a.indentNumber || a.reservationId || null,
    allocation: a.seq,
    // With keepShipped, units of this allocation that already went out on a
    // dispatch picklist were not released.
    quantity: keepShipped
      ? Math.max(0, (a.quantity || 0) - liveDispatches(row)
        .filter((d) => d.arrivalKind === (a.source === 'split' ? 'split' : 'inward')
          && Number(d.arrivalSeq) === Number(a.seq) && isShipped(d))
        .reduce((n, d) => n + (d.quantity || 0), 0))
      : a.quantity,
    ...(a.source === 'split' ? { source: 'split' } : {}),
  }))
  .filter((e) => e.quantity > 0));

/**
 * A cancelled booking's DISPATCH PICKLISTS (utils/dispatchBatches.js): every
 * one not yet dispatched is cancelled with it; with `keepShipped` the ones
 * already Dispatched or Delivered keep the stage they reached, because those
 * goods are with the customer. One already cancelled on its own keeps its own
 * date and reason.
 */
export const releasedDispatches = (row, at, { keepShipped = false } = {}) => (
  row.dispatches?.length
    ? {
      dispatches: row.dispatches.map((d) => (
        d.status === 'Cancelled' || (keepShipped && isShipped(d)) ? d : { ...d, status: 'Cancelled', statusAt: at }
      )),
    }
    : {}
);

const OPEN_INDENT = ['Pending', 'Partially Confirmed'];
const indentNumberOf = (orderId) => orderId.replace(/^[A-Z]+-/, 'PI-');

/**
 * Units the booking's own indent (PI-x for BO-x) is still waiting for, across
 * every SKU — including SKUs the booking has no line for yet.
 */
export const openBookingIndentQty = async (orderId, session = null) => {
  const lines = await Reservation.find(
    { indentNumber: indentNumberOf(orderId), status: { $in: OPEN_INDENT } },
    'quantity',
    session ? { session } : {},
  ).lean();
  return lines.reduce((n, l) => n + (Number(l.quantity) || 0), 0);
};

/**
 * Cancel the booking's open indent (PI-x for BO-x). An indent holds no stock,
 * so this releases nothing; it stops the remainder of a cancelled booking from
 * being assigned stock — or bought for — later.
 *
 * ── WHY THE CLOSING STATUS IS A PARAMETER ───────────────────────────────────
 *
 * Two different things close an indent and a desk has to tell them apart:
 * somebody called the booking off ('Cancelled'), or the seven-day PO deadline
 * ran out ('Expired'). They are already two different words everywhere the
 * indent is READ — Indent History labels 'Expired' as "PO Expired", and
 * standaloneBookings maps it to the PO Expired badge — but this, the only
 * place that WRITES a closure, stamped 'Cancelled' on both. So an indent the
 * deadline killed reported itself as somebody's decision.
 *
 * The default is 'Cancelled', so every existing caller is unchanged; the
 * settlement job passes 'Expired'.
 *
 * IDEMPOTENT. The filter is the open statuses only, so a second run matches
 * nothing and the already-closed lines keep the time and reason they were
 * closed with. The returned array is what THIS call closed — empty on a
 * repeat, which is how callers know not to notify twice.
 *
 * @param {object} args
 * @param {string} args.orderId
 * @param {string} args.reason
 * @param {object} [args.session]
 * @param {Date}   [args.at]
 * @param {'Cancelled'|'Expired'} [args.status]  How the indent ended.
 * @returns {Promise<object[]>} the indent lines this call closed.
 */
export const closeBookingIndent = async ({
  orderId, reason, session = null, at = new Date(), status = 'Cancelled',
}) => {
  const opts = session ? { session } : {};
  const open = { indentNumber: indentNumberOf(orderId), status: { $in: OPEN_INDENT } };
  const lines = await Reservation.find(open, 'reservationId indentNumber skuCode quantity', opts).lean();
  if (lines.length) {
    await Reservation.updateMany(
      open,
      { $set: { status, cancelledAt: at, cancellationReason: reason } },
      opts,
    );
  }
  return lines;
};

/** No PO on the line — the placeholders '-' and '' count as none. */
export const hasPo = (row) => Boolean(row?.poGeneratedAt) || !isPlaceholderPo(row?.poNumber);

/**
 * @param {object}   args
 * @param {string}   args.orderId
 * @param {'release'|'consume'} args.action
 * @param {object}   args.session   From runInTransaction (null on a standalone server).
 * @param {(row) => boolean} [args.eligible]  Further per-line condition, checked
 *        on the freshly read line (e.g. "no PO" for an expiry).
 * @param {(row) => object}  [args.set]       Extra fields to write on each settled line.
 * @param {object}   [args.ctx]     Ledger provenance for the stock movement.
 * @param {(rows) => string|null} [args.precheck]  Booking-level condition on the
 *        freshly read lines; a non-null answer settles nothing and is returned
 *        as `blocked` (e.g. "a PO was raised in the meantime").
 * @param {boolean}  [args.includeConsumed]  Release only: also take back lines
 *        whose PO already consumed their stock — a cancellation after the PO
 *        (allowed at any stage, decided 2026-10-19). Their units go back into
 *        inventory: available and total both rise again.
 * @param {string}   [args.closeIndent]  Release only: also close the booking's
 *        open indent (PI-x for BO-x), with this as the reason — a cancelled or
 *        expired booking's remainder must not be booked later for a customer
 *        who no longer wants it. Done only if this call settled something.
 * @param {'Cancelled'|'Expired'} [args.closeIndentAs]  How that indent ended.
 *        'Cancelled' (the default, and what every pre-existing caller gets) for
 *        a decision somebody took; 'Expired' for the seven-day deadline. See
 *        closeBookingIndent.
 * @param {(row) => number} [args.qtyOf]  How many units of the freshly read
 *        line this settlement moves. The whole `confirmedQty` by default — what
 *        every pre-existing caller gets. A booking delivered in partial
 *        picklists passes what has NOT shipped yet (utils/tataDispatch.js#
 *        outstandingQty): units already dispatched left inventory at the PO
 *        and went to the customer, and handing them back would invent stock.
 * @returns {Promise<{ rows: object[], settled: object[], blocked: string|null, indentsClosed: object[] }>}
 *          every line as read, the lines this call settled (possibly none), and
 *          the indent lines it closed.
 */
export const settleBooking = async ({
  orderId, action, session, eligible = () => true, set = () => ({}), ctx = {}, precheck = () => null,
  closeIndent = null, closeIndentAs = 'Cancelled', includeConsumed = false,
  qtyOf = (row) => row.confirmedQty || 0,
}) => {
  const opts = session ? { session } : {};
  const rows = await Order.find({ orderId }, null, opts).sort(LINE_ORDER).lean();
  const now = new Date();
  const settled = [];

  const blocked = rows.length ? precheck(rows) : 'Booking not found.';
  if (blocked) return { rows, settled, blocked, indentsClosed: [] };

  for (const row of rows) {
    if (row.status === 'Cancelled') continue;
    const wasConsumed = row.stockState === 'consumed';
    const movable = ['reserved', null, undefined].includes(row.stockState)
      || (wasConsumed && includeConsumed && action === 'release');
    if (!movable) continue;
    if (!eligible(row)) continue;

    // Claim the line first. Conditional on it still being reserved, so a line
    // settled by someone else in the meantime is left alone.
    const claimed = await Order.updateOne(
      // Conditional on the state it was read in, so a line settled by someone
      // else in the meantime is left alone.
      { _id: row._id, ...(wasConsumed ? { stockState: 'consumed' } : RESERVED), status: { $ne: 'Cancelled' } },
      {
        $set: {
          stockState: action === 'release' ? 'released' : 'consumed',
          stockSettledAt: now,
          ...set(row),
        },
      },
      opts,
    );
    if (claimed.modifiedCount !== 1) continue;

    const qty = Math.max(0, Number(qtyOf(row)) || 0);
    // row.brand, not a blind sweep: a SKU code is unique per brand, and
    // settling the wrong brand leaves one holding units forever while the
    // other is debited for goods it never sold. See findProductBySku().
    const product = await findProductBySku(row.skuCode, session, row.brand);
    if (product && qty > 0) {
      const ok = action !== 'release'
        ? await consumeStock(product, qty, session, ctx)
        : wasConsumed
          // The PO had taken these units out of inventory; put them back.
          ? (await adjustConsumedQty(product, qty, 0, session, ctx)).ok
          : await releaseStock(product, qty, session, ctx);
      if (!ok) throw new Error(`Stock for ${row.skuCode} could not be ${action}d on ${orderId}.`);
    }
    settled.push(row);
  }

  // The booking's own indent: what stock could not cover when it was placed.
  // It holds no stock (indents never do), so closing it releases nothing — it
  // just stops it from being assigned stock later.
  let indentsClosed = [];
  if (closeIndent && action === 'release' && settled.length) {
    indentsClosed = await closeBookingIndent({
      orderId, reason: closeIndent, session, at: now, status: closeIndentAs,
    });
  }

  return { rows, settled, blocked: null, indentsClosed };
};

export default {
  settleBooking, RESERVED, hasPo, releasedAllocations, indentsReleased, closeBookingIndent, openBookingIndentQty,
};
