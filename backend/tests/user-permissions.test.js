/**
 * Per-user permissions: PUT /users/:id/permissions and accessMode 'user'.
 *
 * Identical in both repositories. The User Permissions screen saves an
 * account's OWN permissions for both panels; from then on what is ticked is
 * everything the account holds and its role grants nothing. Accounts that were
 * never saved this way keep the old answer (role + extraGrants).
 */

import test, { before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';

import { buildTestApp, withServer, put } from './helpers/http.js';
import { startTestMongo, stopTestMongo, syncIndexes, clearCollections } from './helpers/mongo.js';
import User from '../models/User.js';
import Role from '../models/Role.js';
import userRoutes from '../modules/users/user.routes.js';
import { loadRoles, resolveUserPermissions } from '../utils/roleResolver.js';
import { keysForGrant } from '../config/moduleRegistry.js';
import { currentPortal } from '../config/portal.js';

const ERP_CELL = { module: 'o2d', submodule: 'orders', actions: ['view', 'create'] };
const CP_CELL = { module: 'sales', submodule: 'bookings', actions: ['view', 'approve'] };

before(async () => {
  delete process.env.PORTAL;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'user-permissions-test-secret';
  await startTestMongo();
  await syncIndexes(User, Role);
});
after(stopTestMongo);

let seq = 0;
async function account(role, extra = {}) {
  seq += 1;
  const user = await User.create({
    email: `perm${seq}@example.com`, password: 'x'.repeat(12), user: `P ${role}`, role, status: 'Active', ...extra,
  });
  const token = jwt.sign({ id: String(user._id), type: 'access' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { user, auth: { headers: { Authorization: `Bearer ${token}` } } };
}

let salesRole;
beforeEach(async () => {
  await clearCollections();
  await Role.create({ name: 'Super Admin', isSuperAdmin: true, isSystem: true, grants: [], permissions: [] });
  await Role.create({ name: 'Customer', isSystem: true, portalOnly: true, grants: [{ module: 'customer_portal', submodule: 'create_booking', actions: ['create'] }], permissions: [] });
  salesRole = await Role.create({
    name: 'Sales', isSystem: true,
    permissions: ['legacy_unknown_key', 'manage_customer_users'],
    grants: [CP_CELL, ERP_CELL],
  });
  await loadRoles();
});

const app = () => buildTestApp({ mount: (a) => { a.use('/api/v1/users', userRoutes); } });
const portal = () => currentPortal();
/** Flat keys of a cell, as this deployment would hold them. */
const keys = (m, s, a) => keysForGrant(m, s, a);
const holds = (perms, m, s, a) => keys(m, s, a).some((k) => perms.includes(k));
const ownCell = { module: portal() === 'employee' ? 'o2d' : 'sales', submodule: portal() === 'employee' ? 'orders' : 'bookings' };

describe('resolution', () => {
  test('an account on its role keeps role + extra access (unchanged)', async () => {
    const { user } = await account('Sales', { extraGrants: [{ ...ownCell, actions: ['edit'] }] });
    const perms = resolveUserPermissions(user.toObject());
    assert.ok(holds(perms, ownCell.module, ownCell.submodule, 'view'), 'role cell');
    assert.ok(holds(perms, ownCell.module, ownCell.submodule, 'edit'), 'extra cell');
  });

  test('accessMode user: only the account\'s own cells, nothing from the role', async () => {
    const { user } = await account('Sales', {
      accessMode: 'user',
      userGrants: [{ ...ownCell, actions: ['edit'] }],
      userPermissions: [],
      extraGrants: [{ ...ownCell, actions: ['delete'] }],
    });
    const perms = resolveUserPermissions(user.toObject());
    assert.ok(holds(perms, ownCell.module, ownCell.submodule, 'edit'));
    assert.ok(!perms.includes('manage_customer_users'), 'the role\'s flat key is not mixed in');
    assert.ok(!perms.includes('legacy_unknown_key'));
    for (const k of keys(ownCell.module, ownCell.submodule, 'delete')) {
      if (!keys(ownCell.module, ownCell.submodule, 'edit').includes(k)) assert.ok(!perms.includes(k), 'extraGrants ignored');
    }
  });

  test('a customer in user mode is still fenced to the Customer Portal module', async () => {
    const { user } = await account('Customer', {
      accessMode: 'user', userGrants: [{ module: 'o2d', submodule: 'orders', actions: ['view'] }, { module: 'sales', submodule: 'bookings', actions: ['view'] }],
    });
    const perms = resolveUserPermissions(user.toObject());
    assert.ok(!holds(perms, 'o2d', 'orders', 'view'));
    assert.ok(!holds(perms, 'sales', 'bookings', 'view'));
  });

  test('\'*\' is never honoured from the per-user list', async () => {
    const { user } = await account('Sales', { accessMode: 'user', userGrants: [], userPermissions: ['*'] });
    assert.ok(!resolveUserPermissions(user.toObject()).includes('*'));
  });
});

describe('PUT /users/:id/permissions', () => {
  test('stores the ticked cells as the account\'s own and switches it to user mode', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const { user: target } = await account('Sales');
      const res = await put(url, `/api/v1/users/${target._id}/permissions`, {
        grants: [
          { module: 'o2d', submodule: 'orders', actions: ['view'] },
          { module: 'sales', submodule: 'bookings', actions: ['view', 'edit'] },
          { module: 'administration', submodule: 'customers', actions: ['view', 'create', 'edit'] },
        ],
      }, admin.auth);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const stored = await User.findById(target._id).lean();
      assert.equal(stored.accessMode, 'user');
      const c = Object.fromEntries(stored.userGrants.map((g) => [`${g.module}.${g.submodule}`, [...g.actions].sort()]));
      assert.deepEqual(c['o2d.orders'], ['view'], 'Employee Portal cell');
      assert.deepEqual(c['sales.bookings'], ['edit', 'view'], 'Customer Portal cell');
      /*
       * Customer Management used to be NARROWED here: the cell was dropped and
       * rewritten as the flat key `manage_customer_users`, because ticking it
       * also compiled to `manage_users`. Its three writes have keys of their
       * own now (config/moduleRegistry.js), so the cell is stored as ticked —
       * which is what makes unticking one action revoke that one action.
       */
      assert.deepEqual(c['administration.customers'], ['create', 'edit', 'view']);
      const resolved = resolveUserPermissions(stored);
      assert.ok(resolved.includes('view_customer_users'));
      assert.ok(resolved.includes('create_customer_users'));
      assert.ok(!resolved.includes('manage_users'), 'never full user administration');
      assert.ok(stored.userPermissions.includes('legacy_unknown_key'), 'a key the matrix cannot show is kept');
      assert.ok(Array.isArray(res.body.data.permissions));
    });
  });

  test('unticking a box the role gave takes it away; later role changes do not touch the account', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const { user: target } = await account('Sales');
      const res = await put(url, `/api/v1/users/${target._id}/permissions`, {
        grants: [{ ...ownCell, actions: ['view'] }],
      }, admin.auth);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      let perms = resolveUserPermissions(await User.findById(target._id).lean());
      assert.ok(holds(perms, ownCell.module, ownCell.submodule, 'view'));
      const other = portal() === 'employee' ? ['o2d', 'orders', 'create'] : ['sales', 'bookings', 'approve'];
      const lost = keys(...other).filter((k) => !keys(ownCell.module, ownCell.submodule, 'view').includes(k));
      for (const k of lost) assert.ok(!perms.includes(k), `${k} was unticked`);

      await Role.updateOne({ _id: salesRole._id }, { $set: { grants: [{ ...ownCell, actions: ['view', 'create', 'edit', 'delete', 'approve'] }] } });
      await loadRoles();
      perms = resolveUserPermissions(await User.findById(target._id).lean());
      for (const k of keys(ownCell.module, ownCell.submodule, 'delete')) {
        if (!keys(ownCell.module, ownCell.submodule, 'view').includes(k)) assert.ok(!perms.includes(k), 'role grants nothing now');
      }
    });
  });

  test('an empty save leaves the account with no matrix access', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const { user: target } = await account('Sales');
      const res = await put(url, `/api/v1/users/${target._id}/permissions`, { grants: [] }, admin.auth);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const perms = resolveUserPermissions(await User.findById(target._id).lean());
      assert.ok(!holds(perms, ownCell.module, ownCell.submodule, 'view'));
    });
  });

  test('a full-access role is refused', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const { user: target } = await account('Super Admin');
      const res = await put(url, `/api/v1/users/${target._id}/permissions`, { grants: [] }, admin.auth);
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'FULL_ACCESS_ROLE');
      const stored = await User.findById(target._id).lean();
      assert.notEqual(stored.accessMode, 'user');
    });
  });

  test('somebody without user administration is refused', async () => {
    await withServer(app(), async (url) => {
      const sales = await account('Sales');
      const { user: target } = await account('Sales');
      const res = await put(url, `/api/v1/users/${target._id}/permissions`, { grants: [] }, sales.auth);
      assert.ok([401, 403].includes(res.status), String(res.status));
      const stored = await User.findById(target._id).lean();
      assert.notEqual(stored.accessMode, 'user');
    });
  });

  test('an invalid cell is refused', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const { user: target } = await account('Sales');
      const res = await put(url, `/api/v1/users/${target._id}/permissions`, { grants: [{ module: 'nope', submodule: 'x', actions: ['view'] }] }, admin.auth);
      assert.equal(res.status, 400);
    });
  });
});
