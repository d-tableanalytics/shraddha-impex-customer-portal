import { Lock, Clock, CalendarX, Ban } from "lucide-react";

/**
 * WHERE A BOOKING STANDS WITH ITS PURCHASE ORDER — four states, one badge.
 *
 *   PO Pending    no PO yet, and the booking can still be edited.
 *   PO Generated  a PO exists; the booking is locked.
 *   PO Expired    no PO was raised inside the seven-day window, so the system
 *                 closed the booking and the units went back on sale.
 *   Cancelled     somebody called the booking off on purpose.
 *
 * THE LAST TWO MUST NOT LOOK ALIKE. Both end a booking and both release its
 * stock, but one is a deadline nobody acted on and the other is a decision
 * somebody took, and the desk's next move differs: an expired booking is placed
 * again against today's stock, a cancelled one is usually not placed again at
 * all. So they get different words, different colours and different icons —
 * amber and a lapsed calendar for the deadline, red and a prohibition sign for
 * the decision. Guessing which happened from a shared grey badge is precisely
 * the problem this replaces.
 *
 * The status is DECIDED BY THE SERVER (backend/utils/poStatus.js) and passed in
 * whole, not re-derived here: neither the stored status ('Cancelled' for both)
 * nor the expiry flag (true for either once a week has passed) can tell the two
 * apart on its own, and three screens re-deriving that would be three chances
 * to get it wrong differently.
 *
 * `locked` is still accepted for callers that have only that much to go on; it
 * means the same thing it always did and maps to the first two states.
 */
const STATES = {
  "PO Generated": {
    icon: Lock,
    className: "bg-slate-100 text-slate-700 border-slate-300",
    title: (poNumber) => (poNumber ? `PO ${poNumber} — booking is locked` : "Booking is locked"),
  },
  "PO Pending": {
    icon: Clock,
    className: "bg-warning-50 text-warning-600 border-warning-200",
    title: () => "No PO yet — this booking can still be edited",
  },
  "PO Expired": {
    icon: CalendarX,
    className: "bg-warning-100 text-warning-700 border-warning-400",
    title: () =>
      "No PO was raised within 7 days. The reserved stock has been released "
      + "and no PO can be raised against this booking.",
  },
  Cancelled: {
    icon: Ban,
    className: "bg-error-50 text-error-600 border-error-200",
    title: () => "This booking was cancelled. Its stock has been released and no PO can be raised against it.",
  },
};

export const PoStatusBadge = ({ status, locked, poNumber, detail = null, className = "" }) => {
  // `status` leads; `locked` is the fallback for a caller that has no shaped
  // booking to read one off.
  const key = STATES[status] ? status : (locked ? "PO Generated" : "PO Pending");
  const { icon: Icon, className: tone, title } = STATES[key];

  return (
    <span
      // `detail` adds the cancellation reason or the closing time where the
      // caller has one — the badge says WHAT, the tooltip says why and when.
      title={[title(poNumber), detail].filter(Boolean).join(" · ")}
      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold border ${tone} ${className}`}
    >
      <Icon size={12} /> {key}
    </span>
  );
};

export default PoStatusBadge;
