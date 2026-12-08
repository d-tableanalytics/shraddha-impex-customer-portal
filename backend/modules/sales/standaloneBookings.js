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
 * @param {Object}   [opts]
 * @param {Object}   [opts.match]  extra Mongo conditions (the desk's search)
 * @param {string[]} [opts.orderIds]  restrict to these booking ids
 * @returns {Promise<Map<string, Object[]>>}
 */
export const standaloneReservationsByBooking = async ({ match = null, orderIds = null } = {}) => {
  const query = {
    indentNumber: { $nin: [null, ''] },
    status: { $in: OPEN_INDENT },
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
    status: STANDALONE_STATUS,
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
    const indentBySku = new Map();
    for (const r of reservations) {
      indentBySku.set(r.skuCode, (indentBySku.get(r.skuCode) || 0) + (r.quantity || 0));
    }

    const shaped = shapeBooking(rows, new Map(), {
      includePricing,
      indentBySku,
      value: null,
      indent: indentLinesByOrder?.get(orderId) ?? null,
    });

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
       * THE SEVEN-DAY PO DEADLINE DOES NOT APPLY TO THESE.
       *
       * `shapeBooking` computes an expiry state from the rows it is given, and
       * the synthetic rows here carry a booking date like any other — so a
       * standalone indent older than a week would come back flagged expired.
       * It is not, and cannot be: the settlement job reads `orders`, and a
       * standalone booking has no order rows at all, so the job has never seen
       * one and never will.
       *
       * There is also nothing to forfeit. The deadline exists to stop reserved
       * stock being held indefinitely; a standalone booking reserved none —
       * that is exactly what makes it standalone. Marking it expired would move
       * a live customer request off the desk's Pending queue on the strength of
       * a rule that was never applied to it.
       *
       * `canRaisePo` is false for the separate reason that a booking with no
       * booked items has nothing to raise a PO against — `raisePo` refuses it
       * by name (denyIfStandalone), and the desk hides the action already.
       */
      expiry: {
        expired: false, overdue: false, autoCancelled: false,
        overdueDays: 0, dueAt: null, reason: null,
      },
      canRaisePo: false,
      // `lockState` reports 'PO Pending' for an unlocked booking; the desk's
      // Status column wants the business status, which for these is the indent.
      status: STANDALONE_STATUS,
      indentNumber: first.indentNumber,
      awaitingDecision: reservations.filter((r) => r?.supplyCheck?.status === 'Awaiting decision').length,
    });
  }
  return out;
};

/**
 * One standalone booking by id, or null when that id has order rows (in which
 * case the ordinary path owns it) or no open indent at all.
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
