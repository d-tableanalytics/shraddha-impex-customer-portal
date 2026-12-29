/**
 * Sending a customer their delivery schedule.
 *
 * `deliveryScheduleMail.js` renders; this gathers and sends. Kept apart because
 * the renderer is pure and testable without a database, and because the gather
 * step is the half that has to know about two collections.
 *
 * ---------------------------------------------------------------------------
 * THE TRIGGER, AND WHY IT IS THE SAVE RATHER THAN THE ROW
 * ---------------------------------------------------------------------------
 *
 * One admin save produces one email. That is not a new rule — it is the one the
 * indent schedule was already built on, and the reasoning is written on the
 * screen that drives it:
 *
 *     "One save for the whole indent rather than a control per row. An admin
 *      scheduling against an inbound delivery sets several dates in one sitting,
 *      and saving each separately would send the customer an email per line for
 *      what was a single decision."
 *
 * So there is no debounce, no queue and no dedupe key: the natural unit of
 * "a decision" is the Save button, and an admin who saves twice has genuinely
 * decided twice. What each email CONTAINS is the customer's whole current
 * schedule across bookings and indents, so a second save re-states the complete
 * picture rather than sending a fragment.
 */

import Order, { LINE_ORDER } from '../models/Order.js';
import Reservation from '../models/Reservation.js';
import User from '../models/User.js';
import { sendEmail } from './mailer.js';
import { isEmailEnabled } from './emailConfig.js';
import { COMPANY_CC } from './mailRecipients.js';
import { creatorEmailsForOrder } from './bookingRecipients.js';
import { openIndentLinesFor } from './bookingJourney.js';
import { currentMsilCodes, resolveMsil } from './msilResolver.js';
import { buildDeliveryScheduleMail } from './deliveryScheduleMail.js';
import { termsFor } from './transactionTerms.js';
import {
  buildScheduleXlsx, buildSchedulePdf, scheduleTableHtml,
} from '../modules/orders/deliverySchedule.render.js';

/**
 * Statuses whose lines still have a delivery ahead of them.
 *
 * A cancelled or delivered line is history: it may still carry the date it was
 * once promised for, and including it would tell the customer to expect goods
 * they have already had, or that were called off.
 *
 * EXPORTED because it is also the answer to "which lines may be GIVEN a date",
 * and the two must be the same list. It was previously written out a third and
 * fourth time — inline in `scheduleBooking` and again in the screen that drives
 * it — so a status added to one and not the others would have produced lines
 * that could be scheduled but never appeared on a schedule.
 */
export const OPEN_BOOKING_STATUSES = ['Booked', 'PO Received', 'Ready for Dispatch'];
const OPEN_INDENT_STATUSES = ['Pending', 'Partially Confirmed', 'Reserved'];

/**
 * Every scheduled line this customer currently has, from both collections.
 *
 * @param {string|object} customerId
 * @returns {Promise<{indentLines: object[], bookingLines: object[]}>}
 */
export async function gatherSchedule(customerId) {
  const [bookings, indents] = await Promise.all([
    Order.find({
      user: customerId,
      scheduledDate: { $ne: null },
      status: { $in: OPEN_BOOKING_STATUSES },
    })
      .sort(LINE_ORDER)
      .lean(),
    Reservation.find({
      customerId,
      scheduledDate: { $ne: null },
      status: { $in: OPEN_INDENT_STATUSES },
    })
      .sort({ createdAt: 1, _id: 1 })
      .lean(),
  ]);

  return {
    // Mapped into the renderer's neutral shape here, so that file never has to
    // know which collection a line came from.
    bookingLines: bookings.map((o) => ({
      // '-' is the established "no PO yet" placeholder; it is not a reference.
      reference: o.poNumber && o.poNumber !== '-' ? o.poNumber : o.orderId,
      skuCode: o.skuCode,
      product: o.category || null,
      quantity: o.confirmedQty ?? o.requestedQty ?? 0,
      scheduledDate: o.scheduledDate,
      note: o.scheduleNote || null,
    })),
    indentLines: indents.map((r) => ({
      reference: r.indentNumber || r.reservationId || null,
      skuCode: r.skuCode,
      product: r.category || null,
      quantity: r.quantity ?? 0,
      scheduledDate: r.scheduledDate,
      note: r.scheduleNote || null,
    })),
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
 * ONE BOOKING'S SCHEDULE, AS A DOCUMENT
 *
 * Everything above answers "what has this CUSTOMER got coming", across every
 * booking and indent they hold. What follows answers a narrower question —
 * "what is the state of THIS purchase order" — because that is the question a
 * spreadsheet or a PDF has to answer to be filed against the PO it belongs to.
 *
 * The gather lives here rather than in the renderer so the renderer stays pure
 * and testable without a database, which is the same split deliveryScheduleMail
 * already uses and the reason it is worth keeping.
 * ────────────────────────────────────────────────────────────────────────────*/

/**
 * Statuses that mean the goods on a line have physically left.
 *
 * THERE IS NO PER-LINE DISPATCHED QUANTITY IN THIS SYSTEM. Dispatch is a
 * lifecycle STAGE — a line is 'Dispatched' or it is not.
 *
 * This list now decides one narrow thing: whether a line's `statusTimestamp`
 * may be read as an ACTUAL dispatch date. It used to drive the "Qty Dispatch"
 * column and the dispatch date column outright, which left both blank on every
 * purchase-order mail, because a PO is raised before anything ships.
 *
 * Both columns are now filled from the PURCHASE ORDER itself — the quantity it
 * commits and the date it is due out — and this list only says when the plan
 * can be replaced by what actually happened. See `qtyDispatched` and
 * `dispatchDate` below.
 *
 * 'Delivered' counts as dispatched. It is a LATER stage, not a different one,
 * and a delivered line that reported no dispatch date would read as an error.
 */
const DISPATCHED_STATUSES = ['Dispatched', 'Delivered'];

const esc = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/**
 * Does this customer's paperwork carry the Maruti (MSIL) part number?
 *
 * Deliberately NOT msilVisibility.msilAppliesTo(). That function answers a
 * different question — may this USER, who may be an admin or a salesperson,
 * SEE MSIL codes anywhere in the portal — and it says yes to every Sales and
 * inventory role. Asked of a customer's own document it would put a Maruti
 * column on a non-MSIL customer's schedule whenever the desk generated it,
 * which is the exact thing the requirement rules out.
 *
 * So the test is a property of the CUSTOMER and nothing else: their category,
 * or the explicit per-account override that already exists for an account that
 * trades MSIL parts without being filed under that category.
 */
export const showsMsilCode = (customer) =>
  customer?.customerCategory === 'MSIL' || customer?.showMsilCode === true;

/**
 * What to head the SKU column with.
 *
 * The reference document says "Koken Code" because Koken is what that customer
 * buys. The portal also carries BIX and IMADA, and heading an IMADA line "Koken
 * Code" is wrong in the particular way that makes a customer doubt the rest of
 * the sheet. A booking that spans brands gets the neutral heading rather than
 * having one of its brands speak for the others.
 */
const skuLabelFor = (rows) => {
  const brands = [...new Set(rows.map((r) => r.brand).filter(Boolean))];
  return brands.length === 1 ? `${brands[0]} Code` : 'SKU Code';
};

/**
 * Build the delivery-schedule document for one booking.
 *
 * @param {string} orderId   the booking id — every Order row sharing it is a line
 * @param {object} [options]
 * @param {object} [options.customer]  the User record, when the caller already
 *        has it. Saves a round trip; looked up here when it does not.
 * @param {object[]} [options.rows]    the Order rows, when the caller already
 *        holds them (raisePo does). Re-read here otherwise.
 * @returns {Promise<object|null>} the document, or null when the booking has no
 *          live lines at all — there is nothing to send a schedule for.
 */
export async function buildBookingScheduleDoc(orderId, { customer = null, rows = null } = {}) {
  const all = rows?.length
    ? rows
    : await Order.find({ orderId }).sort(LINE_ORDER).lean();

  // A cancelled line is not on the schedule: it was called off, and printing it
  // alongside live lines would have the customer expecting goods nobody is
  // sending. Everything else stays, INCLUDING delivered lines — a schedule that
  // dropped a line the moment it completed would stop reconciling against the
  // purchase order it belongs to.
  const lines = all.filter((r) => r.status !== 'Cancelled');

  /*
   * ── THE INDENT RAISED BY THE SAME CONFIRMATION ─────────────────────────────
   *
   * A confirmation produces up to two things: the units stock covered, which
   * become the order rows above, and the units it did not, which become
   * reservations under the booking's own indent number. The document used to
   * carry only the first, so a customer whose booking was half short filed a
   * PDF that silently omitted half of what they had ordered — and a customer
   * stock covered none of got a document with nothing on it at all.
   *
   * Read through `openIndentLinesFor`, the SAME relationship the sales desk and
   * every booking mail already use (`PI-` for `BO-`, open statuses only), so
   * the PDF cannot disagree with the screen about what is outstanding.
   *
   * THESE UNITS ARE NOT ON THE BOOKING LINES. A partly-covered SKU has its
   * confirmed quantity on an order row and its shortfall on a reservation, and
   * the two are different units — so listing both sections is a split, never a
   * duplicate. (`openIndentLinesFor` reads the LIVE reservation balance rather
   * than the row's frozen `pendingQty`, which is what keeps that true after
   * stock arrives and auto-books part of the indent.)
   */
  const indent = await openIndentLinesFor(orderId, { rows: all });
  const indentOpen = indent.lines || [];

  // Nothing booked AND nothing indented: there is no schedule to send. A
  // booking with only an indent still has one — that was the gap.
  if (!lines.length && !indentOpen.length) return null;

  const first = lines[0] || null;
  const ownerId = first?.user || indent.customerId || null;
  const owner = customer
    || (ownerId
      ? await User.findById(ownerId)
        .select('user company customerName email customerCategory showMsilCode bookingCcEmails preferences')
        .lean()
      : null);

  // Current MSIL codes for the booked lines. The indent lines already carry
  // theirs resolved — openIndentLinesFor does it. See utils/msilResolver.js.
  const msil = await currentMsilCodes(lines);

  const terms = termsFor({ orderId, poNumber: first?.poNumber });

  const docLines = lines.map((row, i) => {
    const qty = row.confirmedQty ?? row.requestedQty ?? 0;
    const hasDispatched = DISPATCHED_STATUSES.includes(row.status);
    return {
      // Renumbered densely from 1. `lineSeq` is deliberately sparse — a line
      // that became an indent leaves a gap in it — and a customer's document
      // reading 1, 2, 4 invites a question about a row that was never theirs.
      sr: i + 1,
      poNumber: terms.isPo ? row.poNumber : orderId,
      /*
       * The code the Inventory Master holds NOW, not the one stamped on the row
       * at booking time. This document is generated fresh each time it is sent,
       * and the Maruti part number is the field the customer reconciles their
       * own paperwork by — quoting a code the master has since changed is the
       * one error that makes them doubt the rest of the sheet. Documents
       * already sent are untouched; they are bytes that have left.
       */
      msilCode: resolveMsil(msil, row) || '',
      skuCode: row.skuCode,
      qty,
      // THE QUANTITY THIS PO COMMITS, not a running total of what has left the
      // building (changed 2026-11-23, at the client's request).
      //
      // This column is read as "how many are you sending me", and the mail it
      // appears in is the one raising the PO - at which moment nothing has
      // dispatched, so a column derived from the dispatch STAGE was blank on
      // every line of every purchase-order mail. A blank column on the document
      // a customer files their PO against reads as an omission.
      //
      // So it is now the confirmed quantity: the same figure as `qty`, which is
      // the honest answer at PO time, and the figure the customer is being
      // committed.
      qtyDispatched: qty,
      /*
       * THE DATE THE GOODS ARE DUE OUT - the PO's own dispatch date, which is
       * the PO day + 3 unless the desk picked one (see raisePo).
       *
       * This column used to print ONLY a real dispatch timestamp, so it was
       * empty on every purchase-order mail for the same reason Qty Dispatch
       * was: the PO is raised before anything moves. A customer reading the
       * schedule got a DISPATCH DATE column with nothing in it.
       *
       * Once a line HAS gone out, the actual timestamp replaces the plan. It is
       * the better fact, and a line that shipped early or late must not keep
       * showing the date it was promised for.
       *
       * `statusTimestamp` is only trusted on a line that reached a dispatched
       * stage. On any earlier stage it is the time that EARLIER stage was set,
       * which is not a dispatch date and must never print as one - that was the
       * original reason for the gate, and it still holds.
       */
      dispatchDate: (hasDispatched ? row.statusTimestamp : null)
        || row.scheduledDate
        || null,
      scheduledDate: row.scheduledDate || null,
    };
  });

  /**
   * The indent section's own lines, in the same neutral shape.
   *
   * NO DISPATCH COLUMNS. An indented unit has no stock behind it, so there is
   * nothing to dispatch and no date to dispatch it on; printing an empty Qty
   * Dispatch against it would read as an omission rather than as "not yet
   * ordered from the supplier". What it carries instead is the EXPECTED
   * AVAILABILITY DATE the desk has set (`scheduledDate` on the reservation,
   * which is the field Indent History edits) — the honest answer to the only
   * question the customer is asking about these lines.
   */
  const indentDocLines = indentOpen.map((l, i) => ({
    sr: i + 1,
    reference: l.reservationId || indent.indentNumber || '',
    msilCode: l.msilCode || '',
    skuCode: l.skuCode,
    productName: l.productName || '',
    qty: Number(l.quantity) || 0,
    status: l.status || 'Pending',
    expectedOn: l.supplyDate || null,
  }));

  const dated = docLines.map((l) => l.scheduledDate).filter(Boolean).map((d) => new Date(d));

  return {
    title: terms.isPo ? 'Purchase Order Delivery Schedule' : 'Booking Delivery Schedule',
    orderId,
    reference: terms.reference,
    referenceLabel: terms.referenceLabel,
    poDate: first?.poDate || first?.poGeneratedAt || null,
    /**
     * THE BOOKING-LEVEL DELIVERY SCHEDULE DATE, which is what the PO screen
     * collects and the mail headline quotes.
     *
     * The EARLIEST dated line, not the latest and not the first row's. Every
     * line may carry its own date once the desk has refined the schedule, and
     * of the several possible summaries the earliest is the only one that is
     * never a promise we have not made: it is the date from which the customer
     * starts seeing goods. The latest would read as the whole order's date and
     * overstate the wait; the first row's is an accident of ordering.
     */
    deliveryScheduleDate: dated.length ? new Date(Math.min(...dated)) : null,
    customer: {
      /*
       * CUSTOMER NAME AND COMPANY NAME ARE SEPARATE FACTS, and this document
       * now carries both rather than collapsing them into one line. They are
       * different on most accounts — "Sharma Traders" trading as part of a
       * group — and the old fallback chain printed whichever happened to be
       * filled in, so two documents for the same customer could be headed
       * differently depending on which field an admin had got to.
       *
       * `name` keeps the fallback chain so a LEGACY account with no
       * `customerName` still prints something; `company` is reported on its own
       * and left null when there is none, so the renderers can omit the row
       * rather than print an empty heading.
       */
      name: owner?.customerName || owner?.company || owner?.user || first?.company || 'Customer',
      company: owner?.company || first?.company || null,
      contact: owner?.user || null,
      email: owner?.email || first?.emailId || null,
      customerCategory: owner?.customerCategory || null,
    },
    showMsilCode: showsMsilCode(owner),
    skuLabel: skuLabelFor(lines),
    generatedAt: new Date(),
    lines: docLines,
    /** The pending indent raised by the same confirmation. May be empty. */
    indentNumber: indent.indentNumber || null,
    indentLines: indentDocLines,
    totals: {
      qty: docLines.reduce((n, l) => n + l.qty, 0),
      dispatched: docLines.reduce((n, l) => n + l.qtyDispatched, 0),
      /**
       * Reported SEPARATELY from `qty`, never folded into it.
       *
       * `qty` is the quantity the booking commits and is what the PO totals
       * against; adding units nobody has stock for would make the document's
       * own total disagree with the purchase order it is filed beside. The
       * indent section totals itself.
       */
      indentQty: indentDocLines.reduce((n, l) => n + l.qty, 0),
    },
  };
}

/**
 * The .xlsx and .pdf of a document, as nodemailer attachments.
 *
 * ONE FORMAT FAILING DOES NOT SINK THE MAIL — the same rule the weekly reports
 * apply. A PDF that will not draw is no reason to withhold the spreadsheet, and
 * neither is a reason to withhold the email itself, whose body already carries
 * the whole table.
 *
 * @returns {Promise<Array<{filename: string, content: Buffer, contentType: string}>>}
 */
export async function buildScheduleAttachments(doc) {
  if (!doc) return [];
  const out = [];
  for (const [format, build] of [['xlsx', buildScheduleXlsx], ['pdf', buildSchedulePdf]]) {
    try {
      const built = await build(doc);
      out.push({ filename: built.fileName, content: built.content, contentType: built.contentType });
    } catch (error) {
      console.error(`[DeliverySchedule] could not generate the ${format.toUpperCase()}:`, error.message);
    }
  }
  return out;
}

/**
 * The whole package for one booking: the table as HTML, and both attachments.
 *
 * The single call every mail path makes, so the body and the files can never be
 * built from two different reads of the booking.
 */
export async function buildScheduleMailParts(orderId, options = {}) {
  const doc = await buildBookingScheduleDoc(orderId, options);
  if (!doc) return { doc: null, tableHtml: '', attachments: [] };
  return {
    doc,
    tableHtml: scheduleTableHtml(doc),
    attachments: await buildScheduleAttachments(doc),
  };
}

/**
 * Send one customer their complete delivery schedule.
 *
 * Never throws and never rejects. The dates are already saved by the time this
 * runs — the callers write first and mail afterwards, so a mail failure cannot
 * lose a schedule that was already agreed with the customer.
 *
 * ---------------------------------------------------------------------------
 * `orderId` — WHEN THE SCHEDULE CHANGED ON A PARTICULAR BOOKING
 * ---------------------------------------------------------------------------
 *
 * Optional, and it adds rather than replaces. The email keeps the customer's
 * COMPLETE picture across bookings and indents, which is the whole reason this
 * function exists; naming a booking additionally attaches THAT booking's full
 * SKU table in the format the customer files purchase orders in, as a
 * spreadsheet, a PDF, and a table in the body.
 *
 * The indent path (reservations) passes nothing and is unchanged — an indent has
 * no purchase order to draw a PO document for, so there is nothing to attach.
 *
 * @param {object} customer  a User document or lean object, or an id
 * @param {object} [options]
 * @param {string} [options.orderId]  attach this booking's schedule document
 * @returns {Promise<{sent: boolean, total: number, attachments?: number, reason?: string}>}
 */
export async function sendDeliverySchedule(customer, { orderId = null } = {}) {
  try {
    const record =
      customer && typeof customer === 'object' && customer.email
        ? customer
        : await User.findById(customer?._id ?? customer)
          .select('user company customerName email customerCategory showMsilCode bookingCcEmails')
          .lean();

    if (!record?.email) return { sent: false, total: 0, reason: 'no email on file' };

    const { indentLines, bookingLines } = await gatherSchedule(record._id);
    const mail = buildDeliveryScheduleMail({
      customer: { name: record.user || record.customerName, company: record.company, email: record.email },
      indentLines,
      bookingLines,
    });

    // Nothing dated. Clearing the last date is a legitimate outcome and must not
    // send a table of nothing.
    if (!mail) return { sent: false, total: 0, reason: 'nothing scheduled' };

    // Switched off in Admin → Email Settings: report it as not sent, before
    // any attachment is rendered for it.
    if (!(await isEmailEnabled('schedule.updated'))) {
      return { sent: false, total: mail.total, reason: 'switched off in Email Settings' };
    }

    /*
     * The booking that triggered this, in full.
     *
     * The section above is a summary across everything the customer holds — SKU,
     * quantity, date — and is the only place this mail gives a line's expected
     * date. This is the purchase order itself: every line, its quantity and what
     * has been dispatched, in the layout the customer files POs in. Both belong
     * in the same email; sending the summary and making them ask for the detail
     * is what the attachments exist to avoid.
     */
    let html = mail.html;
    let attachments = [];
    if (orderId) {
      const parts = await buildScheduleMailParts(orderId, { customer: record });
      if (parts.doc) {
        attachments = parts.attachments;
        html += [
          '<!--email-details-->',
          `<h3 style="font-family:Arial,sans-serif;font-size:15px;margin:22px 0 6px;">`
          + `${esc(parts.doc.referenceLabel)} ${esc(parts.doc.reference)} — full schedule</h3>`,
          parts.tableHtml,
          attachments.length
            ? `<p style="margin-top:10px;color:#555;font-size:13px;">Attached: `
              + `${attachments.map((a) => esc(a.filename)).join(' and ')}.</p>`
            : '',
          '<!--/email-details-->',
        ].join('');
      }
    }

    // When the mail is about one booking, the staff member who placed it (if
    // the desk did) is copied, as on every other mail in that booking's life.
    const creatorCc = orderId ? await creatorEmailsForOrder(orderId) : [];
    await sendEmail(record.email, mail.subject, html, {
      cc: [...(record.bookingCcEmails || []), ...COMPANY_CC, ...creatorCc],
      ...(attachments.length ? { attachments } : {}),
      emailKey: 'schedule.updated',
      context: {
        customerName: record.user || record.customerName || record.company || 'Customer',
        customerEmail: record.email,
        company: record.company || '',
        orderId: orderId || '',
      },
    });
    return { sent: true, total: mail.total, attachments: attachments.length };
  } catch (err) {
    console.error('[DeliverySchedule] email failed:', err.message);
    return { sent: false, total: 0, reason: err.message };
  }
}

export default {
  gatherSchedule,
  sendDeliverySchedule,
  buildBookingScheduleDoc,
  buildScheduleAttachments,
  buildScheduleMailParts,
};
