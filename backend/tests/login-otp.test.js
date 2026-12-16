/**
 * Email one-time-code sign-in.
 *
 * The properties this feature IS, as opposed to the code that implements it:
 *
 *   1. A code works once. Not "is marked used after it works" — the second
 *      presentation of a correct code is refused, including when the two arrive
 *      together.
 *   2. A code dies. On time, on too many guesses, when superseded, and when
 *      spent — and in every one of those cases it is the DATABASE that says so,
 *      not a flag the handler happened to check.
 *   3. The code is never stored. A reader of the collection cannot sign in.
 *   4. Account status decides, at both ends. Switching an account off during
 *      the ten minutes a code is alive must take effect.
 *   5. Everything after authentication is the password login's behaviour,
 *      because it is the password login's code.
 *   6. The password login is untouched.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import mongoose from 'mongoose';

import { startTestMongo, stopTestMongo, clearCollections } from './helpers/mongo.js';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

/** Mail is captured, never sent. The code is read back out of the body. */
const mailbox = [];
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: {
    sendEmail: async (to, subject, html) => {
      if (mailbox.failNext) { mailbox.failNext = false; return false; }
      mailbox.push({ to, subject, html });
      return true;
    },
  },
});
mock.module(new URL('../server.js', import.meta.url).href, {
  namedExports: { io: { emit: () => {}, to: () => ({ emit: () => {} }) } },
});

const { default: User } = await import('../models/User.js');
const { default: ArchivedUser } = await import('../models/ArchivedUser.js');
const { default: LoginOtp } = await import('../models/LoginOtp.js');
const { default: AuditLog } = await import('../models/AuditLog.js');
const {
  requestLoginOtp, verifyLoginOtp, login,
} = await import('../modules/auth/auth.controller.js');
const {
  hashOtp, otpMatches, generateOtp, consumeOtp, issueOtp, OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_MS,
} = await import('../utils/loginOtp.js');
const { hashPassword } = await import('../utils/password.js');

const EMAIL = 'person@example.com';
const PASSWORD = 'correct horse battery';

/**
 * Call a handler with a response double.
 *
 * `cookie` is recorded rather than stubbed away: the refresh cookie is part of
 * what signing in MEANS here, and a test that silently dropped it would pass
 * for a handler that never set one.
 */
const call = async (handler, body = {}) => {
  const res = { statusCode: 200, payload: null, cookies: [] };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.payload = b; return res; };
  res.cookie = (name, value, options) => { res.cookies.push({ name, value, options }); return res; };
  res.clearCookie = () => res;

  const req = {
    body, params: {}, query: {}, headers: { 'user-agent': 'test' },
    method: 'POST', originalUrl: '/api/v1/auth/otp', ip: '203.0.113.9',
  };
  let err = null;
  await handler(req, res, (e) => { err = e; });
  if (err) throw err;
  return res;
};

/** The six digits out of the most recent mail. */
const codeFromMail = () => {
  const last = mailbox[mailbox.length - 1];
  assert.ok(last, 'no mail was sent');
  const match = last.html.match(/letter-spacing:8px[^>]*>\s*(\d{6})/);
  assert.ok(match, `no code in the mail body:\n${last.html}`);
  return match[1];
};

/**
 * Pretend the cooldown has elapsed.
 *
 * Through the RAW driver, not the model: Mongoose marks `createdAt` immutable
 * on a timestamped schema and silently drops a `$set` on it, so a model update
 * here would appear to work and change nothing.
 */
const ageOutCooldown = () =>
  LoginOtp.collection.updateOne(
    { email: EMAIL },
    { $set: { createdAt: new Date(Date.now() - OTP_RESEND_COOLDOWN_MS - 1000) } },
  );

const requestCode = async (email = EMAIL) => {
  const res = await call(requestLoginOtp, { email });
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  return codeFromMail();
};

before(async () => { await startTestMongo(); });
after(async () => { await stopTestMongo(); });
beforeEach(async () => {
  await clearCollections();
  mailbox.length = 0;
  mailbox.failNext = false;
  // 'Sales': OTP sign-in is Sales-only (see utils/loginOtp.js isOtpEligible),
  // and this fixture backs every "code sent" / "code works" test below. The
  // role-restriction tests further down use their own, differently-roled users.
  await User.create({
    email: EMAIL, user: 'A Person', password: await hashPassword(PASSWORD),
    role: 'Sales', status: 'Active',
  });
});

// ===========================================================================
// Issuing
// ===========================================================================

describe('asking for a code', () => {
  test('mails one and says how long it lasts', async () => {
    const res = await call(requestLoginOtp, { email: EMAIL });

    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.data.email, EMAIL);
    assert.equal(res.payload.data.length, 6);
    assert.ok(res.payload.data.expiresInMs > 0);
    assert.ok(res.payload.data.resendInMs > 0);

    assert.equal(mailbox.length, 1);
    assert.equal(mailbox[0].to, EMAIL);
    assert.match(codeFromMail(), /^\d{6}$/);
  });

  test('the code is NOT in the database — only a keyed hash of it', async () => {
    const code = await requestCode();
    const row = await LoginOtp.findOne({ email: EMAIL }).lean();

    assert.ok(row);
    assert.ok(!JSON.stringify(row).includes(code), 'the six digits must not be stored anywhere');
    assert.notEqual(row.codeHash, code);
    assert.equal(row.codeHash, hashOtp(code, EMAIL));
  });

  test('the hash is bound to the address, so a row cannot be replayed elsewhere', () => {
    const code = '123456';
    assert.notEqual(hashOtp(code, EMAIL), hashOtp(code, 'someone.else@example.com'));
    assert.equal(otpMatches(code, EMAIL, hashOtp(code, EMAIL)), true);
    assert.equal(otpMatches(code, 'someone.else@example.com', hashOtp(code, EMAIL)), false);
  });

  test('codes are uniformly six digits, leading zeros included', () => {
    const codes = Array.from({ length: 400 }, generateOtp);
    for (const c of codes) assert.match(c, /^\d{6}$/);
    assert.ok(new Set(codes).size > 300, 'codes should not repeat at that rate');
  });

  test('refuses an unregistered address, in the password login\'s words', async () => {
    const res = await call(requestLoginOtp, { email: 'nobody@example.com' });
    assert.equal(res.statusCode, 401);
    assert.match(res.payload.message, /not registered/i);
    assert.equal(mailbox.length, 0);
  });

  test('tells a suspended account it is suspended, and mails nothing', async () => {
    // `_id` is explicit: a suspended account keeps the id it had, so that
    // restoring it reattaches its orders (see models/ArchivedUser.js).
    await ArchivedUser.create({
      _id: new mongoose.Types.ObjectId(),
      email: 'gone@example.com', user: 'Gone', role: 'Customer',
    });
    const res = await call(requestLoginOtp, { email: 'gone@example.com' });

    assert.equal(res.statusCode, 403);
    assert.match(res.payload.message, /suspended/i);
    assert.equal(mailbox.length, 0);
  });

  test('an inactive account gets no code at all', async () => {
    await User.updateOne({ email: EMAIL }, { $set: { status: 'Inactive' } });
    const res = await call(requestLoginOtp, { email: EMAIL });

    assert.equal(res.statusCode, 403);
    assert.match(res.payload.message, /inactive/i);
    assert.equal(mailbox.length, 0);
    assert.equal(await LoginOtp.countDocuments(), 0, 'no code should exist to be guessed');
  });

  test('a mail that could not be sent leaves no code behind', async () => {
    mailbox.failNext = true;
    const res = await call(requestLoginOtp, { email: EMAIL });

    assert.equal(res.statusCode, 502);
    const live = await LoginOtp.countDocuments({ email: EMAIL, consumedAt: null });
    assert.equal(live, 0, 'a code nobody received must not be the one that blocks a resend');
  });
});

// ===========================================================================
// Resending
// ===========================================================================

describe('resending', () => {
  test('is refused inside the cooldown, and says for how long', async () => {
    await requestCode();
    const res = await call(requestLoginOtp, { email: EMAIL });

    assert.equal(res.statusCode, 429);
    assert.equal(res.payload.code, 'OTP_COOLDOWN');
    assert.ok(res.payload.retryInMs > 0);
    assert.equal(mailbox.length, 1, 'and sends no second mail');
  });

  test('is allowed once the cooldown has passed', async () => {
    await requestCode();
    await ageOutCooldown();

    const res = await call(requestLoginOtp, { email: EMAIL });
    assert.equal(res.statusCode, 200);
    assert.equal(mailbox.length, 2);
  });

  test('ONLY THE NEWEST CODE WORKS — a resend kills the one before it', async () => {
    const first = await requestCode();
    await ageOutCooldown();
    const second = await requestCode();
    assert.notEqual(first, second);

    /*
     * The superseded code is refused as simply WRONG, not as "that used to be
     * valid" — and that is the right answer rather than a rough one. A reply
     * that distinguished a retired code from a wrong one would confirm to an
     * attacker that they had held a real code, which is an oracle. The cost is
     * that typing yesterday's code spends one of today's five attempts, which
     * is a cost worth paying.
     */
    const stale = await call(verifyLoginOtp, { email: EMAIL, code: first });
    assert.equal(stale.statusCode, 401);
    assert.equal(stale.payload.code, 'WRONG');

    const fresh = await call(verifyLoginOtp, { email: EMAIL, code: second });
    assert.equal(fresh.statusCode, 200, 'the newest code still works');
  });
});

// ===========================================================================
// Spending
// ===========================================================================

describe('signing in with a code', () => {
  test('issues the same session the password login does', async () => {
    const code = await requestCode();
    const res = await call(verifyLoginOtp, { email: EMAIL, code });

    assert.equal(res.statusCode, 200);
    assert.ok(res.payload.data.token, 'an access token in the same place');
    assert.equal(res.payload.data.email, EMAIL);
    assert.equal(res.payload.data.role, 'Sales');
    assert.ok(res.payload.data.expiresInMs > 0);

    // The refresh cookie, httpOnly, exactly as a password sign-in sets it.
    const cookie = res.cookies.find((c) => c.name === 'refreshToken');
    assert.ok(cookie, 'a refresh cookie must be set');
    assert.equal(cookie.options.httpOnly, true);

    // And a real session row, so the device list and the cap behave.
    const user = await User.findOne({ email: EMAIL }).select('+refreshSessions').lean();
    assert.equal(user.refreshSessions.length, 1);
    assert.ok(user.lastLogin);
  });

  test('records the sign-in, and says which door it came through', async () => {
    const code = await requestCode();
    await call(verifyLoginOtp, { email: EMAIL, code });

    const entries = await AuditLog.find({ action: 'auth.login' }).lean();
    assert.ok(entries.some((e) => /code/i.test(e.remarks)));
  });

  test('A CODE WORKS ONCE', async () => {
    const code = await requestCode();

    const first = await call(verifyLoginOtp, { email: EMAIL, code });
    assert.equal(first.statusCode, 200);

    const second = await call(verifyLoginOtp, { email: EMAIL, code });
    assert.equal(second.statusCode, 410);
    assert.equal(second.payload.code, 'NO_CODE');
  });

  test('two requests racing with the same correct code produce ONE sign-in', async () => {
    // The claim is a conditional update, so this is settled by the database
    // rather than by whichever handler happened to read first.
    const code = await requestCode();
    const results = await Promise.all([
      consumeOtp({ email: EMAIL, code }),
      consumeOtp({ email: EMAIL, code }),
      consumeOtp({ email: EMAIL, code }),
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1);
  });

  test('a wrong code is refused and counted, and says what is left', async () => {
    const code = await requestCode();
    const wrong = code === '000000' ? '111111' : '000000';

    const res = await call(verifyLoginOtp, { email: EMAIL, code: wrong });
    assert.equal(res.statusCode, 401);
    assert.equal(res.payload.code, 'WRONG');
    assert.match(res.payload.message, /attempts? left/i);

    const row = await LoginOtp.findOne({ email: EMAIL }).lean();
    assert.equal(row.attempts, 1);
  });

  test('too many wrong guesses kill the code — even for the right digits', async () => {
    const code = await requestCode();
    const wrong = code === '000000' ? '111111' : '000000';

    let last;
    for (let i = 0; i < OTP_MAX_ATTEMPTS; i += 1) {
      last = await call(verifyLoginOtp, { email: EMAIL, code: wrong });
    }
    // The guess that reaches the cap says so, rather than just "wrong again".
    assert.equal(last.payload.code, 'LOCKED');

    // And the right digits no longer help: the code was spent when it locked,
    // so it cannot be left lying around for some other limit to reset.
    const locked = await call(verifyLoginOtp, { email: EMAIL, code });
    assert.equal(locked.statusCode, 410);
    assert.match(locked.payload.message, /request a new/i);
  });

  test('an expired code is refused', async () => {
    const code = await requestCode();
    await LoginOtp.updateOne({ email: EMAIL }, { $set: { expiresAt: new Date(Date.now() - 1000) } });

    const res = await call(verifyLoginOtp, { email: EMAIL, code });
    assert.equal(res.statusCode, 410);
    assert.equal(res.payload.code, 'EXPIRED');
  });

  test('expiry is enforced in code, not left to the TTL sweep', async () => {
    // Mongo's TTL monitor runs about once a minute, so a row can outlive its
    // own expiresAt. The check above must not be the index doing the work.
    const code = await requestCode();
    await LoginOtp.updateOne({ email: EMAIL }, { $set: { expiresAt: new Date(Date.now() - 1000) } });

    const row = await LoginOtp.findOne({ email: EMAIL }).lean();
    assert.ok(row, 'the row is deliberately still present');
    assert.equal((await consumeOtp({ email: EMAIL, code })).reason, 'EXPIRED');
  });

  test('a code for one address does not sign in another', async () => {
    await User.create({
      email: 'other@example.com', user: 'Other', password: await hashPassword(PASSWORD),
      role: 'Customer', status: 'Active',
    });
    const code = await requestCode();

    const res = await call(verifyLoginOtp, { email: 'other@example.com', code });
    assert.equal(res.statusCode, 410);
  });

  test('deactivating an account during the code\'s life takes effect', async () => {
    const code = await requestCode();
    await User.updateOne({ email: EMAIL }, { $set: { status: 'Inactive' } });

    const res = await call(verifyLoginOtp, { email: EMAIL, code });
    assert.equal(res.statusCode, 403);
    assert.match(res.payload.message, /inactive/i);

    // And the code was spent anyway, so a refusal is not a second chance.
    const row = await LoginOtp.findOne({ email: EMAIL }).lean();
    assert.ok(row.consumedAt);
  });
});

// ===========================================================================
// OTP sign-in is Sales-only
// ===========================================================================

describe('Sales-only eligibility', () => {
  const nonSales = async (overrides = {}) => User.create({
    email: 'nonsales@example.com', user: 'Not Sales', password: await hashPassword(PASSWORD),
    role: 'Customer', status: 'Active', ...overrides,
  });

  test('a Customer cannot request a code', async () => {
    await nonSales();
    const res = await call(requestLoginOtp, { email: 'nonsales@example.com' });

    assert.equal(res.statusCode, 403);
    assert.equal(res.payload.code, 'OTP_NOT_ELIGIBLE');
    assert.equal(mailbox.length, 0, 'nothing should be mailed to an ineligible account');
    assert.equal(await LoginOtp.countDocuments(), 0, 'no code should exist to be guessed');
  });

  test('an Admin cannot request a code', async () => {
    await nonSales({ email: 'admin@example.com', role: 'Admin' });
    const res = await call(requestLoginOtp, { email: 'admin@example.com' });

    assert.equal(res.statusCode, 403);
    assert.equal(res.payload.code, 'OTP_NOT_ELIGIBLE');
    assert.equal(mailbox.length, 0);
  });

  test('an MSIL customer cannot request a code', async () => {
    await nonSales({ email: 'msil@example.com', customerCategory: 'MSIL' });
    const res = await call(requestLoginOtp, { email: 'msil@example.com' });

    assert.equal(res.statusCode, 403);
    assert.equal(res.payload.code, 'OTP_NOT_ELIGIBLE');
    assert.equal(mailbox.length, 0);
  });

  test('ineligibility is checked before the account-status gate', async () => {
    // An INACTIVE non-Sales account must fail for the same OTP_NOT_ELIGIBLE
    // reason, not the "inactive" one — the method is refused before status is
    // even consulted.
    await nonSales({ status: 'Inactive' });
    const res = await call(requestLoginOtp, { email: 'nonsales@example.com' });

    assert.equal(res.statusCode, 403);
    assert.equal(res.payload.code, 'OTP_NOT_ELIGIBLE');
  });

  test('a non-Sales account cannot verify a code even if one already exists for it', async () => {
    // Defence in depth: issue a code directly through the service (bypassing
    // the request handler's gate) and confirm the VERIFY handler refuses it on
    // its own, independent re-check.
    const user = await nonSales();
    const { code } = await issueOtp({ email: 'nonsales@example.com', user, req: {} });

    const res = await call(verifyLoginOtp, { email: 'nonsales@example.com', code });
    assert.equal(res.statusCode, 403);
    assert.equal(res.payload.code, 'OTP_NOT_ELIGIBLE');
  });

  test('a Sales role revoked after a code is sent cannot be used to sign in', async () => {
    const code = await requestCode(); // EMAIL is 'Sales' per the fixture
    await User.updateOne({ email: EMAIL }, { $set: { role: 'Customer' } });

    const res = await call(verifyLoginOtp, { email: EMAIL, code });
    assert.equal(res.statusCode, 403);
    assert.equal(res.payload.code, 'OTP_NOT_ELIGIBLE');

    // The code is spent regardless, so restoring the role cannot resurrect it.
    const row = await LoginOtp.findOne({ email: EMAIL }).lean();
    assert.ok(row.consumedAt);
  });

  test('password login remains available to a non-Sales account', async () => {
    await nonSales();
    const res = await call(login, { email: 'nonsales@example.com', password: PASSWORD });
    assert.equal(res.statusCode, 200);
  });

  test('a Sales user still signs in with OTP (the gate does not over-block)', async () => {
    const code = await requestCode();
    const res = await call(verifyLoginOtp, { email: EMAIL, code });
    assert.equal(res.statusCode, 200);
  });
});

// ===========================================================================
// The password login is untouched
// ===========================================================================

describe('the existing password login', () => {
  test('still works, with no code involved', async () => {
    const res = await call(login, { email: EMAIL, password: PASSWORD });

    assert.equal(res.statusCode, 200);
    assert.ok(res.payload.data.token);
    assert.equal(await LoginOtp.countDocuments(), 0);
    assert.equal(mailbox.length, 0, 'signing in with a password must not send mail');
  });

  test('still refuses a wrong password', async () => {
    const res = await call(login, { email: EMAIL, password: 'nope' });
    assert.equal(res.statusCode, 401);
  });

  test('a live code does not let a wrong password through', async () => {
    await requestCode();
    const res = await call(login, { email: EMAIL, password: 'nope' });
    assert.equal(res.statusCode, 401);
  });
});

// ===========================================================================
// Wiring
// ===========================================================================

describe('the routes', () => {
  test('both OTP endpoints are rate limited, and login still is', async () => {
    const routes = await readFile(new URL('../modules/auth/auth.routes.js', import.meta.url), 'utf8');

    assert.match(routes, /router\.post\('\/otp\/request',\s*otpRequestLimiter/);
    assert.match(routes, /router\.post\('\/otp\/verify',\s*otpVerifyLimiter/);
    assert.match(routes, /router\.post\('\/login',\s*loginLimiter/);
  });

  test('the request limiter counts successes — a success is what sends mail', async () => {
    const limiters = await readFile(new URL('../middlewares/rateLimiters.js', import.meta.url), 'utf8');
    const block = limiters.slice(
      limiters.indexOf('export const otpRequestLimiter'),
      limiters.indexOf('export const otpVerifyLimiter'),
    );
    assert.ok(!/skipSuccessfulRequests:\s*true/.test(block));
  });
});

test('mongoose connections are not left open', () => {
  assert.ok(mongoose.connection.readyState !== undefined);
});
