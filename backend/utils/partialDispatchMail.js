/**
 * The Tata PARTIAL DISPATCH email — one mail to the customer each time one of
 * their booking's partial picklists is moved to Dispatched.
 *
 * Sent by notifyPartialDispatch (modules/sales/partialPicklist.service.js),
 * which guarantees it runs once per partial dispatch; this module's job is only
 * to say the right thing and to report honestly whether it went. It follows the
 * booking status mail (bookingStatusMail.js) in everything but content: the
 * same shell (mailer.js), the same recipients — the customer's registered
 * address, copied to their own Cc list, the company addresses and the staff
 * member who placed the booking for them (bookingRecipients.js) — the same
 * respect for a customer who has switched email notifications off, and the same
 * "never throws" contract.
 *
 * Its table lists ONLY the SKUs on this partial dispatch; the fulfilment box
 * under it speaks for the WHOLE booking. Every figure is worked out by the
 * caller from the booking as it stands after this dispatch, with the same
 * helper the Sales Desk drawer uses (lineBreakdown), so the mail and the
 * screen cannot disagree.
 */

import { sendEmail } from './mailer.js';
import { isEmailEnabled } from './emailConfig.js';
import { bookingCc } from './bookingRecipients.js';
import { esc, customerBlock } from './indentMail.js';
import { termsFor } from './transactionTerms.js';
import { BUSINESS_TIME_ZONE } from './businessDay.js';

// The table styles of the booking status mail, so the two read alike.
const CELL = 'padding: 7px 12px; border-bottom: 1px solid #eee; font-size: 13px;';
const HEAD = 'padding: 7px 12px; background: #f4f6f8; color: #555; text-align: left; '
  + 'font-size: 12px; text-transform: uppercase; border-bottom: 2px solid #e3e7eb;';
const FACT_LABEL = 'padding: 2px 14px 2px 0; color: #5a7ca8; white-space: nowrap;';
const FACT_VALUE = 'padding: 2px 0;';

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** When the goods went out — a moment, shown in India's time wherever the server runs. */
export const fmtDispatchedAt = (d) => {
  const date = d ? new Date(d) : new Date();
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('en-IN', {
    timeZone: BUSINESS_TIME_ZONE,
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true,
  });
};

/** The headline box: the PO the customer quotes, then this dispatch's own facts. */
const headlineBox = ({ terms, orderId, number, reference, dispatchedAt }) => `
  <div style="margin: 18px 0; padding: 14px 18px; background: #f0f6ff; border: 1px solid #cfe0f7; border-radius: 4px;">
    <div style="font-size: 11px; color: #5a7ca8; text-transform: uppercase; letter-spacing: 0.5px;">${esc(terms.referenceLabel)}</div>
    <div style="font-size: 22px; font-weight: bold; color: #1a5b9e; font-family: monospace; margin-top: 2px;">${esc(terms.reference)}</div>
    <table style="border-collapse: collapse; margin-top: 10px; font-size: 13px; color: #1a5b9e;">
      <tr>
        <td style="${FACT_LABEL}">Partial dispatch</td>
        <td style="${FACT_VALUE}"><strong style="font-family: monospace;">${esc(reference || '—')}</strong> (Partial Dispatch ${esc(number ?? '—')})</td>
      </tr>
      ${terms.isPo ? `
      <tr>
        <td style="${FACT_LABEL}">Original booking</td>
        <td style="${FACT_VALUE}"><strong style="font-family: monospace;">${esc(orderId)}</strong></td>
      </tr>` : ''}
      <tr>
        <td style="${FACT_LABEL}">Dispatched on</td>
        <td style="${FACT_VALUE}"><strong>${esc(fmtDispatchedAt(dispatchedAt))}</strong></td>
      </tr>
      <tr>
        <td style="${FACT_LABEL}">Status</td>
        <td style="${FACT_VALUE}"><strong style="text-transform: uppercase; letter-spacing: 0.4px;">Dispatched</strong></td>
      </tr>
    </table>
  </div>`;

/** The SKUs on THIS dispatch, each with where its whole booked line now stands. */
const itemsTable = (items, units) => {
  const num = `${CELL} text-align: right;`;
  const rows = items.map((i) => `
    <tr>
      <td style="${CELL}">${esc(i.productName || '—')}</td>
      <td style="${CELL}"><strong>${esc(i.skuCode)}</strong></td>
      <td style="${num}">${n(i.bookedQty)}</td>
      <td style="${num} font-weight: bold; color: #1a5b9e;">${n(i.dispatchQty)}</td>
      <td style="${num}">${n(i.dispatchedQty)}</td>
      <td style="${num} font-weight: bold;">${n(i.remainingQty)}</td>
    </tr>`).join('');

  return `
    <table style="border-collapse: collapse; margin: 0 0 8px; width: 100%;">
      <thead>
        <tr>
          <th style="${HEAD}">Product Name</th>
          <th style="${HEAD}">SKU</th>
          <th style="${HEAD} text-align: right;">Original Booked Qty</th>
          <th style="${HEAD} text-align: right;">Current Dispatch Qty</th>
          <th style="${HEAD} text-align: right;">Total Dispatched Qty</th>
          <th style="${HEAD} text-align: right;">Remaining Qty</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
      <tfoot>
        <tr>
          <td colspan="3" style="${CELL} border-bottom: none; text-align: right; font-weight: bold;">Total dispatched in this batch</td>
          <td style="${CELL} border-bottom: none; text-align: right; font-weight: bold; color: #1a5b9e;">${units}</td>
          <td colspan="2" style="${CELL} border-bottom: none;"></td>
        </tr>
      </tfoot>
    </table>`;
};

/** Where the WHOLE booking stands now, every SKU included. */
const fulfilmentBox = ({ fulfilment, terms }) => {
  const done = Boolean(fulfilment.complete);
  const remaining = n(fulfilment.remainingQty);
  return `
    <div style="margin: 16px 0; padding: 12px 16px; background: ${done ? '#f6faf7' : '#fff7ed'}; border-left: 4px solid ${done ? '#1a7f37' : '#b54708'}; font-size: 14px;">
      <div style="font-size: 11px; color: #555; text-transform: uppercase; letter-spacing: 0.5px;">Overall ${esc(terms.nounLower)} fulfilment</div>
      <div style="margin-top: 4px; font-size: 15px; font-weight: bold; color: ${done ? '#1a7f37' : '#b54708'};">
        ${done ? 'Fully dispatched' : 'Partially dispatched'}
      </div>
      <div style="margin-top: 4px;">
        <strong>${n(fulfilment.dispatchedQty)}</strong> of <strong>${n(fulfilment.bookedQty)}</strong> unit(s) dispatched
        &nbsp;·&nbsp; <strong>${remaining}</strong> remaining.
      </div>
      <div style="margin-top: 4px; font-size: 13px; color: #555;">
        ${done
          ? `Every unit has now gone out, and your ${esc(terms.nounLower)} is marked Dispatched.`
          : `The remaining ${remaining} unit(s) will follow in later dispatches.`}
      </div>
    </div>`;
};

/**
 * Subject and body for one partial dispatch. Pure — no database, no sending —
 * so the wording can be checked on its own.
 *
 * @param {object}   args
 * @param {object}   args.customer      The booking's customer (User, lean).
 * @param {string}   args.orderId       The original booking, BO-YYYY-######.
 * @param {string}  [args.poNumber]     Its PO number.
 * @param {number}   args.number        "Partial Dispatch N".
 * @param {string}   args.reference     BO-YYYY-######-PDN.
 * @param {Date}     args.dispatchedAt  When it was marked Dispatched.
 * @param {object[]} args.items         The SKUs on THIS dispatch only:
 *        { productName, skuCode, bookedQty, dispatchQty, dispatchedQty, remainingQty }.
 * @param {object}   args.fulfilment    The whole booking:
 *        { bookedQty, dispatchedQty, remainingQty, complete }.
 */
export const buildPartialDispatchMail = ({
  customer, orderId, poNumber, number, reference, dispatchedAt, items = [], fulfilment = {},
}) => {
  const terms = termsFor({ orderId, poNumber });
  const units = items.reduce((t, i) => t + n(i.dispatchQty), 0);
  const name = customer?.user || customer?.name || customer?.company || 'Customer';
  const done = Boolean(fulfilment.complete);

  const subject = done
    ? `Your ${terms.noun} #${terms.reference} has been fully Dispatched (Partial Dispatch ${number})`
    : `Your ${terms.noun} #${terms.reference}: Partial Dispatch ${number} has been Dispatched`;

  const body = `
    <p>Hi ${esc(name)},</p>
    <p>${done ? 'The final part' : 'Part'} of your ${esc(terms.nounLower)} has been dispatched:
       <strong>Partial Dispatch ${esc(number)}</strong>, ${units} unit(s).</p>

    <!--email-details-->${headlineBox({ terms, orderId, number, reference, dispatchedAt })}
    ${customerBlock(customer)}

    <h4 style="margin: 22px 0 6px; font-size: 12px; color: #5a7ca8; text-transform: uppercase; letter-spacing: 0.5px;">
      In this dispatch
    </h4>
    ${itemsTable(items, units)}

    ${fulfilmentBox({ fulfilment, terms })}<!--/email-details-->

    <p style="font-size: 13px; color: #666;">
      You can follow this ${esc(terms.nounLower)}'s full timeline at any time from
      <strong>${esc(terms.historyScreen)}</strong> in the ${esc(terms.portal)}.
    </p>
    <p>Thank you for your business.</p>`;

  return { subject, body, units };
};

/**
 * Send one partial dispatch's email to the customer.
 *
 * @param {object}   args       Everything buildPartialDispatchMail takes, plus:
 * @param {object[]} [args.rows] The booking's Order rows, for the Cc of the staff
 *        member who placed it on the customer's behalf.
 * @returns {Promise<{state: 'sent'|'failed'|'skipped', recipient?, cc?, subject, error?, reason?}>}
 *          Always resolves; the caller records the state on the batch.
 */
export const sendPartialDispatchMail = async ({ rows = [], ...facts }) => {
  const { customer } = facts;
  const mail = buildPartialDispatchMail(facts);

  if (!customer?.email) {
    return { state: 'skipped', subject: mail.subject, reason: 'No email address on the customer account.' };
  }
  if (customer?.preferences?.emailNotifications === false) {
    return {
      state: 'skipped', recipient: customer.email, subject: mail.subject,
      reason: 'Email notifications are switched off for this account.',
    };
  }

  if (!(await isEmailEnabled('dispatch.partial'))) {
    return {
      state: 'skipped', recipient: customer.email, subject: mail.subject,
      reason: 'This email is switched off in Email Settings.',
    };
  }

  const cc = bookingCc(customer, rows);

  // sendEmail already swallows SMTP errors and returns false; the catch is for
  // whatever it cannot. Either way the caller gets a verdict, never an exception.
  let error = null;
  const ok = await sendEmail(customer.email, mail.subject, mail.body, {
    cc,
    emailKey: 'dispatch.partial',
    context: {
      customerName: customer?.user || customer?.name || customer?.company || 'Customer',
      customerEmail: customer.email,
      company: customer?.company || '',
      orderId: facts.orderId,
      poNumber: facts.poNumber || '',
    },
  }).catch((e) => {
    error = e?.message || String(e);
    return false;
  });

  if (!ok) {
    return {
      state: 'failed', recipient: customer.email, cc, subject: mail.subject,
      error: error || 'The mail server rejected the message or is unreachable.',
    };
  }
  return { state: 'sent', recipient: customer.email, cc, subject: mail.subject };
};

export default { buildPartialDispatchMail, sendPartialDispatchMail, fmtDispatchedAt };
