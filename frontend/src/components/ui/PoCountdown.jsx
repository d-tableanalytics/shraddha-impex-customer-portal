import { useEffect, useState } from "react";
import { Timer, CalendarX } from "lucide-react";
import { formatRemaining, MINUTE, DAY } from "../../utils/poCountdown";

/**
 * Time left to raise the PO before the booking is auto-cancelled and its
 * reserved stock returned to inventory.
 *
 * `dueAt` is an absolute timestamp from the server, so the countdown stays
 * correct as it ticks without refetching. Bookings whose PO is already raised
 * — and bookings that have closed — pass dueAt = null and render nothing.
 *
 * ── PAST THE DEADLINE IT READS "EXPIRED", NOT "OVERDUE" ─────────────────────
 *
 * "Overdue" is a state a thing can stay in and come back from: an overdue
 * invoice still gets paid. The PO deadline is not that. Once it passes, the
 * booking is finished — no PO may be raised against it at any price, by
 * anybody, and the settlement job closes it on its next pass. A desk reading
 * "Overdue" beside a live-looking booking chased POs that could never be
 * accepted; bookings sat in that state for weeks.
 *
 * ── AND IT DOES NOT CLAIM THE STOCK IS BACK ─────────────────────────────────
 *
 * There is a real gap between the deadline passing and the job closing the
 * booking, and during it the units are still held. The word is the same —
 * expired is expired — but `released` decides what the tooltip SAYS has
 * happened to the stock, because telling a desk that units are available when
 * they have not been released yet is how a SKU gets sold twice. Callers that
 * do not know pass nothing and get the honest, cautious sentence.
 */

export const PoCountdown = ({ dueAt, released = false, className = "" }) => {
  const [now, setNow] = useState(() => Date.now());

  // A minute is plenty for a multi-day countdown and costs nothing.
  useEffect(() => {
    if (!dueAt) return undefined;
    const id = setInterval(() => setNow(Date.now()), MINUTE);
    return () => clearInterval(id);
  }, [dueAt]);

  if (!dueAt) return null;

  const remaining = new Date(dueAt).getTime() - now;
  const expired = remaining <= 0;
  // Under two days is worth flagging; the job cancels at the deadline.
  const urgent = !expired && remaining < 2 * DAY;

  if (expired) {
    return (
      <span
        title={
          released
            ? "The PO deadline passed. This booking was cancelled and anything it held was returned to stock."
            : "The PO deadline has passed, so no PO can be raised against this booking. It is closed at the next settlement run, and anything it still holds is returned to stock then."
        }
        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-semibold border tabular-nums bg-warning-100 text-warning-700 border-warning-400 ${className}`}
      >
        <CalendarX size={12} />
        Expired
      </span>
    );
  }

  return (
    <span
      title={`PO must be raised by ${new Date(dueAt).toLocaleString()}`}
      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-semibold border tabular-nums ${
        urgent
          ? "bg-warning-50 text-warning-600 border-warning-200"
          : "bg-slate-50 text-slate-600 border-slate-200"
      } ${className}`}
    >
      <Timer size={12} />
      {formatRemaining(remaining)}
    </span>
  );
};

export default PoCountdown;
