/**
 * THE PICKLIST — what the warehouse is told to pick, decided on the server.
 *
 * ===========================================================================
 * WHY THIS EXISTS
 * ===========================================================================
 *
 * The picklist was assembled entirely in the browser
 * (frontend/src/utils/picklistDocument.js) from whatever booking object the
 * drawer happened to be holding. Two consequences, both of which the
 * remediation brief calls out:
 *
 *   1. THE GATE WAS A DISABLED BUTTON. "A picklist may only be drawn once a
 *      valid PO has been raised" was enforced by a `disabled` attribute on the
 *      sales desk and by nothing at all on the server. A booking with no PO —
 *      or one that had been cancelled, or expired at its seven-day deadline —
 *      produced a picklist on request. A disabled button is not a control.
 *
 *   2. ELIGIBILITY WAS RE-DERIVED PER SCREEN. Which quantity may be picked is
 *      a business rule: the CONFIRMED part of a live line, never the indent
 *      remainder, never a cancelled line, never units already picked under
 *      their own allocation batch. Two clients each deriving that is two
 *      chances to print a quantity nobody has.
 *
 * So the server answers the question, and answers it from the booking as it
 * stands at the moment of asking. There is nothing to keep in step: a picklist
 * is a PROJECTION of the booking, not a stored document, so an amendment is
 * reflected the next time one is drawn and a superseded copy can never be
 * re-served. Drawing one writes NOTHING — no stock moves, no state changes,
 * and asking twice is as harmless as asking once.
 *
 * The browser keeps its document builder: fonts, GST, addresses and the print
 * layout are presentation, and moving them here would buy nothing. What it no
 * longer does is decide WHETHER there is a picklist and WHICH units are on it.
 */

import { isBookingLocked, expiryState, isPoGenerated } from '../../utils/bookingLock.js';
import { DISPATCHED_STATUSES } from '../../utils/bookingBifurcation.js';
import { baseDispatchQty } from '../../utils/dispatchBatches.js';

const qty = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);

/**
 * Why this booking has no picklist, or null when it has one.
 *
 * Each refusal carries the status the route should answer with, because the
 * three reasons are genuinely different facts and a client that shows the
 * desk "not yet" where it should show "this booking is over" has lied to it.
 */
export const picklistBlockedBecause = (rows = []) => {
  if (!rows.length) {
    return { status: 404, message: 'Booking not found.' };
  }

  const state = expiryState(rows);
  if (state.expired) {
    return {
      status: 409,
      expired: true,
      message: 'This booking expired without a PO and its stock has been released, '
        + 'so no picklist can be drawn against it.',
    };
  }

  if (rows.every((r) => r.status === 'Cancelled')) {
    return {
      status: 409,
      message: 'This booking has been cancelled, so no picklist can be drawn against it.',
    };
  }

  /**
   * THE PO IS THE GATE. Until it exists the booking is a commitment the
   * customer has not confirmed in writing, and nothing should be picked
   * against it. `isBookingLocked` is the same test every other post-PO
   * capability uses (utils/bookingLock.js), so the picklist cannot come to a
   * different conclusion about whether a PO was raised than the Raise PO
   * button did.
   */
  if (!isBookingLocked(rows)) {
    return {
      status: 409,
      message: 'A picklist can only be generated once the PO has been raised for this booking.',
    };
  }

  return null;
};

/**
 * A line's units that are eligible to be picked NOW.
 *
 * `confirmedQty` and nothing else: the indent remainder is, by definition, the
 * part no stock covers, and printing it would send the warehouse looking for
 * goods that are not there. Units that arrived later against the indent and
 * were booked onto this line DO count — they are confirmed — but each one is
 * picked under its own allocation batch, which has its own document
 * (`allocationPicklistFrom…`), so they are reported separately rather than
 * being added to a pick that has already gone out.
 */
export const eligibleQty = (row) => {
  const allocated = (row.allocations || [])
    .filter((a) => a.status !== 'Cancelled')
    .reduce((n, a) => n + qty(a.quantity), 0);
  // Units already on a Ready-to-Dispatch picklist drawn from the line's
  // booking-time stock are picked under that picklist (utils/dispatchBatches.js),
  // so neither this picklist nor a Tata partial one may take them again.
  return Math.max(0, qty(row.confirmedQty) - allocated - baseDispatchQty(row));
};

/**
 * The picklist for one booking.
 *
 * PURE: rows in, a plain object out. Nothing is read, nothing is written and
 * nothing is cached, which is what makes "the picklist always matches the
 * booking" a property of the design rather than a synchronisation chore.
 */
export const buildPicklist = (rows = [], { indentQty = null } = {}) => {
  const live = rows.filter((r) => r.status !== 'Cancelled');
  const withPo = rows.find(isPoGenerated) || null;

  const lines = live
    .map((r) => ({
      id: String(r._id),
      lineSeq: r.lineSeq ?? null,
      skuCode: r.skuCode,
      brand: r.brand ?? null,
      msilCode: r.msilCode ?? null,
      boxNo: r.boxNo ?? null,
      category: r.category ?? null,
      // What to pick. `pendingQty` is reported beside it, never added to it.
      quantity: eligibleQty(r),
      confirmedQty: qty(r.confirmedQty),
      pendingQty: qty(r.pendingQty),
      allocatedElsewhere: qty(r.confirmedQty) - eligibleQty(r),
      status: r.status,
      scheduledDate: r.scheduledDate ?? null,
    }))
    // A line whose whole confirmed quantity has already gone out under an
    // allocation batch has nothing left to pick here; one that was never
    // covered by stock at all has nothing to pick either.
    .filter((l) => l.quantity > 0)
    .sort((a, b) => (a.lineSeq ?? 0) - (b.lineSeq ?? 0));

  return {
    orderId: rows[0]?.orderId ?? null,
    poNumber: withPo?.poNumber ?? null,
    poGeneratedAt: withPo?.poGeneratedAt ?? null,
    poDate: withPo?.poDate ?? null,
    // The moment this projection was taken. A client that holds one can tell
    // whether it is looking at the booking as it is now.
    generatedAt: new Date().toISOString(),
    lineCount: lines.length,
    totalQuantity: lines.reduce((n, l) => n + l.quantity, 0),
    lines,
    /**
     * The indent is REPORTED, never picked. Stating it explicitly is what
     * stops "the picklist is missing 3 units" being read as a defect: those
     * units are waiting on stock, and the document says so in its own section.
     */
    excluded: {
      pendingIndentQty: indentQty ?? live.reduce((n, r) => n + qty(r.pendingQty), 0),
      cancelledLines: rows.length - live.length,
      dispatchedLines: live.filter((r) => DISPATCHED_STATUSES.includes(r.status)).length,
    },
  };
};

export default { buildPicklist, picklistBlockedBecause, eligibleQty };
