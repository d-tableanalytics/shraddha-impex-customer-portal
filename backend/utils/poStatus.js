import { isBookingLocked, expiryState } from './bookingLock.js';

/**
 * THE PO STATUS OF A BOOKING — one derivation, four words, every screen.
 *
 * The Sales Desk, Booking History and Indent History all have to answer "where
 * does this booking stand with its purchase order", and they must answer it the
 * same way. Deriving it per screen is how two of them end up disagreeing about
 * the same booking, so it is derived HERE, once, from the order rows, and
 * stamped onto the response.
 *
 * ── WHY EXPIRED AND CANCELLED ARE NOT THE SAME WORD ────────────────────────
 *
 * Both end a booking and both release its stock, but they answer different
 * questions and a desk needs to tell them apart at a glance:
 *
 *   PO Expired  nobody raised a PO inside the seven-day window, so the system
 *               closed the booking and put the units back on sale. No decision
 *               was taken; the deadline simply passed.
 *   Cancelled   somebody called the booking off on purpose — the customer rang,
 *               or the desk withdrew it.
 *
 * They SHARE a stored status ('Cancelled' — the key a dozen readers match on,
 * which is why it is not being changed), so the distinction cannot be read off
 * `status`. It is read off `autoCancelledAt`, which `poExpiryJob` writes and
 * nothing else does. That is also why this does not simply ask
 * `expiryState().expired`: that flag is the union question "may a PO still be
 * raised", and it goes true for a MANUALLY cancelled booking once it is more
 * than seven days old — which would relabel a real cancellation as an expiry
 * purely because time passed.
 *
 * ORDER OF PRECEDENCE, and each step is a different fact:
 *   1. a PO exists        → PO Generated. The deadline no longer applies.
 *   2. the job closed it  → PO Expired.   Its own stamp, not an inference.
 *   3. every line cancelled → Cancelled.  A person did this.
 *   4. past the deadline, job not yet run → PO Expired. The units are still
 *      held but they are forfeit, and no PO may be raised — so the desk is
 *      told the truth now rather than when the job next runs.
 *   5. otherwise          → PO Pending.
 */
export const PO_STATUS = {
  GENERATED: 'PO Generated',
  EXPIRED: 'PO Expired',
  CANCELLED: 'Cancelled',
  PENDING: 'PO Pending',
};

/** @param {Array} rows one booking's order rows @returns {string} */
export const poStatusOf = (rows = []) => {
  const list = Array.isArray(rows) ? rows : [];
  if (isBookingLocked(list)) return PO_STATUS.GENERATED;
  if (list.some((r) => Boolean(r?.autoCancelledAt))) return PO_STATUS.EXPIRED;
  if (list.length && list.every((r) => r?.status === 'Cancelled')) return PO_STATUS.CANCELLED;
  if (expiryState(list).overdue) return PO_STATUS.EXPIRED;
  return PO_STATUS.PENDING;
};

/**
 * Stamp `poStatus` onto every row of every booking in `rows`.
 *
 * Booking-level, so each of a booking's line rows carries the same word — the
 * same shape `attachBookingBifurcation` uses, and for the same reason: the
 * client groups the flat rows back into bookings and has to be able to read the
 * booking's facts off whichever row it has to hand.
 *
 * Pure and synchronous: everything it needs is already on the rows.
 */
export const attachPoStatus = (rows) => {
  const list = Array.isArray(rows) ? rows : [rows];
  if (!list.length) return rows;

  const byBooking = new Map();
  for (const row of list) {
    const id = String(row?.orderId ?? '');
    if (!byBooking.has(id)) byBooking.set(id, []);
    byBooking.get(id).push(row);
  }

  for (const group of byBooking.values()) {
    const status = poStatusOf(group);
    for (const row of group) {
      // A Mongoose document needs `set` for a field its schema does not
      // declare; a lean object or a shaped booking is plain. Same two cases
      // attachCustomerDetails handles.
      if (typeof row.set === 'function' && typeof row.toObject === 'function') {
        row.set('poStatus', status, { strict: false });
      } else {
        row.poStatus = status;
      }
    }
  }
  return rows;
};

export default { PO_STATUS, poStatusOf, attachPoStatus };
