/**
 * The unified Roles & Permissions screen: `scope: 'all'`, over HTTP.
 *
 * Identical in both repositories. Both portals serve the same roles API on the
 * same `roles` / `users` documents, and the unified screen shows BOTH panels'
 * modules, so:
 *
 *   - `GET /roles/registry?scope=all` returns every module, tagged by portal;
 *     without the flag the catalogue is unchanged (this portal's modules);
 *   - a role save / account extra-access save with `scope: 'all'` takes every
 *     cell - ERP and Customer Portal - from the request, under the same
 *     narrowed / derived rules;
 *   - a save WITHOUT the flag still keeps the other portal's cells as stored.
 */

import test, { before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';

import { buildTestApp, withServer, get, post, patch, put } from './helpers/http.js';
import { startTestMongo, stopTestMongo, syncIndexes, clearCollections } from './helpers/mongo.js';
import User from '../models/User.js';
import Role from '../models/Role.js';
import roleRoutes from '../modules/roles/role.routes.js';
import userRoutes from '../modules/users/user.routes.js';
import { loadRoles } from '../utils/roleResolver.js';
import { currentPortal } from '../config/portal.js';
import { normaliseRoleSave, unifiedRegistry, portalForScope } from '../utils/portalGrants.js';

const ERP_CELL = { module: 'o2d', submodule: 'orders', actions: ['view', 'create'] };
const CP_CELL = { module: 'sales', submodule: 'bookings', actions: ['view', 'approve'] };

before(async () => {
  delete process.env.PORTAL; // each repository's compiled-in default
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'roles-unified-test-secret';
  await startTestMongo();
  await syncIndexes(User, Role);
});
after(stopTestMongo);

let seq = 0;
async function account(role, extra = {}) {
  seq += 1;
  const user = await User.create({
    email: `unified${seq}@example.com`, password: 'x'.repeat(12), user: `U ${role}`, role, status: 'Active', ...extra,
  });
  const token = jwt.sign({ id: String(user._id), type: 'access' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { user, auth: { headers: { Authorization: `Bearer ${token}` } } };
}

let salesRole;
beforeEach(async () => {
  await clearCollections();
  await Role.create({ name: 'Super Admin', isSuperAdmin: true, isSystem: true, grants: [], permissions: [] });
  salesRole = await Role.create({
    name: 'Sales', isSystem: true,
    // A key no registry cell reaches, a narrowed key, and a legacy key a cell does reach.
    permissions: ['legacy_unknown_key', 'manage_customer_users', 'view_o2d_analytics'],
    grants: [CP_CELL, ERP_CELL],
  });
  await loadRoles();
});

const app = () => buildTestApp({
  mount: (a) => { a.use('/api/v1/roles', roleRoutes); a.use('/api/v1/users', userRoutes); },
});

const cells = (grants) => Object.fromEntries((grants || []).map((g) => [`${g.module}.${g.submodule}`, [...g.actions].sort()]));

describe('the registry', () => {
  test('?scope=all returns both panels, tagged by portal, with the cell rules', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const res = await get(url, '/api/v1/roles/registry?scope=all', admin.auth);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const mods = Object.fromEntries(res.body.data.modules.map((m) => [m.key, m]));
      for (const key of ['customer_portal', 'sales', 'inventory', 'reports', 'hrms', 'o2d', 'work_queue', 'administration']) {
        assert.ok(mods[key], key);
      }
      assert.deepEqual(mods.o2d.portals, ['employee']);
      assert.deepEqual(mods.sales.portals, ['customer']);
      assert.deepEqual([...mods.administration.portals].sort(), ['customer', 'employee']);
      const sub = (k) => mods.administration.submodules.find((s) => s.key === k);
      assert.deepEqual(sub('customers').portals, ['customer']);
      assert.deepEqual(sub('roles').portals, ['employee']);
      // Nothing is narrowed or derived any more: the registry splits the View
      // keys properly, so every cell is stored exactly as it is ticked. See
      // utils/portalGrants.js, where both maps are now empty.
      assert.deepEqual(res.body.data.rules.narrowed, {});
      assert.deepEqual(res.body.data.rules.derived, {});
    });
  });

  test('without the flag it is still this portal\'s modules only', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const res = await get(url, '/api/v1/roles/registry', admin.auth);
      const keys = res.body.data.modules.map((m) => m.key);
      const other = currentPortal() === 'employee' ? 'sales' : 'o2d';
      assert.ok(!keys.includes(other), `${other} is the other portal's`);
    });
  });

  test('roles carry their legacy flat keys as cells', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const res = await get(url, '/api/v1/roles', admin.auth);
      const sales = res.body.data.find((r) => r.name === 'Sales');
      assert.deepEqual(cells(sales.legacyGrants)['o2d.analytics'], ['view']);
    });
  });
});

describe('saving a role with scope all', () => {
  test('takes BOTH panels\' cells from the request', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const res = await patch(url, `/api/v1/roles/${salesRole._id}`, {
        scope: 'all',
        grants: [
          { module: 'o2d', submodule: 'orders', actions: ['view', 'edit'] },
          { module: 'sales', submodule: 'bookings', actions: ['view'] },
          { module: 'o2d', submodule: 'analytics', actions: ['view'] },
          { module: 'administration', submodule: 'customers', actions: ['view', 'create', 'edit'] },
        ],
      }, admin.auth);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const stored = await Role.findById(salesRole._id).lean();
      const c = cells(stored.grants);
      assert.deepEqual(c['o2d.orders'], ['edit', 'view'], 'ERP cell changed');
      assert.deepEqual(c['sales.bookings'], ['view'], 'Customer Portal cell changed');
      assert.deepEqual(c['o2d.analytics'], ['view'], 'legacy key became a cell');
      // Customer Management is stored as the cell it is, not rewritten into a
      // flat key - which is what makes unticking one of its actions revoke
      // that one action.
      assert.deepEqual(c['administration.customers'], ['create', 'edit', 'view']);
      assert.deepEqual([...stored.permissions].sort(), ['legacy_unknown_key']);
    });
  });

  test('a cell left out of the request is revoked, in either panel', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const res = await patch(url, `/api/v1/roles/${salesRole._id}`, {
        scope: 'all', grants: [{ module: 'sales', submodule: 'bookings', actions: ['view'] }],
      }, admin.auth);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const stored = await Role.findById(salesRole._id).lean();
      assert.deepEqual(Object.keys(cells(stored.grants)), ['sales.bookings']);
      assert.deepEqual(stored.permissions, ['legacy_unknown_key']);
    });
  });

  test('without the flag the other portal\'s cells are kept as stored', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const res = await patch(url, `/api/v1/roles/${salesRole._id}`, { grants: [] }, admin.auth);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const c = cells((await Role.findById(salesRole._id).lean()).grants);
      if (currentPortal() === 'employee') {
        assert.deepEqual(c['sales.bookings'], ['approve', 'view'], 'Customer Portal cell kept');
        assert.equal(c['o2d.orders'], undefined);
      } else {
        assert.deepEqual(c['o2d.orders'], ['create', 'view'], 'ERP cell kept');
        assert.equal(c['sales.bookings'], undefined);
      }
    });
  });

  test('a new role created with scope all keeps both panels\' cells', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const res = await post(url, '/api/v1/roles', { name: 'Dispatch', scope: 'all', grants: [ERP_CELL, CP_CELL] }, admin.auth);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const c = cells((await Role.findOne({ name: 'Dispatch' }).lean()).grants);
      assert.deepEqual(c['o2d.orders'], ['create', 'view']);
      assert.deepEqual(c['sales.bookings'], ['approve', 'view']);
    });
  });
});

describe('extra access for one account with scope all', () => {
  test('stores extras in both panels', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const target = await account('Sales');
      const res = await put(url, `/api/v1/users/${target.user._id}/access`, {
        scope: 'all',
        extraGrants: [
          { module: 'o2d', submodule: 'orders', actions: ['delete'] },
          { module: 'inventory', submodule: 'ledger', actions: ['view'] },
        ],
      }, admin.auth);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const { extraGrants } = await User.findById(target.user._id).lean();
      assert.deepEqual(cells(extraGrants), { 'o2d.orders': ['delete'], 'inventory.ledger': ['view'] });
    });
  });

  test('an empty list clears every extra, in both panels', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const target = await account('Sales', { extraGrants: [ERP_CELL, CP_CELL] });
      const res = await put(url, `/api/v1/users/${target.user._id}/access`, { scope: 'all', extraGrants: [] }, admin.auth);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual((await User.findById(target.user._id).lean()).extraGrants, []);
    });
  });

  test('allows Customer Management as extra access, without widening it', async () => {
    await withServer(app(), async (url) => {
      const admin = await account('Super Admin');
      const target = await account('Sales');
      const res = await put(url, `/api/v1/users/${target.user._id}/access`, {
        scope: 'all', extraGrants: [{ module: 'administration', submodule: 'customers', actions: ['view'] }],
      }, admin.auth);
      // It used to be refused outright (400), because the cell could not be
      // given without `manage_users` riding along. Its View is a read key now.
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const { extraGrants } = await User.findById(target.user._id).lean();
      assert.ok(extraGrants.some((g) => g.module === 'administration' && g.submodule === 'customers'));
    });
  });

  test('is refused to an account without user administration', async () => {
    await withServer(app(), async (url) => {
      const sales = await account('Sales');
      const target = await account('Sales');
      const res = await put(url, `/api/v1/users/${target.user._id}/access`, { scope: 'all', extraGrants: [ERP_CELL] }, sales.auth);
      assert.equal(res.status, 403);
    });
  });
});

describe('helpers', () => {
  test('only the exact string "all" widens the scope', () => {
    assert.equal(portalForScope('all'), null);
    for (const v of [undefined, '', 'ALL', 'customer', true]) assert.equal(portalForScope(v), currentPortal());
  });

  test('every unified module and sub-module names at least one portal', () => {
    for (const mod of unifiedRegistry()) {
      assert.ok(mod.portals.length, mod.key);
      for (const sub of mod.submodules) assert.ok(sub.portals.length, `${mod.key}.${sub.key}`);
    }
  });

  test('normaliseRoleSave(null) keeps flat keys no cell reaches', () => {
    const out = normaliseRoleSave({ storedGrants: [], storedPermissions: ['legacy_unknown_key', 'view_o2d'], incomingGrants: [] }, null);
    assert.deepEqual(out.permissions, ['legacy_unknown_key']);
  });
});
