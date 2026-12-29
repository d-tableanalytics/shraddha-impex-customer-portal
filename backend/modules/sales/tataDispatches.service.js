/**
 * TATA DISPATCHES — every Tata booking's partial-dispatch position on one page,
 * so a desk can see what is due, what is overdue and what is still unscheduled
 * without opening each booking.
 *
 * Read-only and derived: nothing here is stored. The figures come from the
 * same helpers the booking itself uses (utils/tataDispatch.js), so this list
 * and the booking drawer can never disagree about a quantity.
 *
 * WHICH BOOKINGS. A Tata customer's, plus any booking already carrying a live
 * partial picklist whatever its customer's category is now — the same
 * followsPartialDispatch rule the dispatch and cancellation paths apply.
 */

import Order, { LINE_ORDER } from '../../models/Order.js';
import User from '../../models/User.js';
import Reservation from '../../models/Reservation.js';
import { bookingStatusOf } from '../../utils/bookingLifecycle.js';
import { isPlaceholderPo, isBookingLocked } from '../../utils/bookingLock.js';
import { lineBreakdown, bookingFullyDispatched, DONE_STAGES } from '../../utils/tataDispatch.js';
import { istDayStart, parseIstDay } from '../../utils/businessDay.js';
import { batchesOf } from './partialPicklist.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const OPEN_INDENT = ['Pending', 'Partially Confirmed'];
const BATCH_STAGES = ['PO Received', 'Ready for Dispatch', 'Dispatched', 'Delivered', 'Cancelled'];
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const dispatchStateOf = (rows, awaitingIndent) => {
  const live = rows.filter((r) => r.status !== 'Cancelled');
  if (!live.length) return 'Cancelled';
  if (!isBookingLocked(rows)) return 'Awaiting PO';
  if (bookingFullyDispatched(rows, 'Delivered', { awaitingIndent })) return 'Delivered';
  if (bookingFullyDispatched(rows, 'Dispatched', { awaitingIndent })) return 'Dispatched';
  return 'In progress';
};

/**
 * @param {object} [q]
 * @param {'open'|'completed'|'all'} [q.state]  Booking filter. 'open' (default):
 *        not cancelled and not yet fully dispatched.
 * @param {string}  [q.status]   Picklist filter: a stage, or 'open' (not yet
 *        dispatched and not cancelled).
 * @param {string}  [q.from]     Requested dispatch date from, 'YYYY-MM-DD'.
 * @param {string}  [q.to]       Requested dispatch date to, 'YYYY-MM-DD'.
 * @param {boolean} [q.overdue]  Only overdue picklists, and bookings with one.
 * @param {string}  [q.search]   Booking id, PO, SKU, customer or company.
 */
export const listTataDispatches = async ({
  state = 'open', status = '', from = '', to = '', overdue = false, search = '', now = new Date(),
} = {}) => {
  const tataCustomers = await User.find(
    { customerCategory: { $regex: /^\s*tata\s*$/i } },
    '_id user customerName company customerCategory',
  ).lean();
  const tataIds = tataCustomers.map((c) => c._id);

  const rows = await Order.find({
    $or: [
      ...(tataIds.length ? [{ user: { $in: tataIds } }] : []),
      { allocations: { $elemMatch: { source: 'split', status: { $ne: 'Cancelled' } } } },
    ],
  }).sort({ createdAt: -1, ...LINE_ORDER }).lean();

  const byBooking = new Map();
  for (const r of rows) {
    if (!byBooking.has(r.orderId)) byBooking.set(r.orderId, []);
    byBooking.get(r.orderId).push(r);
  }

  // Customers we have not loaded yet (a booking kept on partial dispatch after
  // its customer's category changed).
  const known = new Map(tataCustomers.map((c) => [String(c._id), c]));
  const missing = [...new Set(rows.map((r) => String(r.user)).filter((id) => id && !known.has(id)))];
  if (missing.length) {
    for (const c of await User.find({ _id: { $in: missing } }, '_id user customerName company customerCategory').lean()) {
      known.set(String(c._id), c);
    }
  }

  const piNumbers = [...byBooking.keys()].map((id) => id.replace(/^[A-Z]+-/, 'PI-'));
  const waiting = new Map();
  if (piNumbers.length) {
    const open = await Reservation.find(
      { indentNumber: { $in: piNumbers }, status: { $in: OPEN_INDENT } },
      'indentNumber skuCode quantity',
    ).lean();
    for (const l of open) {
      const key = `${l.indentNumber}::${l.skuCode}`;
      waiting.set(key, (waiting.get(key) || 0) + (Number(l.quantity) || 0));
      waiting.set(l.indentNumber, (waiting.get(l.indentNumber) || 0) + (Number(l.quantity) || 0));
    }
  }

  const today = istDayStart(now);
  const fromDay = parseIstDay(from);
  const toDay = parseIstDay(to);
  const term = String(search || '').trim();
  const rx = term ? new RegExp(escapeRegex(term), 'i') : null;
  // An unknown status is ignored rather than matching nothing.
  const stageFilter = status === 'open' || BATCH_STAGES.includes(status);
  const picklistFilter = Boolean(stageFilter || fromDay || toDay || overdue);

  const bookings = [];
  const picklists = [];
  for (const [orderId, bookingRows] of byBooking) {
    const pi = orderId.replace(/^[A-Z]+-/, 'PI-');
    const awaitingIndent = waiting.get(pi) || 0;
    const customer = known.get(String(bookingRows[0].user)) || null;
    const poNumber = bookingRows.map((r) => r.poNumber).find((p) => !isPlaceholderPo(p)) || null;
    const customerName = customer?.customerName || customer?.user || null;
    const company = customer?.company || bookingRows[0].company || null;

    if (rx && ![orderId, poNumber, customerName, company, ...bookingRows.map((r) => r.skuCode)]
      .some((v) => v && rx.test(String(v)))) continue;

    const live = bookingRows.filter((r) => r.status !== 'Cancelled');
    const totals = live.map((r) => lineBreakdown(r, { waitingOnIndent: waiting.get(`${pi}::${r.skuCode}`) || 0 }))
      .reduce((acc, b) => {
        for (const [k, v] of Object.entries(b)) acc[k] = (acc[k] || 0) + v;
        return acc;
      }, {});
    totals.pendingIndentQty = awaitingIndent;
    // A SKU booked entirely on the indent has no order row, so no line above
    // counted it as booked. Its open units are still part of the original
    // booking — as the drawer's Original Booking table and the booking's own
    // bifurcation count them — so "booked" here says the same.
    const rowSkus = new Set(live.map((r) => r.skuCode));
    const indentOnlyQty = [...waiting.entries()]
      .filter(([key]) => key.startsWith(`${pi}::`) && !rowSkus.has(key.slice(pi.length + 2)))
      .reduce((n, [, units]) => n + units, 0);
    totals.bookedQty = (totals.bookedQty || 0) + indentOnlyQty;

    const batches = batchesOf(bookingRows, now).filter((b) => b.kind === 'split');
    const openBatches = batches.filter((b) => b.status !== 'Cancelled' && !DONE_STAGES.includes(b.status));
    const nextDispatch = openBatches
      .map((b) => b.requestedDispatchDate)
      .filter(Boolean)
      .sort((a, b) => new Date(a) - new Date(b))[0] || null;

    const booking = {
      orderId,
      customerName,
      company,
      customerCategory: customer?.customerCategory || null,
      poNumber,
      locked: isBookingLocked(bookingRows),
      date: bookingRows[0].orderTimestamp || bookingRows[0].date || bookingRows[0].createdAt,
      status: bookingStatusOf(bookingRows),
      dispatchState: dispatchStateOf(bookingRows, awaitingIndent),
      lineCount: live.length,
      totals,
      openPicklists: openBatches.length,
      overduePicklists: openBatches.filter((b) => b.overdue).length,
      nextDispatchDate: nextDispatch,
    };

    // The booking filter governs both views: a completed (or cancelled)
    // booking's picklists are not "open" work either, so they stay out of the
    // picklist view under state=open just as the booking does.
    const completed = ['Dispatched', 'Delivered', 'Cancelled'].includes(booking.dispatchState);
    const stateOk = state === 'all' || (state === 'completed' ? completed : !completed);
    if (!stateOk) continue;

    // With any picklist filter set, a booking is listed only when at least
    // one of its picklists passes it — so "overdue", "Ready for Dispatch" or a
    // date range narrows the Bookings view the same way it narrows Picklists.
    let matched = 0;
    for (const b of batches) {
      const day = b.requestedDispatchDate ? istDayStart(b.requestedDispatchDate) : null;
      if (status === 'open' && (b.status === 'Cancelled' || DONE_STAGES.includes(b.status))) continue;
      if (stageFilter && status !== 'open' && b.status !== status) continue;
      if (fromDay && (!day || day < fromDay)) continue;
      if (toDay && (!day || day > toDay)) continue;
      if (overdue && !b.overdue) continue;
      matched += 1;
      picklists.push({
        orderId,
        customerName,
        company,
        poNumber,
        at: b.at,
        batch: b.number,
        reference: b.reference,
        label: b.label,
        createdByName: b.createdByName,
        status: b.status,
        requestedDispatchDate: b.requestedDispatchDate,
        overdue: b.overdue,
        quantity: b.quantity,
        remarks: b.remarks,
        skus: b.entries.filter((e) => e.status !== 'Cancelled').map((e) => ({ skuCode: e.skuCode, quantity: e.quantity })),
      });
    }
    if (!picklistFilter || matched > 0) bookings.push(booking);
  }

  const dueBy = (days) => (p) => {
    if (!p.requestedDispatchDate || p.status === 'Cancelled' || DONE_STAGES.includes(p.status)) return false;
    const t = istDayStart(p.requestedDispatchDate).getTime();
    return t >= today.getTime() && t < today.getTime() + days * DAY_MS;
  };
  const time = (d) => (d ? new Date(d).getTime() : Number.POSITIVE_INFINITY);
  bookings.sort((a, b) => (b.overduePicklists > 0) - (a.overduePicklists > 0)
    || time(a.nextDispatchDate) - time(b.nextDispatchDate)
    || new Date(b.date) - new Date(a.date));
  picklists.sort((a, b) => (b.overdue - a.overdue) || time(a.requestedDispatchDate) - time(b.requestedDispatchDate));

  return {
    bookings,
    picklists,
    meta: {
      bookings: bookings.length,
      picklists: picklists.length,
      overdue: picklists.filter((p) => p.overdue).length,
      dueToday: picklists.filter(dueBy(1)).length,
      dueThisWeek: picklists.filter(dueBy(7)).length,
      unallocatedQty: bookings.reduce((n, b) => n + (b.totals.unallocatedQty || 0), 0),
    },
  };
};

export default { listTataDispatches };
