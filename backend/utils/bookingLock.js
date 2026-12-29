import { PERMISSIONS, hasPermission } from '../middlewares/rbac.js';

/**
 * Booking lock rules.
 *
 * A booking is a set of Order rows sharing one `orderId`. Once its PO is raised
 * the booking is locked: quantities, SKUs and line composition are frozen.
 *
 * Two ways a booking reads as "PO generated":
 *   1. `poGeneratedAt` is set — written by raisePo() from now on.
 *   2. `poNumber` holds a real value — the pre-existing convention. Bookings are
 *      created with poNumber '-' (see runConfirmBooking), and the admin drawer
 *      has always shown "Raise PO" until that changes. Rows created before
 *      poGeneratedAt existed are still correctly detected by this branch.
 */

/**
 * How long a confirmed booking may sit without a PO before it is auto-cancelled
 * and its reserved stock returned. Lives here so the settlement job, the API and
 * the UI countdown all read one number.
 */
export const PO_DEADLINE_DAYS = 7;

/** When the PO must be raised by, given the booking date. */
export const poDueAt = (bookingDate) => {
  if (!bookingDate) return null;
  const t = new Date(bookingDate).getTime();
  return Number.isNaN(t) ? null : new Date(t + PO_DEADLINE_DAYS * 24 * 60 * 60 * 1000);
};

/** A poNumber that means "not raised yet": null, blank, or the '-' placeholder. */
export const isPlaceholderPo = (po) => {
  const v = String(po ?? '').trim();
  return v === '' || v === '-';
};

/** True when this Order row's PO has been generated. */
export const isPoGenerated = (order) =>
  Boolean(order?.poGeneratedAt) || !isPlaceholderPo(order?.poNumber);

/**
 * True when ANY row of the booking shows a generated PO. Checking every row
 * matters: a partial write must still read as locked rather than half-editable.
 */
export const isBookingLocked = (orders = []) => orders.some(isPoGenerated);

/** Admin-only. Sales deliberately cannot clear the lock it created. */
export const canOverrideLock = (user) =>
  hasPermission(user, PERMISSIONS.OVERRIDE_PO_LOCK);

/**
 * Who may amend the ITEMS of a booking whose PO is already out.
 *
 * Two keys, two different authorities:
 *   OVERRIDE_PO_LOCK       Admin. Reopens the whole booking — details, PO
 *                          number, customer, and the items with them.
 *   AMEND_BOOKING_POST_PO  Sales. Reopens the ITEMS only. Raising a second PO,
 *                          rewriting the submitted details and rearranging the
 *                          lines all keep asking canOverrideLock() and so stay
 *                          shut to it.
 *
 * Deliberately NOT folded into canOverrideLock(): every existing caller of that
 * function means the wider thing, and widening it in place is exactly how the
 * separation of duties recorded in config/permissions.js would be lost by
 * accident rather than by decision.
 */
export const canAmendLockedItems = (user) =>
  canOverrideLock(user) || hasPermission(user, PERMISSIONS.AMEND_BOOKING_POST_PO);

/**
 * ── WHICH STATUSES PERMIT AN AMENDMENT ──────────────────────────────────────
 *
 * The PO lock answers "has this booking been committed". It does not answer
 * "have the goods gone", and until now nothing did: a booking that had been
 * dispatched, delivered or cancelled was as editable as one raised an hour ago,
 * for anyone holding the override. Adding a line to a delivered booking would
 * have taken stock out of inventory for goods that are never going to be picked.
 *
 * So amendment stops at DELIVERY:
 *
 *   PO Received / Booked   yes, being prepared ('Booked' is the legacy spelling)
 *   Ready for Dispatch     yes, picked but still here
 *   Dispatched             yes — see the decision below
 *   Delivered              no, the order is complete and the goods are theirs
 *   Cancelled              no, the stock has already gone back
 *
 * ── DISPATCHED IS AMENDABLE (decided 2026-12-11, by the product owner) ──────
 *
 * It was closed until then, on the reasoning that goods which have left the
 * building cannot be re-picked. The decision went the other way: a dispatch is
 * in flight, the customer can still revise, and the desk needs to be able to
 * follow them without cancelling and re-booking the whole order.
 *
 * WHAT THIS COSTS, STATED PLAINLY because it is a real cost and not a detail.
 * A line records what was CONFIRMED, never how much physically went on the
 * lorry — there is no per-line shipped quantity in the data. So reducing a
 * dispatched line credits its units back to inventory as though they had not
 * gone, and nothing here can tell the difference. On a dispatch that is
 * genuinely in transit that is the right answer (the goods come back); on one
 * already with the customer it would overstate stock, which is exactly why
 * DELIVERED stays closed — Delivered is the event that says the units are
 * theirs for good.
 *
 * The remaining bound applies to EVERY caller including the wildcard. It is
 * not a permission someone senior can be given more of; it is a statement
 * about where the goods are. A delivered order that genuinely needs changing
 * is a return or a credit note, which is a workflow of its own and not this
 * one.
 */
export const AMENDABLE_STATUSES = ['PO Received', 'Booked', 'Ready for Dispatch', 'Dispatched'];

/** 'Cancelled' lines have already had their stock settled back. */
const isCancelled = (order) => order?.status === 'Cancelled';

/**
 * Why this booking may not be amended, or null when it may be.
 *
 * Read from the LIVE lines — a booking with one cancelled line and three open
 * ones is still an open booking. Every line cancelled means the booking is.
 */
export const amendmentBlockedBecause = (orders = []) => {
  const live = orders.filter((o) => !isCancelled(o));
  if (live.length === 0) {
    return 'This booking has been cancelled, so its items can no longer be changed.';
  }
  const stopped = live.find((o) => !AMENDABLE_STATUSES.includes(o.status));
  if (stopped) {
    return `This booking is ${String(stopped.status).toLowerCase()}, so its items can no longer be changed. `
      + 'Amendments are only possible while the booking is still being prepared.';
  }
  return null;
};

/**
 * Throws when the booking may not be modified by this user.
 * The thrown error carries `status` so the route can map it to 423 Locked.
 *
 * @param {object}  [opts]
 * @param {boolean} [opts.itemsOnly]  The caller is amending the booking's ITEMS
 *        (quantities, lines), which AMEND_BOOKING_POST_PO also unlocks. Left
 *        false — the default, and what every pre-existing caller gets — only
 *        OVERRIDE_PO_LOCK clears the lock, exactly as before.
 * @param {boolean} [opts.checkStatus]  Also apply the status bound above.
 *        Default false so that no existing caller changes behaviour; the item
 *        amendment path passes true.
 */
export const assertBookingEditable = (orders, user, { itemsOnly = false, checkStatus = false } = {}) => {
  if (!orders || orders.length === 0) {
    const err = new Error('Booking not found.');
    err.status = 404;
    throw err;
  }
  const mayUnlock = itemsOnly ? canAmendLockedItems(user) : canOverrideLock(user);
  if (isBookingLocked(orders) && !mayUnlock) {
    const err = new Error('Booking is locked because the PO has already been generated.');
    err.status = 423; // 423 Locked — distinguishable from a plain 403
    throw err;
  }
  if (checkStatus) {
    const blocked = amendmentBlockedBecause(orders);
    if (blocked) {
      // 409, not 423: the booking is not locked against this person, it has
      // moved past the point where the change makes sense for anybody.
      const err = new Error(blocked);
      err.status = 409;
      throw err;
    }
  }
};


/**
 * ── THE SEVEN-DAY DEADLINE, AS ONE RULE ─────────────────────────────────────
 *
 * The deadline was enforced in exactly one place: the nightly settlement job
 * (modules/orders/poExpiryJob.js). Nothing else asked about it, so a booking
 * that had passed it could still be given a PO — right up until the job next
 * ran — and the PO consumed stock the job was about to release. Between the
 * deadline and the job there was a window, hours wide, in which the rule
 * simply did not exist.
 *
 * Worse, the window is not the only way in. The job only CANCELS; it never
 * stops anybody raising a PO. So a booking cancelled at 03:52 and a PO request
 * arriving at 03:53 were decided by nothing but which transaction committed
 * first.
 *
 * So the rule lives here, beside the number it depends on, and the API, the
 * job and the UI all read it. `poDueAt` was already exported for the UI
 * countdown; this is the same arithmetic given a yes/no answer.
 *
 * THE BOOKING DATE IS READ THE SAME WAY THE JOB READS IT —
 * `date || orderTimestamp || createdAt` — because a guard that disagreed with
 * the job about when a booking was placed would refuse POs for bookings the
 * job never expires, or admit POs for bookings it does.
 */
export const bookingDateOf = (row) => row?.date || row?.orderTimestamp || row?.createdAt || null;

/** Elapsed time, not calendar days: 7 x 24 hours, as the job measures it. */
const daysSince = (date) => (
  date ? (Date.now() - new Date(date).getTime()) / (24 * 60 * 60 * 1000) : 0
);

/**
 * Where a booking stands against its PO deadline.
 *
 * Three outcomes matter and they are deliberately not collapsed into one
 * boolean, because they need different words in front of a user:
 *
 *   autoCancelled  the job has been and gone. The stock is already back in
 *                  inventory and belongs to whoever books it next.
 *   overdue        past the deadline, still live, the job has not run yet.
 *                  The stock is still reserved — but it is forfeit, and
 *                  letting a PO through here is the race described above.
 *   neither        inside the window, or a PO already exists.
 *
 * `expired` is the union of the first two: the single question "may a PO be
 * raised against this booking", which is what every caller actually asks.
 */
export const expiryState = (orders = []) => {
  const rows = Array.isArray(orders) ? orders : [];
  if (rows.length === 0) {
    return {
      dueAt: null, expired: false, overdue: false, autoCancelled: false,
      overdueDays: 0, reason: null,
    };
  }

  const bookedAt = bookingDateOf(rows[0]);
  const dueAt = poDueAt(bookedAt);
  const age = daysSince(bookedAt);
  const past = age > PO_DEADLINE_DAYS;

  // A PO already raised settles it: the booking was committed in time (or by
  // an override), and the deadline no longer applies to it at all.
  if (isBookingLocked(rows)) {
    return {
      dueAt: null, expired: false, overdue: false, autoCancelled: false,
      overdueDays: 0, reason: null,
    };
  }

  /**
   * The job's own stamp, not a string match on the cancellation reason.
   * `autoCancelledAt` is written by poExpiryJob and by nothing else, so it
   * says "the deadline did this" without depending on wording that a future
   * edit to the reason text could silently break.
   */
  const autoCancelled = rows.some((r) => Boolean(r.autoCancelledAt));
  const allCancelled = rows.every((r) => r.status === 'Cancelled');
  const overdue = past && !allCancelled;

  const expired = autoCancelled || overdue || (allCancelled && past);

  return {
    dueAt,
    expired,
    overdue,
    autoCancelled,
    overdueDays: past ? Math.floor(age - PO_DEADLINE_DAYS) : 0,
    reason: expired ? `No PO raised within ${PO_DEADLINE_DAYS} days` : null,
  };
};

/**
 * The sentence a user sees when they try to act on an expired booking.
 *
 * Fixed wording, in one place, because it is the only instruction the person
 * gets: the booking is gone, the stock went back, and the way forward is a new
 * booking priced against stock as it stands TODAY — not this one revived at
 * last week's availability.
 */
export const EXPIRED_BOOKING_MESSAGE =
  'This booking has expired. The reserved stock has been released. Please create a new booking.';

/**
 * Throws when the seven-day deadline has passed and no PO exists.
 *
 * DELIBERATELY NOT OVERRIDABLE, unlike the PO lock beside it. An override makes
 * sense for a lock, which only says "this was committed already". It does not
 * make sense here: once a booking expires its units are released, and on a
 * busy SKU they are often someone else's within the hour. A PO raised over the
 * top would consume stock that has been promised twice, and no permission makes
 * that safe. The booking has to be placed again against stock that exists.
 */
export const assertNotExpired = (orders) => {
  const state = expiryState(orders);
  if (!state.expired) return state;
  const err = new Error(EXPIRED_BOOKING_MESSAGE);
  err.status = 409;
  err.expiry = state;
  throw err;
};

/** Compact lock state for API responses and UI badges. */
export const lockState = (orders = []) => {
  const locked = isBookingLocked(orders);
  const withPo = orders.find(isPoGenerated);
  /**
   * Whether the booking has moved past the point where its items may change,
   * and why. Sent to the client so the drawer can explain a disabled Add
   * Product button instead of just greying it out — the server still decides,
   * on every request (see assertBookingEditable).
   */
  const blocked = amendmentBlockedBecause(orders);
  return {
    locked,
    status: locked ? 'PO Generated' : 'PO Pending',
    poNumber: locked ? (withPo?.poNumber ?? null) : null,
    poGeneratedAt: withPo?.poGeneratedAt ?? null,
    poGeneratedBy: withPo?.poGeneratedBy ?? null,
    amendable: blocked === null,
    amendBlockedReason: blocked,
  };
};

export default {
  PO_DEADLINE_DAYS,
  poDueAt,
  bookingDateOf,
  expiryState,
  assertNotExpired,
  EXPIRED_BOOKING_MESSAGE,
  isPlaceholderPo,
  isPoGenerated,
  isBookingLocked,
  canOverrideLock,
  canAmendLockedItems,
  AMENDABLE_STATUSES,
  amendmentBlockedBecause,
  assertBookingEditable,
  lockState,
};
