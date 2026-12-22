const list = (raw) =>
  String(raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * Addresses that must never receive portal mail, whatever a customer record,
 * spreadsheet import or .env says. These two arrived through the 'Booking CC
 * Emails' column of the migration sheet and were being copied on live customer
 * mail; deleting them from the database alone is not enough, because the next
 * re-import of the same sheet puts them straight back.
 *
 * Add to the list via BLOCKED_EMAILS in .env (comma-separated).
 */
export const BLOCKED_RECIPIENTS = new Set(
  [
    'pankajkannavedia@dtableanalytics.com',
    'krishnapawar@dtableanalytics.com',
    ...list(process.env.BLOCKED_EMAILS),
  ].map((a) => a.toLowerCase()),
);

/** True when the address is on the blocklist. Case- and space-insensitive. */
export const isBlockedRecipient = (address) =>
  BLOCKED_RECIPIENTS.has(String(address ?? '').trim().toLowerCase());

/** Drops every blocked address from a list of recipients. */
export const stripBlocked = (addresses = []) =>
  (Array.isArray(addresses) ? addresses : [addresses]).filter((a) => !isBlockedRecipient(a));

/** Drops repeats, comparing addresses case-insensitively. */
const dedupe = (addresses) => {
  const seen = new Set();
  return addresses.filter((a) => {
    const key = String(a).trim().toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * The company's own booking mailbox, so Shraddha Impex keeps a record of every
 * confirmation and PO.
 *
 * Override via BOOKING_CC_EMAILS in .env (comma-separated) to change or add
 * addresses without touching code. Set it to an empty string to disable.
 */
const COMPANY_MAILBOX = list(process.env.BOOKING_CC_EMAILS ?? 'Contact@shraddhaimpex.net');

/**
 * Addresses copied on EVERY customer-facing mail, whatever else is configured.
 *
 * Kept apart from COMPANY_MAILBOX rather than merged into its default, because
 * that default disappears the moment BOOKING_CC_EMAILS is set — so an
 * environment that overrides the company mailbox would silently stop copying
 * these too. "Every mail to a customer" has to survive that.
 *
 * Override via ALWAYS_CC_EMAILS in .env (comma-separated); set it to an empty
 * string to disable.
 */
const ALWAYS_CC = list(process.env.ALWAYS_CC_EMAILS ?? 'kinjal@shraddhaimpex.net');

/**
 * Everything copied on customer-facing booking mail. The mailer de-duplicates
 * this against the To: address and drops blocked entries again, so a customer
 * who is also on one of these lists is not copied on their own mail.
 */
export const COMPANY_CC = stripBlocked(dedupe([...COMPANY_MAILBOX, ...ALWAYS_CC]));

/**
 * The Support Team mailbox.
 *
 * Support is a RECIPIENT in its own right, not a Cc on the customer's mail.
 * Cc'ing worked while the only notification was a booking confirmation, but an
 * indent raised with no booking, and material inwarded against an indent, are
 * events support has to act on — and a Cc line on a mail addressed to somebody
 * else is filtered away by every rule anyone has ever written. Sending support
 * its own copy is also what lets the two bodies differ where they must: the
 * customer is told "your indent", support is told which customer it belongs to.
 *
 * Override via SUPPORT_TEAM_EMAILS in .env (comma-separated). It falls back to
 * the company mailbox so an environment that has not been given the new
 * variable still reaches a real person rather than silently nobody.
 *
 * The fallback is COMPANY_MAILBOX, NOT COMPANY_CC. Support mail is internal and
 * is not mail to a customer, so the always-copy addresses above do not belong
 * on it — falling back to COMPANY_CC would quietly enrol every one of them as a
 * support recipient.
 */
export const SUPPORT_TEAM = stripBlocked(
  process.env.SUPPORT_TEAM_EMAILS !== undefined
    ? list(process.env.SUPPORT_TEAM_EMAILS)
    : [...COMPANY_MAILBOX],
);

/**
 * Support's To: address plus any others to copy. Returns null when no support
 * address is configured at all, so callers can skip the send rather than post
 * a mail to an empty recipient list.
 */
export const supportRecipients = () => {
  if (SUPPORT_TEAM.length === 0) return null;
  const [to, ...cc] = SUPPORT_TEAM;
  return { to, cc };
};

/*
 * ── Admin → Email Settings overrides ────────────────────────────────────────
 *
 * The lists above are what .env (or the code default) says, and they stay the
 * DEFAULT. An administrator can replace them from Email Settings; the override
 * is applied IN PLACE — the same array and Set objects are refilled — because
 * every caller spreads `COMPANY_CC` or calls `supportRecipients()` at send
 * time, so refilling them reaches every email without touching those callers.
 *
 * The blocklist only ever GROWS from the screen: the .env/code entries are a
 * floor, kept on every apply, so nobody can unblock them from the UI.
 */
const ENV_SUPPORT_DEFINED = process.env.SUPPORT_TEAM_EMAILS !== undefined;
const BLOCKED_FLOOR = new Set(BLOCKED_RECIPIENTS);

/** What .env / the code say, before any admin override. */
export const DEFAULT_RECIPIENTS = Object.freeze({
  companyCc: Object.freeze([...COMPANY_MAILBOX]),
  alwaysCc: Object.freeze([...ALWAYS_CC]),
  supportTeam: Object.freeze([...SUPPORT_TEAM]),
  blocked: Object.freeze([...BLOCKED_FLOOR]),
});

/**
 * Refill the live lists from an override. `null` for a list means "use the
 * default"; `blocked` is added to the floor.
 */
export const applyRecipientOverrides = ({
  companyCc = null, alwaysCc = null, supportTeam = null, blocked = [],
} = {}) => {
  BLOCKED_RECIPIENTS.clear();
  for (const a of BLOCKED_FLOOR) BLOCKED_RECIPIENTS.add(a);
  for (const a of blocked || []) {
    const key = String(a ?? '').trim().toLowerCase();
    if (key) BLOCKED_RECIPIENTS.add(key);
  }

  const mailbox = companyCc ?? [...COMPANY_MAILBOX];
  const always = alwaysCc ?? [...ALWAYS_CC];
  COMPANY_CC.splice(0, COMPANY_CC.length, ...stripBlocked(dedupe([...mailbox, ...always])));

  // Same fallback as the default: no support list of its own → the company mailbox.
  const support = supportTeam ?? (ENV_SUPPORT_DEFINED ? [...DEFAULT_RECIPIENTS.supportTeam] : [...mailbox]);
  SUPPORT_TEAM.splice(0, SUPPORT_TEAM.length, ...stripBlocked(dedupe(support)));
};

export default {
  COMPANY_CC,
  SUPPORT_TEAM,
  supportRecipients,
  BLOCKED_RECIPIENTS,
  isBlockedRecipient,
  stripBlocked,
  DEFAULT_RECIPIENTS,
  applyRecipientOverrides,
};
