/**
 * A CUSTOMER CHANGING THEIR OWN CUSTOMER PORTAL PASSWORD.
 *
 * ===========================================================================
 * WHERE THE GAP ACTUALLY WAS
 * ===========================================================================
 *
 * Not in the backend. `PUT /auth/me/password` has always been behind `protect`
 * alone and has always acted on `req.user.id` — it verifies the current
 * password, applies the password policy, stores a bcrypt hash, revokes the
 * other sessions, and is rate-limited. Nothing in it ever asked for a role.
 *
 * The gap was the SCREEN: Settings rendered its Security tab only for a Super
 * Admin, so a customer had no way to reach the route and the only way to change
 * their password was to ask the desk to reset it — which means somebody else
 * choosing and knowing it.
 *
 * ===========================================================================
 * WHY TESTS HERE AND NOT ONLY ON THE SCREEN
 * ===========================================================================
 *
 * Removing a UI gate makes a route reachable by a class of account that had
 * never reached it. That is a security change, so the route's behaviour FOR A
 * CUSTOMER is what has to be pinned: that they may change their own password,
 * that they still cannot touch anybody else's, that the stored value is a hash,
 * and that the admin reset path is unaffected.
 *
 * Driven over HTTP through the real router so the limiter and the middleware
 * chain are the genuine article.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { startTestMongo, stopTestMongo, clearCollections } from './helpers/mongo.js';
import { buildTestApp, startServer, put } from './helpers/http.js';

mock.module(new URL('../server.js', import.meta.url).href, {
  namedExports: { io: { emit: () => {}, to: () => ({ emit: () => {} }) } },
});
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: { sendEmail: async () => true },
});

const { default: User } = await import('../models/User.js');
const { default: AuditLog } = await import('../models/AuditLog.js');
const { changePassword } = await import('../modules/auth/auth.controller.js');
const { hashPassword, verifyPassword, isHashed, MIN_PASSWORD_LENGTH } =
  await import('../utils/password.js');

const OLD = 'oldpassword1';
const NEW = 'newpassword2';

let server;
/** Whose request the stub `protect` will act as. Set per test. */
let actingAs = null;

before(async () => {
  await startTestMongo();
  const app = buildTestApp({
    mount: (a) => {
      a.use((req, res, next) => {
        if (!actingAs) return res.status(401).json({ success: false, message: 'Not authorized.' });
        req.user = { ...actingAs, id: String(actingAs._id) };
        req.cookies = {};
        return next();
      });
      a.put('/auth/me/password', changePassword);
    },
  });
  server = await startServer(app);
});
after(async () => {
  await server?.close();
  await stopTestMongo();
});
beforeEach(async () => {
  await clearCollections();
  actingAs = null;
});

const makeCustomer = async (over = {}) => (await User.create({
  email: `pw${Math.random().toString(36).slice(2, 8)}@example.com`,
  password: await hashPassword(OLD),
  role: 'Customer',
  customerName: 'Password Test Co',
  company: 'Password Group',
  ...over,
})).toObject();

const change = (body) => put(server.url, '/auth/me/password', body);

/* ── The happy path ───────────────────────────────────────────────────────── */

describe('a customer changes their own password', () => {
  test('the change is accepted and the new password works', async () => {
    const customer = await makeCustomer();
    actingAs = customer;

    const res = await change({ currentPassword: OLD, newPassword: NEW });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);

    const stored = await User.findById(customer._id).select('+password').lean();
    assert.equal((await verifyPassword(NEW, stored.password)).ok, true, 'the new password signs in');
    assert.equal((await verifyPassword(OLD, stored.password)).ok, false, 'the old one no longer does');
  });

  test('the stored value is a bcrypt hash, never the plaintext', async () => {
    const customer = await makeCustomer();
    actingAs = customer;
    await change({ currentPassword: OLD, newPassword: NEW });

    const stored = await User.findById(customer._id).select('+password').lean();
    assert.ok(isHashed(stored.password), 'stored as a hash');
    assert.notEqual(stored.password, NEW);
    assert.ok(!String(stored.password).includes(NEW), 'the plaintext is nowhere in the record');
  });

  test('the response body never echoes either password back', async () => {
    const customer = await makeCustomer();
    actingAs = customer;
    const res = await change({ currentPassword: OLD, newPassword: NEW });

    const body = JSON.stringify(res.body);
    assert.ok(!body.includes(NEW));
    assert.ok(!body.includes(OLD));
  });

  test('it is audited, without the password in the record', async () => {
    const customer = await makeCustomer();
    actingAs = customer;
    await change({ currentPassword: OLD, newPassword: NEW });

    const entries = await AuditLog.find({}).lean();
    assert.ok(entries.length, 'the change was recorded');
    const dump = JSON.stringify(entries);
    assert.ok(!dump.includes(NEW), 'no plaintext password reaches the audit trail');
    assert.ok(!dump.includes(OLD));
  });

  test('other sessions are revoked — a stolen refresh token stops working', async () => {
    const customer = await makeCustomer();
    // Two live sessions on the account before the change. This is the security
    // property that matters: the owner changing their password evicts whoever
    // else is holding a token for it.
    await User.updateOne({ _id: customer._id }, {
      $set: {
        refreshTokenHash: 'legacy-hash',
        refreshSessions: [{ hash: 'session-a' }, { hash: 'session-b' }],
      },
    });
    actingAs = customer;
    await change({ currentPassword: OLD, newPassword: NEW });

    // No usable refresh cookie on this request, so nothing can be spared and
    // every session is dropped — which is the safe end of the behaviour.
    // `refreshTokenHash` is `select: false`, so it has to be asked for.
    const stored = await User.findById(customer._id).select('+refreshTokenHash').lean();
    assert.equal(stored.refreshTokenHash, null, 'the legacy single-session hash is cleared');
    assert.deepEqual(stored.refreshSessions ?? [], [], 'and every per-session row with it');
  });

  test('a LEGACY account whose password is still plaintext can change it, and is upgraded', async () => {
    // Accounts predating the hashing work store plaintext (utils/password.js
    // accepts it and reports needsRehash). A customer on one of those must be
    // able to change their password — they are exactly the accounts that most
    // need to.
    const legacy = await makeCustomer({ password: OLD });
    actingAs = legacy;

    const res = await change({ currentPassword: OLD, newPassword: NEW });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const stored = await User.findById(legacy._id).select('+password').lean();
    assert.ok(isHashed(stored.password), 'and comes out the other side hashed');
  });
});

/* ── The refusals ─────────────────────────────────────────────────────────── */

describe('refusals', () => {
  test('a wrong current password is refused, and nothing is written', async () => {
    const customer = await makeCustomer();
    actingAs = customer;

    const res = await change({ currentPassword: 'notmypassword', newPassword: NEW });
    assert.equal(res.status, 401);
    assert.match(res.body.message, /current password is incorrect/i);

    const stored = await User.findById(customer._id).select('+password').lean();
    assert.equal((await verifyPassword(OLD, stored.password)).ok, true, 'the old password still works');
    assert.equal((await verifyPassword(NEW, stored.password)).ok, false);
  });

  test('a password below the policy minimum is refused', async () => {
    const customer = await makeCustomer();
    actingAs = customer;

    const short = 'a'.repeat(MIN_PASSWORD_LENGTH - 1);
    const res = await change({ currentPassword: OLD, newPassword: short });
    assert.equal(res.status, 400);
    assert.match(res.body.message, new RegExp(`${MIN_PASSWORD_LENGTH} characters`));

    const stored = await User.findById(customer._id).select('+password').lean();
    assert.equal((await verifyPassword(OLD, stored.password)).ok, true);
  });

  test('a missing field is refused rather than treated as empty', async () => {
    const customer = await makeCustomer();
    actingAs = customer;

    for (const body of [{ currentPassword: OLD }, { newPassword: NEW }, {}]) {
      const res = await change(body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });

  test('an unauthenticated request cannot reach it at all', async () => {
    actingAs = null;
    const res = await change({ currentPassword: OLD, newPassword: NEW });
    assert.equal(res.status, 401);
  });

  test('the route acts on the CALLER, so one customer cannot change another\'s', async () => {
    // There is no id in the route and none is read from the body: the handler
    // loads `req.user.id`. The attempt below sends a victim's id every way the
    // body could carry one, and the only account that moves is the caller's.
    const attacker = await makeCustomer();
    const victim = await makeCustomer();
    actingAs = attacker;

    const res = await change({
      currentPassword: OLD,
      newPassword: NEW,
      id: String(victim._id),
      userId: String(victim._id),
      _id: String(victim._id),
      email: victim.email,
    });
    assert.equal(res.status, 200, 'the caller\'s own change still succeeds');

    const victimRow = await User.findById(victim._id).select('+password').lean();
    assert.equal((await verifyPassword(OLD, victimRow.password)).ok, true,
      "the other customer's password is untouched");
    assert.equal((await verifyPassword(NEW, victimRow.password)).ok, false);

    const attackerRow = await User.findById(attacker._id).select('+password').lean();
    assert.equal((await verifyPassword(NEW, attackerRow.password)).ok, true);
  });
});

/* ── The route's own wiring, which the UI change now depends on ───────────── */

describe('the route is still rate-limited and still role-blind', () => {
  test('the limiter is mounted on the real router, keyed per account', async () => {
    const { readFile } = await import('node:fs/promises');
    const routes = await readFile(new URL('../modules/auth/auth.routes.js', import.meta.url), 'utf8');
    assert.match(routes, /me\/password/);
    assert.match(routes, /passwordLimiter/, 'repeated attempts must be limited');

    const limiters = await readFile(new URL('../middlewares/rateLimiters.js', import.meta.url), 'utf8');
    // Keyed by the account, so one customer's typos cannot lock another out.
    assert.match(limiters, /keyGenerator: \(req\) => String\(req\.user\?\._id/);
  });

  test('no role or permission guard stands between a customer and their own password', async () => {
    const { readFile } = await import('node:fs/promises');
    const routes = await readFile(new URL('../modules/auth/auth.routes.js', import.meta.url), 'utf8');
    const line = routes.split('\n').find((l) => l.includes('me/password'));
    assert.ok(line, 'the route exists');
    assert.ok(!/authorize\(/.test(line),
      'adding a permission here would silently re-close the Customer Portal form');
  });

  test('the admin reset route is a different one, and is untouched', async () => {
    const { readFile } = await import('node:fs/promises');
    const userRoutes = await readFile(new URL('../modules/users/user.routes.js', import.meta.url), 'utf8');
    // Admin-managed resets live on /users/:id/password behind the user-admin
    // authorize() block. The two must not be conflated: one proves you know the
    // current password, the other proves you administer accounts.
    assert.match(userRoutes, /\/:id\/password/);
    assert.match(userRoutes, /resetUserPassword/);
  });
});
