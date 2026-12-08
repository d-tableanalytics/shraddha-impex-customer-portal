import { ArrowDownRight, ArrowUpRight, Lock, Unlock, Minus } from "lucide-react";

/**
 * How a stock movement LOOKS, in one place.
 *
 * The words come from the server (activity.service.js `describeMovement`), so
 * the Stock Ledger and the SKU Activity Log say the same thing about the same
 * row. This file is only the paint: which colour, which arrow, which chip.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY DIRECTION IS NOT THE SIGN OF THE QUANTITY
 * ─────────────────────────────────────────────────────────────────────────
 * The old ledger coloured every positive number green and every negative one
 * red, which is what made it unreadable: confirming a booking writes RESERVE
 * +20, and a green +20 beside "RESERVE" reads as twenty units arriving. They
 * did not. Twenty units that were already in the building stopped being
 * available.
 *
 * So there are five directions, not two:
 *
 *   in        goods arrived            green, up arrow
 *   out       goods left               red, down arrow
 *   allocate  spoken for, still here   amber, padlock
 *   release   no longer spoken for     indigo, open padlock
 *   none      nothing moved at all     slate, dash  (an indent, a pending booking)
 */

export const DIRECTION_STYLES = {
  in: {
    icon: ArrowUpRight,
    text: "text-success-700",
    chip: "bg-success-50 text-success-700 border-success-200",
    dot: "bg-success-500",
    sign: "+",
  },
  out: {
    icon: ArrowDownRight,
    text: "text-error-600",
    chip: "bg-error-50 text-error-600 border-error-200",
    dot: "bg-error-500",
    sign: "−",
  },
  allocate: {
    icon: Lock,
    text: "text-warning-700",
    chip: "bg-warning-50 text-warning-700 border-warning-200",
    dot: "bg-warning-500",
    sign: "",
  },
  release: {
    icon: Unlock,
    text: "text-indigo-700",
    chip: "bg-indigo-50 text-indigo-700 border-indigo-200",
    dot: "bg-indigo-500",
    sign: "",
  },
  none: {
    icon: Minus,
    text: "text-slate-500",
    chip: "bg-slate-100 text-slate-600 border-slate-200",
    dot: "bg-slate-400",
    sign: "",
  },
};

export const directionStyle = (direction) => DIRECTION_STYLES[direction] || DIRECTION_STYLES.none;

/**
 * What the before/after pair actually counts.
 *
 * `onHand` is physical stock. `booked` is the allocation balance — the figure a
 * RESERVE/RELEASE movement carries (see models/StockMovement.js). Labelling it
 * "Stock" is the single most misleading thing the old screen did, so the label
 * is rendered from this rather than hard-coded in a table header.
 */
export const BALANCE_LABEL = {
  onHand: "Stock",
  booked: "Booked",
};

export const balanceLabel = (kind) => BALANCE_LABEL[kind] || "";

/**
 * The one-line explanation of a before/after pair, for a tooltip or caption.
 * Returns null where there is nothing to explain.
 */
export const balanceNote = (kind) => {
  if (kind === "booked") {
    return "These are booked units, not physical stock — nothing entered or left the warehouse.";
  }
  if (kind === "onHand") return "Physical stock on hand, before and after this transaction.";
  return null;
};

/** A signed quantity with its sign always shown, or an em dash for nothing. */
export const signedQty = (value) => {
  if (value === null || value === undefined) return "—";
  const n = Number(value);
  if (Number.isNaN(n)) return "—";
  return n > 0 ? `+${n.toLocaleString("en-IN")}` : n.toLocaleString("en-IN");
};

/**
 * Whether a quantity may carry a + or a − at all.
 *
 * ONLY PHYSICAL STOCK EARNS A SIGN. A booking confirmation is stored as
 * RESERVE +4, and the + is honest about what it measures — the BOOKED count
 * went up by four — but nobody reads it that way. On a row whose own caption
 * says "stock unchanged", a bold +4 is the largest thing on the line and says
 * the opposite: four units arrived. They did not; four units already in the
 * building stopped being available.
 *
 * So the sign is reserved for stock that physically entered or left. An
 * allocation shows a plain count, and the padlock, the colour and the caption
 * carry the meaning instead. This was the original bug wearing a new hat: it
 * moved out of the colour and into the number.
 */
export const isSigned = (balanceKind) => balanceKind === "onHand";

/**
 * The quantity as it should be printed, signed only where a sign is honest.
 *
 * NO QUANTITY IS NOT A QUANTITY OF ZERO. Some activities genuinely have no
 * count to show — a price change, and any audit row whose entry recorded no
 * figure — and `Number(null) || 0` turned every one of them into a bold "0",
 * which on a stock screen reads as a real measurement that happened to be
 * none. An em dash says the column does not apply, which is the truth. The
 * signed branch has always said this; the unsigned one now agrees.
 */
export const quantityText = (value, balanceKind) => {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
  return isSigned(balanceKind) ? signedQty(value) : fmtQty(Math.abs(Number(value)));
};

export const fmtQty = (value) =>
  value === null || value === undefined ? "—" : Number(value).toLocaleString("en-IN");

export const fmtDate = (d) =>
  d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—";

export const fmtDateTime = (d) =>
  d
    ? new Date(d).toLocaleString("en-IN", {
      day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
    })
    : "—";


/**
 * ─────────────────────────────────────────────────────────────────────────
 * AVAILABLE STOCK: THE COLUMN THE SCREEN IS ACTUALLY FOR
 * ─────────────────────────────────────────────────────────────────────────
 *
 * Every other number on this page is bookkeeping. "How many can I still sell"
 * is the question, and until now the screen could not answer it: the
 * before/after pair counted on-hand on a receipt row and booked on a booking
 * row, under one heading, so availability was not readable at all.
 *
 * The rule for colour is therefore keyed to AVAILABILITY, not to the sign of
 * whatever quantity the row happens to carry:
 *
 *   change > 0   green   more is sellable than before
 *   change < 0   red     less is sellable than before
 *   change = 0   neutral nothing a customer can be quoted has changed
 *
 * The third case is the whole point. Raising a PO moves real stock — physical
 * falls, reserved falls — and moves availability by nothing, because those
 * units stopped being sellable when the booking was confirmed days earlier.
 * Painted red for its physical deduction, it read as a second deduction, and
 * that is the complaint this work exists to answer. Neutral is not a cop-out;
 * it is the correct answer to the question the column asks.
 */
export const AVAILABILITY_TONES = {
  up: {
    text: "text-success-700",
    chip: "bg-success-50 text-success-700 border-success-200",
    bar: "bg-success-500",
  },
  down: {
    text: "text-error-600",
    chip: "bg-error-50 text-error-600 border-error-200",
    bar: "bg-error-500",
  },
  flat: {
    text: "text-slate-500",
    chip: "bg-slate-100 text-slate-600 border-slate-200",
    bar: "bg-slate-300",
  },
};

/**
 * A fourth tone, for a movement that happened and was never written down.
 *
 * Amber rather than grey, because this is not a quiet "nothing to see": the
 * row's own words say units moved, and the figures cannot be shown. That is a
 * gap in the record, and a reader is better served noticing it than scrolling
 * past it.
 */
AVAILABILITY_TONES.unrecorded = {
  text: "text-warning-700",
  chip: "bg-warning-50 text-warning-700 border-warning-200",
  bar: "bg-warning-500",
};

/**
 * A fifth tone, for figures that were replayed across a hole in the history.
 *
 * Slate rather than amber: unlike "Not recorded" this is not an accusation
 * that something is missing, it is an admission that what we can show is not
 * provable. The two must look different or a reader learns to ignore both.
 */
AVAILABILITY_TONES.unverified = {
  text: "text-slate-500",
  chip: "bg-slate-100 text-slate-600 border-slate-200",
  bar: "bg-slate-300",
};

/**
 * HOW FAR A ROW'S FIGURES CAN BE TRUSTED, in the words a Sales user reads.
 *
 * The server classifies every row (backend/modules/inventory/activity.service
 * .js, RELIABILITY). Only two of the five are ever badged:
 *
 *   not_recorded   the movement happened and the ledger has no entry
 *   unverified     the figures were replayed across something unprovable
 *
 * `reconstructed` is the normal case for every historical row on this screen,
 * and `verified` will be the normal case once movements carry their own
 * available-before/after. Badging either would put a label on every row, which
 * is the fastest way to teach somebody that labels mean nothing.
 */
export const RELIABILITY_BADGE = {
  not_recorded: {
    label: "Not recorded",
    title:
      "This transaction moved stock and no entry for it reached the stock ledger. "
      + "The current stock figures are correct; it is the history that is incomplete. "
      + "Do not release or re-deduct these units.",
  },
  unverified: {
    label: "Unverified",
    title:
      "The before and after figures for this row were reconstructed across a part of "
      + "the history that could not be independently confirmed, so they are not shown. "
      + "The current stock figure is unaffected.",
  },
};

/** The badge for a row, or null when it needs none. */
export const reliabilityBadge = (availability = null) =>
  RELIABILITY_BADGE[availability?.reliability] ?? null;

/** Which of the five a row is. Unknown reads as flat, never as a movement. */
export const availabilityTone = (change, availability = null) => {
  if (availability?.unrecorded) return AVAILABILITY_TONES.unrecorded;
  if (availability?.reliability === "unverified") return AVAILABILITY_TONES.unverified;
  if (change === null || change === undefined || Number.isNaN(Number(change))) {
    return AVAILABILITY_TONES.flat;
  }
  const n = Number(change);
  if (n > 0) return AVAILABILITY_TONES.up;
  if (n < 0) return AVAILABILITY_TONES.down;
  return AVAILABILITY_TONES.flat;
};

/**
 * The quantity-change cell.
 *
 * A zero is printed as "No change" rather than "0". On a stock screen a bold
 * 0 reads as a measurement that came out at none; "No change" says the thing
 * a reader needs to know about a PO raise in two words. Unknown prints an em
 * dash, which is the honest answer for a row older than the reconstruction
 * could reach -- never a 0, which would be a claim.
 */
export const changeText = (change, availability = null) => {
  /**
   * "NOT RECORDED" IS THE FIX FOR THE DEFECT THE CLIENT REPORTED.
   *
   * BO-2026-000213 expired on 25 Nov and its row read "88 unit(s) returned to
   * stock" beside a quantity column reading "No change". The units really did
   * go back; the ledger movement that should have recorded it was dropped by
   * the old dual-write breaker. "No change" is a claim that nothing moved, and
   * it is false. This says what is actually true: it moved, and we cannot show
   * you by how much from the ledger.
   */
  if (availability?.unrecorded) return "Not recorded";
  /*
   * "UNVERIFIED" RATHER THAN AN EM DASH.
   *
   * A dash says "nothing here". This row has something here - a transaction
   * that may well have moved stock - and what is missing is our ability to
   * prove by how much. Printing the same dash used for "older than the
   * reconstruction reaches" loses that distinction, and it is the distinction
   * a person needs before deciding whether to act on the row.
   */
  if (availability?.reliability === "unverified"
    && (change === null || change === undefined)) return "Unverified";
  if (change === null || change === undefined || Number.isNaN(Number(change))) return "—";
  const n = Number(change);
  if (n === 0) return "No change";
  return `${n > 0 ? "+" : "−"}${Math.abs(n).toLocaleString("en-IN")}`;
};

/**
 * Activity labels in the client's words, not the ledger's.
 *
 * The server already writes the sentences (activity.service.js) and this does
 * not second-guess them. It only shortens the CHIP, where there is room for
 * two or three words and a technical type name would otherwise leak through.
 */
export const ACTIVITY_LABEL = {
  OPENING: "Opening Stock",
  STOCK_IN: "Stock In",
  STOCK_OUT: "Stock Out",
  TRANSFER_IN: "Transfer In",
  TRANSFER_OUT: "Transfer Out",
  ADJUSTMENT: "Stock Adjustment",
  STOCK_COUNT: "Stock Count",
  REVERSAL: "Reversal",
  BOOKING_CONFIRMED: "Booking",
  BOOKING_RELEASED: "Stock Released",
  BOOKING_CREATED: "Booking",
  BOOKING_PENDING: "Booking Pending",
  PO_RAISED: "PO Raised",
  STATUS_CHANGED: "Status Change",
  INDENT_RAISED: "Pending Indent",
  SELECTION_CLOSED: "List Line Closed",
  AUDIT_EVENT: "Recorded Action",
  OVERSOLD_EXCEPTION: "Oversold",
  PRICE_UPDATED: "Price Update",
};

/**
 * The chip, in the client's words.
 *
 * AN AUDIT ROW IS NAMED BY WHAT IT RECORDS, not by the table it came from.
 * Once transactions are grouped, an audit entry often SPEAKS for its
 * transaction — "Booking cancelled by Priya. Reason: short shipment" is the
 * business event, and the stock release beside it is the bookkeeping. Labelling
 * that row "Recorded Action" takes the one row on the page that says plainly
 * what happened and gives it the vaguest caption on the screen.
 *
 * `action` is already client language by the time it arrives
 * (activity.service.js maps the stored action to a readable one), so it is
 * used directly, trimmed to something that fits a chip.
 */
const CHIP_MAX = 22;

export const activityLabel = (record) => {
  if (record.activityType === "AUDIT_EVENT" && record.action) {
    return record.action.length > CHIP_MAX
      ? `${record.action.slice(0, CHIP_MAX - 1).trimEnd()}…`
      : record.action;
  }
  return ACTIVITY_LABEL[record.activityType] || record.label || "Activity";
};

export default {
  directionStyle, balanceLabel, balanceNote, signedQty, quantityText, isSigned,
  fmtQty, fmtDate, fmtDateTime,
  availabilityTone, changeText, activityLabel, AVAILABILITY_TONES, ACTIVITY_LABEL,
};
