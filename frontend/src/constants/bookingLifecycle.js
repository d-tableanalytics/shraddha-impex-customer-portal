/**
 * The booking lifecycle, as the customer sees it.
 *
 * Mirrors backend/utils/bookingLifecycle.js — the same four stages, the same
 * labels, and the same one-line descriptions that go into the status emails, so
 * the portal and the customer's inbox never appear to describe different
 * things. Keep the two files in step; the backend copy is the authority for the
 * stored `key` values.
 *
 * `key` is the status stored on the Order document. It differs from `label`
 * only for the first stage: the database has always held 'PO Received', but the
 * customer is told "Booking Received", which is what happened from their side.
 */

export const BOOKING_LIFECYCLE = [
  {
    key: "PO Received",
    label: "Booking Received",
    description: "Your booking has been successfully received and is being processed.",
    nextStep:
      "We will email you as soon as it is prepared and ready for dispatch.",
  },
  {
    key: "Ready for Dispatch",
    label: "Ready for Dispatch",
    description: "Your booking has been processed and is now ready to be dispatched.",
    nextStep: "We will notify you once it has been dispatched.",
  },
  {
    key: "Dispatched",
    label: "Dispatched",
    description: "Your booking has been dispatched and is on its way.",
    nextStep: "You will receive a final confirmation once it has been delivered.",
  },
  {
    key: "Delivered",
    label: "Delivered",
    description: "Your booking has been successfully delivered.",
    nextStep: null,
  },
];

/** Statuses that end the lifecycle rather than advancing it. */
export const TERMINAL_STATUSES = ["Cancelled"];

/**
 * Statuses in which a booking is CLOSED — nothing more will happen to it, and
 * nothing more may be done to it.
 *
 * Wider than TERMINAL_STATUSES on purpose, and NOT a replacement for it:
 * `bookingStatusOf` uses that one to decide which of a booking's order-row
 * statuses are still live, and 'Expired' is not a stored Order status, so
 * adding it there would be meaningless. It IS what a STANDALONE booking
 * reports — such a booking has no order rows at all and takes its status from
 * its indent (backend/modules/sales/standaloneBookings.js).
 *
 * Use this to decide whether to offer an action. Use TERMINAL_STATUSES to
 * decide what a set of order rows adds up to.
 */
export const CLOSED_BOOKING_STATUSES = ["Cancelled", "Expired"];

/** Is this booking closed to further action? */
export const isClosedBooking = (status) => CLOSED_BOOKING_STATUSES.includes(status);

/**
 * The statuses in which a booking's ITEMS may still be changed.
 *
 * MIRRORS `AMENDABLE_STATUSES` in backend/utils/bookingLock.js, which is the
 * authority — it refuses the write whatever this says. Amendment stops at
 * DELIVERY: a booking being prepared, picked, or in transit can still take a
 * new product or a revised quantity, and one that has been delivered or
 * cancelled cannot, for anybody. 'Booked' is the legacy spelling of the first
 * stage.
 *
 * Dispatched was added 2026-12-11 by the product owner's decision — a
 * dispatch is in flight and the customer can still revise it. See the note in
 * backend/utils/bookingLock.js for what that costs: a line does not record how
 * much physically shipped, so reducing a dispatched line credits its units
 * back as though they had not gone. Delivered is the event that makes them
 * the customer's for good, and it stays closed.
 */
export const AMENDABLE_STATUSES = ["PO Received", "Booked", "Ready for Dispatch", "Dispatched"];

/** Legacy rows predating the lifecycle count as the first stage. */
export const normalizeStatus = (status) =>
  status === "Booked" ? "PO Received" : status;

export const stageOf = (status) => {
  const key = normalizeStatus(status);
  return BOOKING_LIFECYCLE.find((s) => s.key === key) || null;
};

export const stageIndex = (status) =>
  BOOKING_LIFECYCLE.findIndex((s) => s.key === normalizeStatus(status));

export const stageLabel = (status) => stageOf(status)?.label || status || "—";

/** The stage after `status`, or null at the end of the lifecycle. */
export const nextStageOf = (status) => {
  const idx = stageIndex(status);
  return idx >= 0 && idx < BOOKING_LIFECYCLE.length - 1
    ? BOOKING_LIFECYCLE[idx + 1].key
    : null;
};

/**
 * The stage a booking as a whole is at, from its line-item rows.
 *
 * The LEAST advanced stage any live line sits at — a booking with one line
 * dispatched and one still being prepared has not been dispatched. Mirrors
 * bookingStatusOf() on the server so both agree about what to display and what
 * to announce. Cancelled lines are ignored unless every line is cancelled.
 */
export const bookingStatusOf = (rows = []) => {
  const live = rows.filter((r) => !TERMINAL_STATUSES.includes(r.status));
  if (!live.length) return rows.length ? rows[0].status : null;

  let lowest = null;
  for (const row of live) {
    const idx = stageIndex(row.status);
    if (idx < 0) return normalizeStatus(row.status);
    if (lowest === null || idx < lowest) lowest = idx;
  }
  return BOOKING_LIFECYCLE[lowest].key;
};

/** Date and time of a status update, matching the wording used in the emails. */
export const fmtStatusDateTime = (value) => {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
};
