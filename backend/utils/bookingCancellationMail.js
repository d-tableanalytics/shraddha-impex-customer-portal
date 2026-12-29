/**
 * The booking cancellation / expiry email — one mail per ending, whatever closed
 * the booking: a staff member cancelling it, the 7-day no-PO job releasing its
 * stock, or that same job closing an indent-only booking that held no stock at
 * all. All three are "this booking is over" to the customer, and are worded
 * from the same template so the three paths cannot drift into saying it three
 * different ways.
 *
 * Never throws, for the same reason sendBookingStatusMail never does: the
 * cancellation or expiry itself is already committed by the time this runs,
 * and a mail server being unreachable must not be allowed to look like the
 * booking is still open. The caller gets a verdict back, logged the same way a
 * failed status mail is, so it is visible rather than merely swallowed.
 *
 * DUPLICATE SENDS. This module sends unconditionally when asked — the
 * single-send guarantee is each caller's own, the same way it already is for
 * the write that ends the booking: `cancelBooking` only reaches here when its
 * transaction actually released something (a second request against an
 * already-cancelled booking returns 409 first), and the settlement job only
 * reaches here when `settleBooking`/`closeBookingIndent` actually closed
 * something on this run (a second run finds nothing left to close). No new
 * idempotency key is introduced because the existing one is already sufficient
 * and already proven in po-expiry-standalone.test.js ("closed and announced
 * once").
 */

import { sendEmail } from './mailer.js';
import { isEmailEnabled } from './emailConfig.js';
import { esc, customerBlock } from './indentMail.js';
import { COMPANY_CC } from './mailRecipients.js';
import { bookingCc } from './bookingRecipients.js';

const CELL = 'padding: 7px 12px; border-bottom: 1px solid #eee; font-size: 13px;';
const HEAD = 'padding: 7px 12px; background: #f4f6f8; color: #555; text-align: left; '
  + 'font-size: 12px; text-transform: uppercase; border-bottom: 2px solid #e3e7eb;';

const fmtWhen = (d) => {
  const date = d ? new Date(d) : new Date();
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true,
  });
};

const linesTable = (lines = []) => {
  if (!lines.length) return '';
  const rows = lines.map((l) => `
    <tr>
      <td style="${CELL}"><strong>${esc(l.skuCode)}</strong></td>
      <td style="${CELL} text-align: right;">${l.quantity} pcs</td>
    </tr>`).join('');

  return `
    <table style="border-collapse: collapse; margin: 16px 0; width: 100%;">
      <thead>
        <tr>
          <th style="${HEAD}">SKU / Material</th>
          <th style="${HEAD} text-align: right;">${esc('Quantity')}</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
};

/**
 * Build the subject and body for a booking's end.
 *
 * @param {object}  args
 * @param {object}  args.customer
 * @param {string}  args.orderId         The booking reference quoted throughout.
 * @param {'Cancelled'|'Expired'} args.status
 * @param {string} [args.reason]         Plain-language reason shown to the customer.
 * @param {boolean} [args.automatic]     True for a system-driven ending, false for a person's action.
 * @param {object[]} [args.lines]        [{ skuCode, quantity }], the units affected.
 * @param {boolean} [args.stockReturned] Whether reserved stock went back to available (false for an
 *                                       indent-only booking, which never held any).
 * @param {Date}   [args.endedAt]
 */
export const buildCancellationMail = ({
  customer, orderId, status, reason, automatic = false, lines = [], stockReturned = true, endedAt = new Date(),
}) => {
  const name = customer?.user || customer?.name || customer?.company || 'Customer';
  const verb = status === 'Expired' ? 'expired' : (automatic ? 'automatically cancelled' : 'cancelled');
  const subject = `Booking ${orderId} ${status === 'Expired' ? 'Expired' : 'Cancelled'}`;

  const body = `
    <p>Hi ${esc(name)},</p>
    <p>Your booking <strong>${esc(orderId)}</strong> has been <strong>${esc(verb)}</strong>${reason ? ` — ${esc(reason)}` : ''}.</p>

    <!--email-details--><div style="margin: 18px 0; padding: 14px 18px; background: #fdf3f1; border: 1px solid #f0d2cb; border-radius: 4px;">
      <div style="font-size: 11px; color: #a85a45; text-transform: uppercase; letter-spacing: 0.5px;">Booking Reference</div>
      <div style="font-size: 22px; font-weight: bold; color: #9e3b1a; font-family: monospace; margin-top: 2px;">${esc(orderId)}</div>
      <div style="margin-top: 10px; font-size: 13px; color: #9e3b1a;">
        Status: <strong style="text-transform: uppercase; letter-spacing: 0.4px;">${esc(status)}</strong>
      </div>
      <div style="margin-top: 4px; font-size: 12px; color: #a85a45;">Updated on: <strong>${esc(fmtWhen(endedAt))}</strong></div>
    </div>

    ${customerBlock(customer)}
    ${linesTable(lines)}

    <p>${stockReturned
      ? 'The reserved quantities have been returned to available stock. You are welcome to place a fresh booking for anything you still need.'
      : 'No stock had yet been reserved against this booking, so none was affected.'}</p><!--/email-details-->
    <p>Thank you.</p>`;

  return { subject, body };
};

/**
 * Send the cancellation / expiry email to the customer.
 *
 * @returns {{state: 'sent'|'failed'|'skipped', recipient, cc, subject, error, reason}}
 *          Same shape sendBookingStatusMail returns, so a caller already
 *          logging that shape against a timeline event can log this one too.
 */
export const sendBookingCancellationMail = async ({
  customer, orderId, status, reason, automatic = false, lines = [], stockReturned = true, endedAt = new Date(),
  extraCc = [],
}) => {
  const mail = buildCancellationMail({
    customer, orderId, status, reason, automatic, lines, stockReturned, endedAt,
  });

  // Admin → Email Settings: switched off means nobody is mailed, the staff
  // member included — that is what "off" means to the person who turned it off.
  const emailKey = status === 'Expired' ? 'booking.expired' : 'booking.cancelled';
  if (!(await isEmailEnabled(emailKey))) {
    const reason = 'This email is switched off in Email Settings.';
    console.info(`[Booking ${status}] ${orderId}: not mailed — ${reason}`);
    return { state: 'skipped', recipient: customer?.email || null, subject: mail.subject, reason };
  }

  const skipReason = !customer?.email
    ? 'No email address on the customer account.'
    : customer?.preferences?.emailNotifications === false
      ? 'Email notifications are switched off for this account.'
      : null;

  let to;
  let cc;
  if (skipReason) {
    console.warn(`[Booking ${status}] ${orderId}: customer not mailed — ${skipReason}`);
    /*
     * The responsible staff member is still told. A customer's own opt-out (or
     * missing address) is theirs; it does not decide whether the person who
     * placed the booking for them learns it ended. Their Cc list is left out
     * with them — it is part of the customer's mail, not the desk's.
     */
    if (!extraCc.length) {
      return { state: 'skipped', recipient: customer?.email || null, subject: mail.subject, reason: skipReason };
    }
    [to] = extraCc;
    cc = [...extraCc.slice(1), ...COMPANY_CC];
  } else {
    // Same assembly as every other booking mail: the customer's own Cc list,
    // the company mailbox, and the staff member who acted for them, if any —
    // passed in by the caller because who that is differs by path (an Order's
    // createdByEmail stamp vs. a Reservation's reservedBy).
    to = customer.email;
    cc = bookingCc(customer, [], extraCc);
  }

  const body = skipReason
    ? `<p style="padding: 8px 12px; background: #f4f6f8; font-size: 12px; color: #555;">
        You are receiving this as the person who placed this booking for the customer.
        The customer was not emailed: ${esc(skipReason)}</p>${mail.body}`
    : mail.body;

  let error = null;
  const ok = await sendEmail(to, mail.subject, body, {
    cc,
    emailKey,
    context: {
      customerName: customer?.user || customer?.name || customer?.company || 'Customer',
      customerEmail: customer?.email || '',
      company: customer?.company || '',
      orderId,
      reason: reason || '',
    },
  }).catch((e) => {
    error = e?.message || String(e);
    return false;
  });

  if (!ok) {
    console.error(
      `[Booking ${status}] ${orderId}: mail FAILED for ${to}. `
      + `The booking is ${status.toLowerCase()} but the recipient has NOT been told.`,
    );
    return {
      state: 'failed',
      recipient: to,
      cc,
      subject: mail.subject,
      error: error || 'The mail server rejected the message or is unreachable.',
    };
  }

  return { state: 'sent', recipient: to, cc, subject: mail.subject, ...(skipReason ? { customerSkipped: skipReason } : {}) };
};

export default { buildCancellationMail, sendBookingCancellationMail };
