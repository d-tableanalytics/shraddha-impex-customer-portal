import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import LoginOtp from '../models/LoginOtp.js';

/**
 * Email one-time codes for signing in.
 *
 * The POLICY lives here — how long a code lasts, how many guesses it survives,
 * how soon another may be asked for, and what the email says. The two HTTP
 * handlers in modules/auth/auth.controller.js do nothing but call into this and
 * then issue a session through the SAME `issueSession` the password login uses.
 * That is deliberate: the point at which a person becomes signed in must have
 * exactly one implementation, or the two ways in will eventually disagree about
 * sessions, cookies, status checks or audit.
 *
 * ---------------------------------------------------------------------------
 * HOW A SIX-DIGIT CODE IS MADE SAFE
 * ---------------------------------------------------------------------------
 * Six digits is a million possibilities, which is nothing. A code is only ever
 * as strong as the limits around it, so there are four, each closing a
 * different door, and none of them is sufficient alone:
 *
 *   TTL (10 min)          bounds how long any one code is worth attacking.
 *   ATTEMPTS (5)          bounds guesses against a code that is still alive.
 *                         Five of a million is not a brute force.
 *   RESEND COOLDOWN (30s) stops an attacker cycling codes to refresh their
 *                         attempt budget, and stops the endpoint being used to
 *                         mail-bomb somebody.
 *   RATE LIMIT (per IP    bounds the whole conversation, including attempts
 *   + email)              spread across many freshly requested codes.
 *
 * Remove any one and the other three stop being enough: attempts alone is
 * defeated by requesting a new code after every fifth guess, and the cooldown
 * alone is defeated by requesting from a different address.
 *
 * ---------------------------------------------------------------------------
 * WHY AN HMAC AND NOT bcrypt, WHEN bcrypt IS ALREADY HERE
 * ---------------------------------------------------------------------------
 * `utils/password.js` hashes passwords with bcrypt, and reusing it was the
 * first thing tried. It is the wrong tool for this particular secret.
 *
 * bcrypt's value is that it is SLOW, which protects a secret drawn from a huge
 * space against an offline search. A six-digit code is drawn from a space of
 * one million: an attacker holding the database can enumerate it whatever the
 * cost function, and at any cost low enough to run on a login request the whole
 * space falls well inside the code's ten-minute life.
 *
 * What actually protects it is that the hash is KEYED. Without the secret an
 * attacker holding every row cannot test a single candidate; with it they would
 * not need the hashes. So: HMAC-SHA256 under a server-side key, compared in
 * constant time. Fast, and it fails closed if the database alone is lost.
 *
 * The key is `OTP_SECRET`, falling back to `JWT_SECRET` so an existing
 * deployment needs no new configuration to get a working feature — but it is
 * domain-separated by a fixed prefix, so a value usable here is never a value
 * usable as a token signature.
 */

/**
 * WHO MAY USE THIS DOOR AT ALL.
 *
 * The client asked for email-code sign-in for the Sales desk specifically, not
 * for the portal generally: Sales are frequently on a phone between customer
 * calls, where typing a password is awkward and a mailed code is not. Every
 * other account - Admin, Inventory, Billing, HR, and every Customer category
 * (MSIL, Tata, regular) alike - keeps the one door it has always had.
 *
 * `role` is the field, because it is the one the rest of the ERP already
 * trusts for this exact question (utils/msilVisibility.js checks the same
 * string for the same reason) and because it cannot drift out from under this
 * check: 'Sales' is a seeded, `isSystem` role (config/permissions.js), and
 * role.controller.js refuses to rename or delete a system role. A Super Admin
 * can re-permission Sales freely; they cannot make 'Sales' stop meaning Sales.
 *
 * This is checked twice by the two callers in auth.controller.js - once before
 * a code is minted, and again after it is spent - because a role can change in
 * the minutes a code is alive, and a code issued while eligible must not still
 * work after eligibility is withdrawn.
 */
export const OTP_ELIGIBLE_ROLE = 'Sales';
export const isOtpEligible = (user) => user?.role === OTP_ELIGIBLE_ROLE;

/** Six digits, as every authenticator and bank in the country sends. */
export const OTP_LENGTH = 6;
/** How long a code works for. */
export const OTP_TTL_MS = 10 * 60 * 1000;
/** How soon after one code another may be asked for. */
export const OTP_RESEND_COOLDOWN_MS = 30 * 1000;
/** Wrong guesses a single code survives before it is dead. */
export const OTP_MAX_ATTEMPTS = 5;

const DOMAIN = 'shraddha-impex:login-otp:v1';

const otpKey = () => {
  const secret = process.env.OTP_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    // Refusing is the only safe answer. Hashing under a default key would mean
    // every deployment that forgot to configure one shares it, which is the
    // same as not keying the hash at all.
    const error = new Error('OTP sign-in is not configured: set OTP_SECRET or JWT_SECRET.');
    error.status = 500;
    throw error;
  }
  return secret;
};

/**
 * A uniformly random code, including ones with leading zeros.
 *
 * `randomInt` rather than `Math.random`, because a predictable code is not a
 * code. Padded rather than drawn from 100000–999999: excluding the 100,000
 * codes that start with a zero would shrink the space by a tenth and make a
 * leading digit of 0 a tell.
 */
export const generateOtp = () =>
  String(randomInt(0, 10 ** OTP_LENGTH)).padStart(OTP_LENGTH, '0');

/**
 * The stored form of a code.
 *
 * The EMAIL is mixed in, so a hash lifted from one account's row cannot be
 * replayed against another's even if both were issued the same six digits —
 * which, across a million codes and a busy morning, will happen.
 */
export const hashOtp = (code, email) =>
  createHmac('sha256', otpKey())
    .update(`${DOMAIN}|${String(email).toLowerCase()}|${code}`)
    .digest('hex');

/** Constant-time compare, so a wrong code cannot be narrowed down by timing. */
export const otpMatches = (code, email, storedHash) => {
  const expected = Buffer.from(hashOtp(code, email), 'utf8');
  const actual = Buffer.from(String(storedHash ?? ''), 'utf8');
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
};

/** Milliseconds until another code may be requested, or 0 if one may be now. */
export const cooldownRemaining = (latest, now = Date.now()) => {
  if (!latest) return 0;
  const elapsed = now - new Date(latest.createdAt).getTime();
  return Math.max(0, OTP_RESEND_COOLDOWN_MS - elapsed);
};

/**
 * Issue a code for an account, superseding any it already had.
 *
 * ONLY THE NEWEST CODE EVER WORKS. Asking for a second code consumes the first,
 * so a person who clicks Resend cannot be confused about which of two live
 * codes to type, and an attacker cannot accumulate a pool of valid codes by
 * requesting repeatedly. It is also what makes the attempt counter meaningful:
 * five guesses against the code that exists, not five against each of however
 * many were issued.
 *
 * @returns {{ code: string, expiresAt: Date } | { cooldownMs: number }}
 */
export const issueOtp = async ({ email, user, req, now = new Date() }) => {
  const address = String(email).toLowerCase();

  const latest = await LoginOtp.findOne({ email: address }).sort({ createdAt: -1 }).lean();
  const cooldownMs = cooldownRemaining(latest, now.getTime());
  if (cooldownMs > 0) return { cooldownMs };

  // Retire every live code for this address before minting the next one.
  await LoginOtp.updateMany(
    { email: address, consumedAt: null },
    { $set: { consumedAt: now } },
  );

  const code = generateOtp();
  const expiresAt = new Date(now.getTime() + OTP_TTL_MS);

  await LoginOtp.create({
    email: address,
    user: user._id,
    codeHash: hashOtp(code, address),
    expiresAt,
    requestIp: req?.ip ?? null,
    userAgent: String(req?.headers?.['user-agent'] ?? '').slice(0, 255) || null,
  });

  return { code, expiresAt };
};

/**
 * Check a code and, if it is right, spend it.
 *
 * @returns {{ ok: true, record: object } | { ok: false, reason: string, remaining?: number }}
 *
 * `reason` is one of:
 *   NO_CODE    nothing live for this address — never issued, already spent,
 *              or superseded by a newer request
 *   EXPIRED    issued, but its ten minutes are up
 *   LOCKED     too many wrong guesses; this code is finished
 *   WRONG      wrong digits, and guesses remain
 */
export const consumeOtp = async ({ email, code, now = new Date() }) => {
  const address = String(email).toLowerCase();
  const digits = String(code ?? '').trim();

  const record = await LoginOtp.findOne({ email: address, consumedAt: null })
    .sort({ createdAt: -1 })
    .lean();

  if (!record) return { ok: false, reason: 'NO_CODE' };
  if (new Date(record.expiresAt).getTime() <= now.getTime()) return { ok: false, reason: 'EXPIRED' };
  if (record.attempts >= OTP_MAX_ATTEMPTS) return { ok: false, reason: 'LOCKED' };

  if (!otpMatches(digits, address, record.codeHash)) {
    /*
     * Count the guess BEFORE answering. A failure path that returns early and
     * increments afterwards is a failure path that can be cancelled by hanging
     * up, which turns the attempt cap into no cap at all.
     *
     * At the cap the code is also spent, so a locked code cannot be left lying
     * around to be guessed again once some other limit resets.
     */
    const updated = await LoginOtp.findOneAndUpdate(
      { _id: record._id },
      { $inc: { attempts: 1 } },
      { new: true },
    ).lean();

    const attempts = updated?.attempts ?? record.attempts + 1;
    if (attempts >= OTP_MAX_ATTEMPTS) {
      await LoginOtp.updateOne({ _id: record._id }, { $set: { consumedAt: now } });
      return { ok: false, reason: 'LOCKED' };
    }
    return { ok: false, reason: 'WRONG', remaining: OTP_MAX_ATTEMPTS - attempts };
  }

  /*
   * SINGLE USE, ENFORCED BY THE DATABASE.
   *
   * The filter names `consumedAt: null`, so of two requests arriving with the
   * same correct code at the same instant, exactly one update matches and the
   * other is told the code is gone. Checking-then-writing in two steps would
   * let both through — and "the code works twice" is the one thing a one-time
   * code may never do.
   */
  const claimed = await LoginOtp.findOneAndUpdate(
    { _id: record._id, consumedAt: null },
    { $set: { consumedAt: now } },
    { new: true },
  ).lean();

  if (!claimed) return { ok: false, reason: 'NO_CODE' };
  return { ok: true, record: claimed };
};

/** Invalidate every live code for an address — used after a successful sign-in. */
export const clearOtps = async (email, now = new Date()) =>
  LoginOtp.updateMany(
    { email: String(email).toLowerCase(), consumedAt: null },
    { $set: { consumedAt: now } },
  );

/**
 * The email.
 *
 * Deliberately plain. A sign-in code is read in a hurry on a phone, so the
 * digits are the largest thing in it, and there is NO LINK ANYWHERE — a code
 * mail that contains a button is a code mail that trains people to click
 * buttons in code mails, which is the exact shape of the phishing this is
 * supposed to resist.
 */
export const otpEmailBody = ({ code, name, minutes = Math.round(OTP_TTL_MS / 60000) }) => `
  <p style="margin:0 0 12px;">Hello ${name ? String(name) : 'there'},</p>
  <p style="margin:0 0 16px;">Use this code to sign in to the Shraddha Impex Portal:</p>
  <!--email-details--><p style="margin:0 0 16px; font-size:30px; font-weight:bold; letter-spacing:8px; color:#1a5b9e;">
    ${code}
  </p><!--/email-details-->
  <p style="margin:0 0 8px;">The code expires in ${minutes} minutes and can be used once.</p>
  <p style="margin:0; color:#777;">
    If you did not try to sign in, you can ignore this email — nobody can use the
    code without it. Your password has not changed.
  </p>
`;

export const OTP_EMAIL_SUBJECT = 'Your sign-in code';

export default {
  OTP_ELIGIBLE_ROLE,
  isOtpEligible,
  OTP_LENGTH,
  OTP_TTL_MS,
  OTP_RESEND_COOLDOWN_MS,
  OTP_MAX_ATTEMPTS,
  generateOtp,
  hashOtp,
  otpMatches,
  cooldownRemaining,
  issueOtp,
  consumeOtp,
  clearOtps,
  otpEmailBody,
  OTP_EMAIL_SUBJECT,
};
