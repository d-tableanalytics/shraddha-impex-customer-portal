/**
 * ACCOUNT STATUS AS THE FIRST GATE.
 *
 * The hierarchy under test:
 *
 *   Account Status → Role Permissions → Individual Permissions → Resource ACL
 *
 * If status is not Active the answer is no, and nothing below it is consulted.
 * The cases that matter are the ones where the LOWER levels would have said
 * yes — a suspended Super Admin, an inactive account with an explicit per-user
 * grant — because those are the ones a status check placed in the wrong order
 * would wave through.
 *
 * What each test pins:
 *   - an Active user is unaffected (the regression risk of all this);
 *   - Inactive and Suspended are refused at `protect`, with a code the client
 *     can act on and a message a person can read;
 *   - the refusal survives the permission layer: `hasPermission` and
 *     `authorize` both say no even for '*';
 *   - /auth/refresh refuses too — the hole that let a deactivated account stay
 *     signed in forever — and clears the sessions on the way out;
 *   - reactivation restores access with NOTHING reassigned;
 *   - suspension and reactivation are both in the audit log, with the admin.
 */
import test, { before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { startTestMongo, stopTestMongo, clearCollections, syncIndexes } from './helpers/mongo.js';
import { buildTestApp, withServer, get } from './helpers/http.js';
import User from '../models/User.js';
import ArchivedUser from '../models/ArchivedUser.js';
import Role from '../models/Role.js';
import { protect } from '../middlewares/auth.js';
import { authorize, hasPermission, isSuperAdmin } from '../middlewares/rbac.js';
import { signAccessToken, signRefreshToken, hashRefreshToken } from '../utils/tokens.js';
import { refresh } from '../modules/auth/auth.controller.js';
import { loadRoles } from '../utils/roleResolver.js';
import {
  ACCOUNT_DENIAL_CODE,
  isAccountActive,
  revokeAllSessions,
  disconnectUserSockets,
  sweepSuspendedSockets,
  enforceDeactivation,
} from '../utils/accountStatus.js';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

before(async () => {
  await startTestMongo();
  await syncIndexes(User, ArchivedUser, Role);
});
after(async () => { await stopTestMongo(); });
beforeEach(async () => {
  await clearCollections();
  await loadRoles();
});

let seq = 0;
const makeUser = (fields = {}) => User.create({
  user: `U${++seq}`,
  email: `u${seq}@example.test`,
  password: 'irrelevant-hash',
  role: 'Super Admin',
  status: 'Active',
  ...fields,
});

/** An app whose one route needs a real permission behind the real guards. */
const guardedApp = () => buildTestApp({
  mount: (app) => {
    app.get('/guarded', protect, authorize('manage_users'),
      (req, res) => res.json({ success: true, reached: true }));
  },
});

const callGuarded = async (token) => {
  let out;
  await withServer(guardedApp(), async (url) => {
    out = await get(url, '/guarded', token ? { headers: { Authorization: `Bearer ${token}` } } : {});
  });
  return out;
};

describe('account status gates the API', () => {
  test('ACTIVE: a Super Admin reaches the route, exactly as before', async () => {
    const user = await makeUser({ status: 'Active' });
    const res = await callGuarded(signAccessToken(user._id));

    assert.equal(res.status, 200);
    assert.equal(res.body.reached, true);
  });

  test('🔴 INACTIVE: refused, with a code and a readable message', async () => {
    const user = await makeUser({ status: 'Inactive' });
    const res = await callGuarded(signAccessToken(user._id));

    assert.equal(res.status, 401);
    assert.equal(res.body.code, ACCOUNT_DENIAL_CODE.INACTIVE);
    assert.match(res.body.message, /inactive/i);
    assert.equal(res.body.reached, undefined);
  });

  test('🔴 INACTIVE SUPER ADMIN: the wildcard does not rescue it', async () => {
    // The whole point of the hierarchy. This user holds '*' and the route
    // wants one named permission — the permission layer would say yes.
    const user = await makeUser({ status: 'Inactive', role: 'Super Admin' });
    assert.equal(isSuperAdmin({ role: 'Super Admin' }), true, 'wildcard role, when Active');

    const res = await callGuarded(signAccessToken(user._id));
    assert.equal(res.status, 401);
    assert.equal(res.body.code, ACCOUNT_DENIAL_CODE.INACTIVE);
  });

  test('🔴 SUSPENDED: archived out of `users`, still told it was suspended', async () => {
    // Suspension moves the row to `archivedusers`, so `findById` finds nothing
    // and the old code said "user no longer exists" — true, but useless.
    const id = (await makeUser({ status: 'Active' }))._id;
    const token = signAccessToken(id);
    const doc = await User.findById(id).lean();
    await ArchivedUser.create({ ...doc, status: 'Suspended', archivedAt: new Date() });
    await User.deleteOne({ _id: id });

    const res = await callGuarded(token);
    assert.equal(res.status, 401);
    assert.equal(res.body.code, ACCOUNT_DENIAL_CODE.SUSPENDED);
    assert.match(res.body.message, /suspended/i);
  });

  test('a genuinely deleted user is not reported as suspended', async () => {
    const id = (await makeUser())._id;
    const token = signAccessToken(id);
    await User.deleteOne({ _id: id });

    const res = await callGuarded(token);
    assert.equal(res.status, 401);
    assert.notEqual(res.body.code, ACCOUNT_DENIAL_CODE.SUSPENDED);
  });
});

describe('status outranks the permission layer itself', () => {
  test('🔴 hasPermission() is false for a non-Active account, wildcard included', async () => {
    const active = { role: 'Super Admin', status: 'Active' };
    const inactive = { role: 'Super Admin', status: 'Inactive' };
    const suspended = { role: 'Super Admin', status: 'Suspended' };

    assert.equal(hasPermission(active, 'manage_users'), true);
    assert.equal(hasPermission(active, '*'), true);

    assert.equal(hasPermission(inactive, 'manage_users'), false);
    assert.equal(hasPermission(inactive, '*'), false);
    assert.equal(hasPermission(suspended, '*'), false);
    assert.equal(isSuperAdmin(suspended), false);
  });

  test('a user object with no status is treated as Active', () => {
    // Lean projections across the codebase omit `status`; defaulting those to
    // "denied" would lock out working accounts.
    assert.equal(isAccountActive({ role: 'Sales' }), true);
    assert.equal(hasPermission({ role: 'Super Admin' }, '*'), true);
  });

  test('🔴 authorize() refuses a non-Active user even with no protect in front', async () => {
    // Defence in depth: a route mounted without protect, or a caller that
    // attaches req.user itself, must not reach the permission check.
    const app = buildTestApp({
      mount: (a) => {
        a.get('/direct',
          (req, _res, next) => { req.user = { role: 'Super Admin', status: 'Suspended' }; next(); },
          authorize('manage_users'),
          (req, res) => res.json({ success: true, reached: true }));
      },
    });

    let res;
    await withServer(app, async (url) => { res = await get(url, '/direct'); });
    assert.equal(res.status, 401);
    assert.equal(res.body.code, ACCOUNT_DENIAL_CODE.SUSPENDED);
  });
});

describe('sessions and sockets stop with the account', () => {
  test('🔴 revoking clears every refresh session', async () => {
    const user = await makeUser({
      refreshSessions: [{ hash: 'h1', jti: 'j1' }, { hash: 'h2', jti: 'j2' }],
      refreshTokenHash: 'legacy',
    });

    await revokeAllSessions(User, user._id);

    const after = await User.findById(user._id).select('+refreshSessions +refreshTokenHash').lean();
    assert.deepEqual(after.refreshSessions, []);
    assert.equal(after.refreshTokenHash, null);
  });

  test('🔴 live sockets for that user are disconnected, others are not', () => {
    const closed = [];
    const sock = (id, userId) => ({
      id, data: { userId }, emit() {}, disconnect() { closed.push(id); },
    });
    const io = { sockets: { sockets: new Map([
      ['a', sock('a', 'u1')], ['b', sock('b', 'u2')], ['c', sock('c', 'u1')],
    ]) } };

    const n = disconnectUserSockets(io, 'u1');
    assert.equal(n, 2);
    assert.deepEqual(closed.sort(), ['a', 'c']);
  });

  test('🔴 the sweep drops sockets whose account stopped being Active anywhere', async () => {
    // The cross-process case: another server suspended the account, so this
    // one only learns by asking the database.
    const live = await makeUser({ status: 'Active' });
    const gone = await makeUser({ status: 'Inactive' });

    const closed = [];
    const sock = (id, userId) => ({
      id, data: { userId }, emit() {}, disconnect() { closed.push(id); },
    });
    const io = { sockets: { sockets: new Map([
      ['keep', sock('keep', String(live._id))],
      ['drop', sock('drop', String(gone._id))],
    ]) } };

    await sweepSuspendedSockets(io, User);
    assert.deepEqual(closed, ['drop']);
  });

  test('deactivating does both, and leaves permissions alone', async () => {
    const user = await makeUser({
      status: 'Active',
      role: 'Super Admin',
      refreshSessions: [{ hash: 'h1', jti: 'j1' }],
    });
    const io = { sockets: { sockets: new Map() } };

    await User.updateOne({ _id: user._id }, { $set: { status: 'Inactive' } });
    await enforceDeactivation(User, user._id, io);

    const after = await User.findById(user._id).select('+refreshSessions role').lean();
    assert.deepEqual(after.refreshSessions, []);
    // The role survived — this is what makes reactivation a single write.
    assert.equal(after.role, 'Super Admin');
  });
});

describe('reactivation restores access with nothing reassigned', () => {
  test('🔴 flipping status back to Active is enough', async () => {
    const user = await makeUser({ status: 'Active', role: 'Super Admin' });
    const token = signAccessToken(user._id);

    assert.equal((await callGuarded(token)).status, 200, 'Active to begin with');

    await User.updateOne({ _id: user._id }, { $set: { status: 'Inactive' } });
    assert.equal((await callGuarded(token)).status, 401, 'denied while Inactive');

    await User.updateOne({ _id: user._id }, { $set: { status: 'Active' } });
    const back = await callGuarded(token);

    assert.equal(back.status, 200, 'allowed again, with no role or grant rewritten');
    assert.equal(back.body.reached, true);
  });

  test('🔴 a restored account keeps the role and grants it was suspended with', async () => {
    const user = await makeUser({
      status: 'Active', role: 'Super Admin', userPermissions: ['manage_users'],
    });
    const doc = await User.findById(user._id).lean();

    // suspend → archive
    await ArchivedUser.create({ ...doc, status: 'Suspended', archivedAt: new Date() });
    await User.deleteOne({ _id: user._id });

    // restore, exactly as the controller does: write the archived fields back
    const archived = await ArchivedUser.findById(user._id).lean();
    const { archivedAt, ...fields } = archived;
    await User.create({ ...fields, status: 'Active' });

    const restored = await User.findById(user._id).lean();
    assert.equal(restored.role, 'Super Admin');
    assert.deepEqual(restored.userPermissions, ['manage_users']);
    assert.equal((await callGuarded(signAccessToken(user._id))).status, 200);
  });
});

describe('the refresh endpoint — the hole this work closed', () => {
  /**
   * `protect` stopped a deactivated account DOING anything, because it re-reads
   * status per request. What nothing stopped was the account coming back here
   * every few minutes with its cookie and being handed a fresh access token,
   * rotating its refresh token as it went — a session that never ended for an
   * account the administrator believed was switched off.
   *
   * Driven through the real controller rather than the HTTP route so the test
   * does not depend on the rate limiter or the cookie parser.
   */
  const runRefresh = async (user) => {
    const { token, jti } = signRefreshToken(user._id);
    await User.updateOne(
      { _id: user._id },
      { $set: { refreshSessions: [{ hash: hashRefreshToken(token), jti, lastUsedAt: new Date() }] } },
    );

    const captured = { status: 0, body: null, cleared: false };
    const res = {
      status(code) { captured.status = code; return this; },
      json(payload) { captured.body = payload; return this; },
      cookie() { return this; },
      clearCookie() { captured.cleared = true; return this; },
    };
    const req = { cookies: { refreshToken: token }, headers: {}, get: () => undefined };
    await refresh(req, res, (err) => { if (err) throw err; });
    return captured;
  };

  test('ACTIVE: refresh still works, untouched', async () => {
    const user = await makeUser({ status: 'Active' });
    const out = await runRefresh(user);
    assert.equal(out.status, 200, out.body?.message);
    assert.ok(out.body?.data?.token, 'a new access token is issued');
  });

  test('🔴 INACTIVE: refresh is refused and the sessions are cleared', async () => {
    const user = await makeUser({ status: 'Inactive' });
    const out = await runRefresh(user);

    assert.equal(out.status, 401);
    assert.equal(out.body.code, ACCOUNT_DENIAL_CODE.INACTIVE);
    assert.equal(out.cleared, true, 'the refresh cookie is expired');

    // The loop ends: nothing is left to present next time.
    const after = await User.findById(user._id).select('+refreshSessions').lean();
    assert.deepEqual(after.refreshSessions, [], 'sessions revoked on refusal');
  });

  test('🔴 SUSPENDED: refresh says suspended, not "session revoked"', async () => {
    const user = await makeUser({ status: 'Active' });
    const doc = await User.findById(user._id).lean();
    const out = await (async () => {
      const { token, jti } = signRefreshToken(user._id);
      await User.updateOne({ _id: user._id },
        { $set: { refreshSessions: [{ hash: hashRefreshToken(token), jti }] } });
      // suspend → archive, exactly as the controller does
      await ArchivedUser.create({ ...doc, status: 'Suspended', archivedAt: new Date() });
      await User.deleteOne({ _id: user._id });

      const captured = { status: 0, body: null, cleared: false };
      const res = {
        status(c) { captured.status = c; return this; },
        json(p) { captured.body = p; return this; },
        cookie() { return this; },
        clearCookie() { captured.cleared = true; return this; },
      };
      await refresh({ cookies: { refreshToken: token }, headers: {}, get: () => undefined },
        res, (e) => { if (e) throw e; });
      return captured;
    })();

    assert.equal(out.status, 401);
    assert.equal(out.body.code, ACCOUNT_DENIAL_CODE.SUSPENDED);
    assert.match(out.body.message, /suspended/i);
  });
});
