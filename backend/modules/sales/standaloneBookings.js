/**
 * STANDALONE INDENT BOOKINGS — the bookings that have no `Order` rows at all.
 *
 * ---------------------------------------------------------------------------
 * WHY THEY WERE INVISIBLE
 * ---------------------------------------------------------------------------
 *
 * `runConfirmBooking` creates an `Order` row only for a line stock could
 * actually cover:
 *
 *     if (confirmedQty > 0) { ordersToCreate.push({ ... }); }
 *
 * A request that stock could not cover AT ALL therefore writes NO order rows.
 * Every line of it exists solely as a `Reservation` carrying the booking's
 * `PI-…` indent id, and the booking id itself — `BO-…`, allocated from the same
 * sequence — names a document that was never created.
 *
 * The Sales Desk builds its list from `Order.find(...)` grouped by `orderId`.
 * With no rows there was nothing to group, so the booking did not appear as
 * empty or as pending: it was absent. A customer could place a request that the
 * desk had no way of seeing.
 *
 * The three cases the desk has to tell apart:
 *
 *   FULLY BOOKED  every line confirmed.   Order rows, no open indent.
 *   PARTIAL       some confirmed.         Order rows AND an open indent.
 *   STANDALONE    nothing confirmed.      An open indent, and no order rows.
 *
 * Only the third is new here. The first two already shape from their rows, and
 * nothing in this module touches them — which is also what keeps a partial
 * booking from being listed twice: a booking id that EXISTS in `orders` is
 * excluded below, so the two sources partition the desk rather than overlap.
 *
 * ---------------------------------------------------------------------------
 * THE BOOKING ID IS ASKED FOR, NEVER GUESSED
 * ---------------------------------------------------------------------------
 *
 * An indent id and its booking id differ only in the prefix, so it is tempting
 * to derive one from the other and stop there. That is right for an indent
 * raised ALONGSIDE a booking and wrong for a standalone one, and the Indent
 * History screen already carries the scar: deriving it there displayed a
 * Booking ID for an order that was never created, and searching Booking History
 * for it found nothing (see `getPendingReservations`). The orders collection is
 * asked which ids are real — one query for the whole page.
 *
 * ---------------------------------------------------------------------------
 * SYNTHETIC ROWS, NOT A SECOND SHAPE
 * ---------------------------------------------------------------------------
 *
 * The desk object is produced by the SAME `shapeBooking` every other booking
 * goes through, fed rows built from the reservations. Writing a second shaping
 * function would mean two definitions of what a booking looks like, and the
 * next field added to one of them would be missing from the other.
 *
 * The rows are in-memory only. NOTHING HERE WRITES. A reporting gap is fixed by
 * reporting; inventing an `Order` row to make a list query simpler would put
 * confirmed units on a booking that has none, and every total in the product
 * reads `confirmedQty`.
 */

import Order from '../../models/Order.js';
import Reservation from '../../models/Reservation.js';
import User from '../../models/User.js';
import { shapeBooking } from './booking.shape.js';
import { currentMsilCodes, resolveMsil } from '../../utils/msilResolver.js';
import { PO_STATUS } from '../../utils/poStatus.js';
import { poDueAt, PO_DEADLINE_DAYS } from '../../utils/bookingLock.js';

/** The status a standalone booking reports. Not a stored `Order.status`. */
export const STANDALONE_STATUS = 'Pending Indent';

/**
 * Indent statuses that are still outstanding.
 *
 * The same pair `openIndentsByOrder` uses, and for the same reason: a Confirmed
 * indent has become stock on a booking and a Cancelled or Expired one has gone
 * away. Either would be a booking the customer is no longer waiting for.
 */
const OPEN_INDENT = ['Pending', 'Partially Confirmed'];

/**
 * Indent statuses that have CLOSED — nothing is owed on the line any more.
 *
 * A standalone booking is made of nothing but its indent, so closing the
 * indent used to take the booking off the desk altogether: there are no order
 * rows to fall back on. The desk has to keep showing it, badged, for the same
 * reason it keeps showing a cancelled order-backed booking — a record that
 * disappears is one nobody can answer a question about.
 *
 * 'Expired' sits beside 'Cancelled' because which of the two a closed indent
 * carries depends only on whether a person or the 7-day job shut it.
 */
const CLOSED_INDENT = ['Cancelled', 'Expired'];

/** Has nothing on this indent survived? */
const allClosed = (reservations) =>
  reservations.length > 0 && reservations.every((r) => CLOSED_INDENT.includes(r.status));

/** `PI-2026-000042` → `BO-2026-000042`. The inverse of `indentIdFor`. */
export const bookingIdFor = (indentNumber) => String(indentNumber).replace(/^PI-/, 'BO-');

/** A PO number that was actually raised. `'-'` and blanks are not. */
const realPo = (value) => {
  const s = String(value ?? '').trim();
  return s === '' || s === '-' ? null : s;
};

/**
 * Open indent reservations that belong to NO existing booking, grouped by the
 * booking id they would have had.
 *
 * CLOSED indents are included too, but only where NOTHING on the booking is
 * still open. A booking with one line cancelled and the rest live is the same
 * live booking it always was, and is returned with exactly the lines it was
 * returned with before — so nothing the desk already listed changes shape. A
 * booking whose every line has closed is the new case, and it comes back whole
 * so the desk can show it with a Cancelled badge instead of losing it.
 *
 * @param {Object}   [opts]
 * @param {Object}   [opts.match]  extra Mongo conditions (the desk's search)
 * @param {string[]} [opts.orderIds]  restrict to these booking ids
 * @returns {Promise<Map<string, Object[]>>}
 */
export const standaloneReservationsByBooking = async ({ match = null, orderIds = null } = {}) => {
  const query = {
    indentNumber: { $nin: [null, ''] },
    status: { $in: [...OPEN_INDENT, ...CLOSED_INDENT] },
  };
  if (orderIds) {
    const ids = [...new Set(orderIds.filter(Boolean).map((id) => String(id).replace(/^[A-Z]+-/, 'PI-')))];
    if (!ids.length) return new Map();
    query.indentNumber = { $in: ids };
  }
  if (match) Object.assign(query, match);

  const reservations = await Reservation.find(query)
    // Oldest line first, so a booking's lines keep the order the customer
    // built them in - the same sort Indent History and the mail tables use.
    .sort({ reservationDate: 1, createdAt: 1, _id: 1 })
    .lean();
  if (!reservations.length) return new Map();

  const byBooking = new Map();
  for (const r of reservations) {
    const id = bookingIdFor(r.indentNumber);
    if (!byBooking.has(id)) byBooking.set(id, []);
    byBooking.get(id).push(r);
  }

  /*
   * A booking with any line still open is a LIVE booking, and it reports the
   * open lines only — which is byte for byte what this returned before closed
   * lines were read at all. Only a booking with nothing left open keeps its
   * closed lines, because they are all it has.
   */
  for (const [id, rows] of byBooking) {
    if (allClosed(rows)) continue;
    byBooking.set(id, rows.filter((r) => OPEN_INDENT.includes(r.status)));
  }

  // WHICH OF THOSE BOOKING IDS ACTUALLY EXIST. One query, and `distinct`
  // rather than `find` because the only thing wanted is the id itself.
  const existing = new Set(
    (await Order.distinct('orderId', { orderId: { $in: [...byBooking.keys()] } })).map(String),
  );
  for (const id of [...byBooking.keys()]) {
    if (existing.has(id)) byBooking.delete(id);
  }
  return byBooking;
};

/**
 * The `Order`-shaped rows a standalone booking would have had, if stock had
 * covered any of it. In memory only — see the header.
 *
 * `confirmedQty` is 0 and `pendingQty` is the whole quantity, because that is
 * precisely what happened: nothing was taken from stock and all of it is on
 * indent. `bookedQty` is what the customer asked for, which is the same number
 * — it is the Requested Quantity column.
 */
const rowsFor = (orderId, reservations, { customer, creator, msilCodes = null }) => {
  const first = reservations[0];
  const date = first.confirmedAt || first.reservationDate || first.createdAt || null;
  const poNumber = realPo(first.poNumber);
  /*
   * A standalone booking's status IS its indent's status: there is no order
   * row carrying one. While the indent is open that is 'Pending Indent', the
   * label the desk has always shown. Once every line has closed it is the
   * indent's own word — 'Cancelled' or 'Expired' — which is what shapeBooking
   * reads for `status` and `statusLabel`, and what the desk badges.
   */
  const closed = allClosed(reservations);

  return reservations.map((r, lineSeq) => ({
    _id: r._id,
    lineSeq,
    orderId,
    brand: r.brand || null,
    user: r.customerId,
    // The SI Team column. A booking the customer placed themselves has
    // `reservedBy === customerId`, and reports nobody.
    createdBy: creator?._id ?? null,
    createdByName: creator?.user ?? null,
    createdByEmail: creator?.email ?? null,
    createdByRole: creator?.role ?? null,
    status: closed ? r.status : STANDALONE_STATUS,
    // Only on a closed one; the desk shows them in the badge's tooltip.
    cancelledAt: closed ? (r.cancelledAt || null) : null,
    cancellationReason: closed ? (r.cancellationReason || null) : null,
    orderTimestamp: date,
    company: customer?.company || null,
    role: customer?.role || 'user',
    date,
    createdAt: r.createdAt || date,
    skuCode: r.skuCode,
    // The Inventory Master's current code, not the snapshot on the reservation.
    msilCode: resolveMsil(msilCodes, r),
    category: null,
    // Nothing was fulfilled: the whole quantity is the open indent.
    requestedQty: 0,
    bookedQty: r.quantity || 0,
    confirmedQty: 0,
    pendingQty: r.quantity || 0,
    // `realPo` so the placeholder '-' does not read as a raised PO and lock
    // the booking - see lockState / isPlaceholderPo.
    poNumber: poNumber ?? '-',
    remarks: null,
    emailId: customer?.email || null,
    phoneNumber: customer?.phone || null,
    location: customer?.location || null,
    shippingAddress: customer?.shippingAddress || null,
    billingAddress: customer?.billingAddress || null,
    shopNumber: customer?.shopNumber || null,
    gstCode: customer?.gstNumber || null,
    vendorCode: null,
    boxNo: null,
    // Nothing is in hand, so nothing has a dispatch date. The indent's own
    // promised date lives on the reservation and the indent section shows it.
    scheduledDate: null,
    scheduleNote: null,
    msilSupplyDate: r.supplyByDate || null,
    allocations: [],
    unitPrice: null,
  }));
};

/**
 * Shape standalone bookings for the desk.
 *
 * Returns the same objects `shapeBooking` produces for an order-backed
 * booking, so every column, filter, tab and count treats them identically —
 * which is the point. `standaloneIndent: true` is added so a screen can label
 * the row without having to infer it from zero quantities ("never booked at
 * all" is not the same fact as "booked none of it").
 *
 * @param {Map<string, Object[]>} byBooking  from standaloneReservationsByBooking
 * @param {Object}  [opts]
 * @param {boolean} [opts.includePricing]
 * @param {Map}     [opts.indentLinesByOrder]  rated indent lines, for the drawer
 */
export const shapeStandaloneBookings = async (byBooking, { includePricing = false, indentLinesByOrder = null } = {}) => {
  if (!byBooking.size) return [];

  // One lookup for every customer and every staff member on the page.
  const userIds = new Set();
  for (const rows of byBooking.values()) {
    for (const r of rows) {
      if (r.customerId) userIds.add(String(r.customerId));
      if (r.reservedBy) userIds.add(String(r.reservedBy));
    }
  }
  const users = await User.find(
    { _id: { $in: [...userIds] } },
    'user company email role customerName phone location shopNumber gstNumber shippingAddress billingAddress',
  ).lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));

  /*
   * Current MSIL codes for every reservation on the page, in one query.
   *
   * These rows are built from reservations, whose `msilCode` is a snapshot
   * taken at confirmation. Resolved by `productId` — the stable identity — so
   * the desk reads the code the Inventory Master holds now. One query for the
   * whole page, like the user lookup above. See utils/msilResolver.js.
   */
  const msilCodes = await currentMsilCodes([...byBooking.values()].flat());

  const out = [];
  for (const [orderId, reservations] of byBooking) {
    const first = reservations[0];
    const customer = byId.get(String(first.customerId)) || null;
    const reserver = first.reservedBy ? byId.get(String(first.reservedBy)) : null;
    // Only when somebody OTHER than the customer placed it.
    const creator = reserver && String(reserver._id) !== String(first.customerId) ? reserver : null;

    const rows = rowsFor(orderId, reservations, { customer, creator, msilCodes });
    /*
     * THE OPEN INDENT, AND ONLY THE OPEN INDENT.
     *
     * `pendingIndentQty` means "the part of this booking nobody has stock
     * for YET" (utils/bookingBifurcation.js) — an OUTSTANDING figure: the
     * one the desk triages by and the one the inventory side reads as
     * procurement demand. A cancelled line is not waiting for anything, so
     * it must not appear in it. That is the same rule `bifurcateRows`
     * already applies to a cancelled ORDER row, which it keeps out of
     * `allocatedQty` and puts in `cancelledQty` instead.
     *
     * This only bites on a FULLY CLOSED booking. Every other group arrives
     * already filtered to its open lines by `standaloneReservationsByBooking`,
     * so the map is byte for byte unchanged for every booking the desk is
     * actually working.
     *
     * NOTHING HISTORICAL IS LOST. The closed lines are still returned and
     * still carry their quantity, and `bookedQtyEver` — summed from each
     * row's `bookedQty` — still reports what the customer originally asked
     * for, which is what the Requested Quantity column shows.
     */
    const indentBySku = new Map();
    for (const r of reservations) {
      if (!OPEN_INDENT.includes(r.status)) continue;
      indentBySku.set(r.skuCode, (indentBySku.get(r.skuCode) || 0) + (r.quantity || 0));
    }

    const shaped = shapeBooking(rows, new Map(), {
      includePricing,
      indentBySku,
      value: null,
      indent: indentLinesByOrder?.get(orderId) ?? null,
    });

    /*
     * ── WHERE THIS BOOKING STANDS AGAINST THE SEVEN-DAY DEADLINE ───────────
     *
     * It used to stand nowhere: this file declared the deadline inapplicable
     * to a standalone booking, on the correct observation that the settlement
     * job reads `orders` and so had never seen one. That was true of the job,
     * and it was NOT true of the screen. `shapeBooking` still computed a
     * `poDueAt` from the synthetic rows, and only the `expiry` object was
     * overridden — so the desk's PO Deadline column counted a standalone
     * booking down and then sat on "Overdue" for ever, beside a PO Status of
     * "PO Pending", on a booking nothing would ever close. The row could not
     * leave the Pending PO queue.
     *
     * The job expires them now (poExpiryJob.expireStandaloneBookings), so the
     * deadline is real and is reported as such — from the same arithmetic
     * every other booking uses, `poDueAt`, rather than a second rule.
     *
     * WHAT EXPIRY MEANS HERE IS STILL DIFFERENT, and the wording keeps that
     * straight: no stock was ever reserved against a standalone booking, so
     * nothing is forfeit and nothing is released. The deadline closes the
     * REQUEST, not a holding.
     */
    const closedAs = allClosed(reservations) ? rows[0].status : null;
    const dueAt = closedAs ? null : poDueAt(rows[0].date);
    // Elapsed time, as `expiryState` measures it: past the deadline, nothing
    // closed yet, so the next settlement run will close it.
    const overdue = Boolean(dueAt) && Date.now() > dueAt.getTime();
    const overdueDays = overdue
      ? Math.floor((Date.now() - dueAt.getTime()) / (24 * 60 * 60 * 1000))
      : 0;

    out.push({
      ...shaped,
      /**
       * The booking has no order rows at all.
       *
       * Sent rather than derived, for the same reason the drawer's
       * `standaloneCount` is: a screen that works it out from the quantities it
       * happens to be rendering gets it wrong the moment somebody edits the
       * draft, and "nothing was ever booked" and "zero is booked right now" are
       * different facts that read the same in a zero.
       */
      standaloneIndent: true,
      /**
       * The deadline, in the shape every screen already reads.
       *
       *   expired       no PO will ever be raised against this booking: the
       *                 window has closed, whether or not the job has run yet.
       *   overdue       past the deadline and still open — the job closes it
       *                 on its next pass. NOTHING is held, so unlike an
       *                 order-backed booking there is nothing to forfeit; what
       *                 is overdue is the request, not a stock reservation.
       *   autoCancelled the job has been. The indent lines say 'Expired'.
       *
       * `reason` is worded for a booking that reserved nothing, so a reader is
       * never told stock came back when none was ever taken.
       */
      expiry: {
        expired: closedAs === 'Expired' || overdue,
        overdue,
        autoCancelled: closedAs === 'Expired',
        overdueDays,
        dueAt,
        reason: (closedAs === 'Expired' || overdue)
          ? `No PO raised within ${PO_DEADLINE_DAYS} days`
          : null,
      },
      /*
       * The PO Deadline column reads THIS, not `expiry.dueAt` — and this is
       * the field that was left behind when only `expiry` was overridden, so
       * it is overridden here too. Null once the booking has closed: a
       * countdown on a finished booking is a deadline that cannot be met.
       */
      poDueAt: dueAt,
      /*
       * Still false, and for a reason the deadline never changed: a booking
       * with no booked items has nothing to raise a PO against. `raisePo`
       * refuses it by name (denyIfStandalone) and the desk hides the action.
       */
      canRaisePo: false,
      /*
       * `lockState` reports 'PO Pending' for an unlocked booking; the desk's
       * Status column wants the business status, which for these is the
       * indent's. While the indent is open that is 'Pending Indent'.
       *
       * Once every line has CLOSED it is the indent's own word instead —
       * 'Cancelled' or 'Expired' — because the booking is not pending
       * anything any more and a row that still said "Pending Indent" would be
       * inviting the desk to chase stock for a request that was called off.
       * `rowsFor` has already put that word on the rows, so it is read back
       * off them rather than re-derived.
       */
      status: allClosed(reservations) ? rows[0].status : STANDALONE_STATUS,
      statusLabel: allClosed(reservations) ? rows[0].status : STANDALONE_STATUS,
      /*
       * A standalone booking's PO status comes from its indent, because that
       * is all it has — `poStatusOf` reads order rows, and the synthetic ones
       * here carry the indent's word rather than a real stored status.
       *
       * 'Expired' on a reservation means the seven-day window closed it, which
       * is the same event "PO Expired" names on an order-backed booking; a
       * reservation somebody cancelled is 'Cancelled'. Anything still open is
       * pending a PO, which is true: no PO has been raised against it.
       */
      poStatus: (() => {
        if (closedAs) return closedAs === 'Expired' ? PO_STATUS.EXPIRED : PO_STATUS.CANCELLED;
        // Past the deadline but the job has not reached it yet. The SAME
        // answer poStatusOf gives an order-backed booking in that state, so
        // the two kinds of booking cannot read differently on one desk — and
        // it is the truth: no PO may be raised against this one either.
        return overdue ? PO_STATUS.EXPIRED : PO_STATUS.PENDING;
      })(),
      cancelledAt: rows[0].cancelledAt || null,
      cancellationReason: rows[0].cancellationReason || null,
      indentNumber: first.indentNumber,
      awaitingDecision: reservations.filter((r) => r?.supplyCheck?.status === 'Awaiting decision').length,
    });
  }
  return out;
};

/**
 * One standalone booking by id, or null when that id has order rows (in which
 * case the ordinary path owns it) or no indent at all.
 *
 * A fully cancelled standalone booking resolves here too, so the row the desk
 * now lists can actually be opened — a listed row whose drawer 404s is worse
 * than not listing it.
 */
export const loadStandaloneBooking = async (orderId, opts = {}) => {
  const byBooking = await standaloneReservationsByBooking({ orderIds: [orderId] });
  if (!byBooking.has(orderId)) return null;
  const [shaped] = await shapeStandaloneBookings(byBooking, opts);
  return shaped ?? null;
};

export default {
  STANDALONE_STATUS,
  bookingIdFor,
  standaloneReservationsByBooking,
  shapeStandaloneBookings,
  loadStandaloneBooking,
};
