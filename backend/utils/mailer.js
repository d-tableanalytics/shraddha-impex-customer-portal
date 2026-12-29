import nodemailer from 'nodemailer';
import dotenv from 'dotenv';
dotenv.config();

import { isBlockedRecipient, stripBlocked, COMPANY_CC } from './mailRecipients.js';
import { resolveEmail, wrapInShell, fromLine, DEFAULT_SHELL } from './emailConfig.js';
import { stripDetailMarkers } from './emailDetails.js';

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.ethereal.email',
  port: process.env.SMTP_PORT || 587,
  secure: false,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});


/**
 * @param {string}   to        Primary recipient.
 * @param {string}   subject
 * @param {string}   htmlBody  Inner HTML — wrapped in the standard shell below.
 * @param {object}  [options]
 * @param {string[]} [options.cc]  Extra addresses to copy (e.g. a user's bookingCcEmails).
 * @param {Array}   [options.attachments]  nodemailer attachments —
 *        `[{ filename, content: Buffer, contentType }]`. Used by the scheduled
 *        reports, which are only useful with their spreadsheet attached.
 * @param {boolean} [options.throwOnError]  Reject instead of resolving false.
 *        The notification paths want a failed mail to be a logged non-event —
 *        a booking must not fail because its confirmation bounced. A SCHEDULED
 *        REPORT is the opposite case: delivery is the entire job, so its caller
 *        needs the error itself to decide whether to retry and what to record.
 * @param {string}  [options.emailKey]  Which email this is (utils/emailCatalog.js).
 *        Admin → Email Settings applies to it: on/off, subject and body
 *        overrides, company Cc and extra Cc. Without a key, or with nothing
 *        configured, the mail goes out exactly as built here.
 * @param {object}  [options.context]  Values for the template's placeholders.
 * @param {boolean} [options.ignoreDisabled]  Send even if switched off (test sends).
 */
// The shell around every notification. Named for the PORTAL, not for one of
// the things it carries: the same portal handles bookings, purchase orders and
// indents, and signing a purchase-order mail as the "Booking Portal" is what
// made those mails read as being about something else.
export const sendEmail = async (to, rawSubject, rawHtmlBody, options = {}) => {
  /*
   * Admin → Email Settings. Resolved FIRST so a switched-off email stops here,
   * and so the subject/body below are the ones actually sent. With no key or
   * nothing configured this returns the inputs unchanged; it never throws.
   */
  let resolved;
  try {
    resolved = await resolveEmail({
      key: options.emailKey || null, subject: rawSubject, html: rawHtmlBody, context: options.context || {},
    });
  } catch (err) {
    console.error('[Mailer] Email settings could not be applied — sending the default:', err.message);
    resolved = {
      skip: null, subject: rawSubject, html: stripDetailMarkers(rawHtmlBody), includeCompanyCc: true, extraCc: [],
      shell: DEFAULT_SHELL, senderName: null,
    };
  }
  if (resolved.skip && !options.ignoreDisabled) {
    console.info(`[Mailer] Not sent — ${resolved.skip} (${options.emailKey}). To: ${to}`);
    return false;
  }
  const subject = resolved.subject;
  const htmlBody = resolved.html;

  // Last line of defence for the blocklist: every notification in the app goes
  // through here, so filtering at this point covers call paths that assemble
  // their recipients from a customer record without consulting mailRecipients.
  if (isBlockedRecipient(to)) {
    console.warn(`[Mailer] Skipped — "${to}" is a blocked recipient. Subject: ${subject}`);
    return false;
  }

  // Normalised once. An absent list and an empty list behave identically
  // everywhere below, so no call site has to care which it passed.
  const attachments = Array.isArray(options.attachments) ? options.attachments : [];

  // Per-email recipient settings: the company Cc can be dropped from one email,
  // and extra addresses copied on it. Both still pass the blocklist below.
  const companyCc = new Set(COMPANY_CC.map((a) => String(a).trim().toLowerCase()));
  const requestedCc = Array.isArray(options.cc) ? options.cc : options.cc ? [options.cc] : [];
  const ccInput = [
    ...(resolved.includeCompanyCc
      ? requestedCc
      : requestedCc.filter((a) => !companyCc.has(String(a).trim().toLowerCase()))),
    ...resolved.extraCc,
  ];

  // Accept a single string or an array; drop blanks and de-duplicate against `to`.
  const cc = [...new Set(
    stripBlocked(ccInput)
      .map((a) => String(a).trim())
      .filter(Boolean)
      .filter((a) => a.toLowerCase() !== String(to).trim().toLowerCase())
  )];

  if (!process.env.SMTP_HOST || process.env.SMTP_HOST === 'smtp.example.com') {
    // A MISSING SMTP_HOST IS NOT A DEV SETTING. Falling back here silently
    // returned true, so an app started without its .env — from the repo root,
    // say, where dotenv finds nothing — reported every notification as
    // delivered while sending none. Say so unmistakably.
    if (!process.env.SMTP_HOST) {
      console.error(
        '[Mailer] SMTP_HOST IS NOT SET — NO MAIL IS BEING SENT. If this is not a '
        + `dev machine the process was started without its .env (cwd: ${process.cwd()}). `
        + `Intended recipient: ${to}`,
      );
    }
    console.log(`\n=== [DEV MAIL SIMULATOR] ===`);
    console.log(`To: ${to}`);
    if (cc.length) console.log(`Cc: ${cc.join(', ')}`);
    console.log(`Subject: ${subject}`);
    if (attachments.length) {
      // Named and sized rather than dumped: a report attachment is megabytes of
      // binary, and printing it would bury the message it belongs to.
      console.log(`Attachments: ${attachments
        .map((a) => `${a.filename} (${Math.round((a.content?.length ?? 0) / 1024)} KB)`)
        .join(', ')}`);
    }
    console.log(`Body: \n${htmlBody}`);
    console.log(`============================\n`);
    return true;
  }

  try {
    const info = await transporter.sendMail({
      // The address is always EMAIL_FROM; Email Settings can change only the name.
      from: fromLine(resolved.senderName),
      to,
      ...(cc.length ? { cc } : {}),
      ...(attachments.length ? { attachments } : {}),
      subject,
      // The header and footer come from Email Settings; unset, they are the
      // portal's standard ones, so the markup is unchanged.
      html: wrapInShell(htmlBody, resolved.shell),
    });
    
    console.log(`[Mailer] Message sent to ${to}: ${info.messageId}`);
    return true;
  } catch (error) {
    console.error(`[Mailer] Failed to send email to ${to}:`, error);
    // Opt-in, so every existing caller keeps the "log it and carry on" contract
    // it was written against.
    if (options.throwOnError) throw error;
    return false;
  }
};
