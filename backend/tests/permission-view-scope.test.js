/**
 * "View means view, and View shows the data."
 *
 * Two defects, one file, because they are two halves of the same confusion
 * between what a grant ADMITS and what it AUTHORISES.
 *
 * ── 1. A VIEW TICK MUST NOT AUTHORISE A WRITE ──────────────────────────────
 *
 * Eight sub-modules used to spell their View cell with the key that also
 * authorises writing them, and `compileGrants` hands out EVERY key on a ticked
 * cell - so ticking View on Customer Management granted `manage_users`, and
 * ticking View on Product Details granted `manage_inventory_master`. "View
 * only" was not expressible, and unticking Edit revoked nothing.
 *
 * ── 2. A VIEW TICK MUST ACTUALLY SHOW SOMETHING ────────────────────────────
 *
 * The reported bug. Reads passed the route guard and were then narrowed by a
 * DIFFERENT predicate - `isSuperAdmin(user)`, the wildcard, or the sales desk's
 * own key - so a staff role the Super Admin had ticked View for fell into the
 * CUSTOMER fence (`{ user: req.user._id }`) and got an empty list and zeroed
 * tiles. See utils/dataScope.js.
 *
 * Both are asserted against the real registry, the real resolver and, where the
 * question is about a response, real routers over HTTP.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';

// The order and reservation routers reach `utils/notify.js`, which imports the
// live `io` from server.js — importing it for real starts the server. Same stub
// the rest of the route-level suites use.
mock.module(new URL('../server.js', import.meta.url).href, {
  namedExports: { io: { emit: () => {}, to: () => ({ emit: () => {} }) } },
});
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: { sendEmail: async () => true },
});

const { buildTestApp, withServer, get, post, put, patch } = await import('./helpers/http.js');
const { startTestMongo, stopTestMongo, syncIndexes, clearCollections } = await import('./helpers/mongo.js');
const { default: User } = await import('../models/User.js');
const { default: Role } = await import('../models/Role.js');
const { default: Order } = await import('../models/Order.js');
const { default: Reservation } = await import('../models/Reservation.js');
const { default: Notification } = await import('../models/Notification.js');
const { ProductKoken } = await import('../models/Product.js');
const { loadRoles, resolveUserPermissions, can } = await import('../utils/roleResolver.js');
const { seesAllRecords, ownRecordsFilter } = await import('../utils/dataScope.js');
const { MODULES, compileGrants, keysAdmitting, keysAdmittingOn, keysForGrant } =
  await import('../config/moduleRegistry.js');

const { default: userRoutes } = await import('../modules/users/user.routes.js');
const { default: orderRoutes } = await import('../modules/orders/order.routes.js');
const { default: reservationRoutes } = await import('../modules/reservations/reservation.routes.js');
const { default: productDetailRoutes } = await import('../modules/inventory/productDetail.routes.js');
const { default: notificationRoutes } = await import('../modules/notifications/notification.routes.js');

const WRITE_ACTIONS = ['create', 'edit', 'delete', 'approve'];

before(async () => {
  delete process.env.PORTAL;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'view-scope-test-secret';
  await startTestMongo();
  await syncIndexes(User, Role, Order, Reservation, Notification);
});
after(stopTestMongo);

beforeEach(async () => {
  await clearCollections();
  await Role.create({ name: 'Super Admin', isSuperAdmin: true, isSystem: true, grants: [], permissions: [] });
  await loadRoles();
});

let seq = 0;

/**
 * The routers under test mount the real `protect`, so a test caller needs a
 * real access token rather than a stubbed `req.user`.
 */
const auth = (user) => ({
  headers: {
    Authorization: `Bearer ${jwt.sign({ id: String(user._id), type: 'access' }, process.env.JWT_SECRET, { expiresIn: '1h' })}`,
  },
});

const account = async (role, extra = {}) => {
  seq += 1;
  return User.create({
    email: `vs${seq}@example.com`,
    password: 'x'.repeat(12),
    user: `A ${role}`,
    role,
    status: 'Active',
    ...extra,
  });
};

/** A role holding exactly the cells given, and an Active account on it. */
const roleWithCells = async (name, grants) => {
  await Role.create({ name, grants, permissions: [] });
  await loadRoles();
  return account(name);
};

// ───────────────────────────────────────────────────────────────────────────
// 1. VIEW NEVER AUTHORISES A WRITE
// ───────────────────────────────────────────────────────────────────────────

describe('a View tick grants no write key', () => {
  test('no cell\'s View action lists a key that any write action also lists', () => {
    const writeKeys = new Set();
    for (const mod of MODULES) {
      for (const sub of mod.submodules) {
        for (const action of WRITE_ACTIONS) {
          for (const key of sub.actions?.[action] ?? []) writeKeys.add(key);
        }
      }
    }

    const offenders = [];
    for (const mod of MODULES) {
      for (const sub of mod.submodules) {
        for (const key of sub.actions?.view ?? []) {
          if (writeKeys.has(key)) offenders.push(`${mod.key}.${sub.key}:view -> ${key}`);
        }
      }
    }
    assert.deepEqual(offenders, [], 'a View box that hands out a write key');
  });

  test('ticking View on any cell satisfies no write cell anywhere', () => {
    const offenders = [];
    for (const mod of MODULES) {
      for (const sub of mod.submodules) {
        if (!sub.actions?.view?.length) continue;
        // Exactly what a role save stores, compiled exactly as the resolver does.
        const held = compileGrants([{ module: mod.key, submodule: sub.key, actions: ['view'] }]);
        for (const m2 of MODULES) {
          for (const s2 of m2.submodules) {
            for (const action of WRITE_ACTIONS) {
              const keys = keysAdmittingOn(s2, action);
              if (keys.length && keys.some((k) => held.has(k))) {
                offenders.push(`${mod.key}.${sub.key}:view -> ${m2.key}.${s2.key}:${action}`);
              }
            }
          }
        }
      }
    }
    assert.deepEqual(offenders, []);
  });

  test('a legacy key still ADMITS where it always did, and is never GRANTED', () => {
    // The mechanism that makes the split need no migration: a stored role
    // holding the old key keeps the screen.
    assert.deepEqual(keysForGrant('administration', 'users', 'view'), ['view_users']);
    assert.ok(keysAdmitting('administration', 'users', 'view').includes('manage_users'));

    const viewOnly = compileGrants([
      { module: 'administration', submodule: 'users', actions: ['view'] },
    ]);
    assert.ok(viewOnly.has('view_users'));
    assert.ok(!viewOnly.has('manage_users'), 'View must not hand out the manage key');
  });

  test('every built-in role keeps every cell it reaches today', async () => {
    // The legacy lists exist so this holds without re-seeding the roles
    // collection. Spot-checks across the three worst offenders.
    const expectations = [
      ['Sales', 'administration', 'customers', ['view', 'create', 'edit']],
      ['Sales', 'sales', 'pricing', ['view', 'edit']],
      ['Sales', 'inventory', 'indent_assignment', ['view', 'create', 'edit']],
      ['Inventory Manager', 'inventory', 'product_content', ['view', 'create', 'edit', 'delete']],
      ['Import Team', 'inventory', 'product_content', ['view', 'create', 'edit', 'delete']],
      ['Customer', 'customer_portal', 'create_booking', ['view', 'create']],
      ['Customer', 'customer_portal', 'booking_history', ['view']],
    ];
    for (const [role, mod, sub, actions] of expectations) {
      for (const action of actions) {
        assert.equal(can({ role }, mod, sub, action), true, `${role} lost ${mod}.${sub}:${action}`);
      }
    }
  });
});

describe('View-only over HTTP refuses the writes', () => {
  const usersApp = () => buildTestApp({
    mount: (a) => a.use('/api/v1/users', userRoutes),
  });

  test('Customer Management View cannot create, edit or reset a password', async () => {
    const viewer = await roleWithCells('Customer Desk Auditor', [
      { module: 'administration', submodule: 'customers', actions: ['view'] },
    ]);
    const target = await account('Customer');

    await withServer(usersApp(), async (url) => {
      const a = auth(viewer);
      assert.equal((await get(url, '/api/v1/users', a)).status, 200, 'may open the screen');

      const created = await post(url, '/api/v1/users', {
        email: 'brand-new@example.com', password: 'x'.repeat(12), user: 'New', role: 'Customer',
      }, a);
      assert.equal(created.status, 403, JSON.stringify(created.body));

      const edited = await patch(url, `/api/v1/users/${target._id}`, { user: 'Renamed' }, a);
      assert.equal(edited.status, 403, JSON.stringify(edited.body));

      const reset = await put(url, `/api/v1/users/${target._id}/password`, { newPassword: 'y'.repeat(12) }, a);
      assert.equal(reset.status, 403, JSON.stringify(reset.body));
    });
  });

  test('Customer Management View does not widen the list to internal accounts', async () => {
    // The specific leak: View compiled to `manage_users`, which is what
    // `canManageAllUsers` asks, so a customer-desk read saw every staff account.
    const viewer = await roleWithCells('Customer Desk Auditor 2', [
      { module: 'administration', submodule: 'customers', actions: ['view'] },
    ]);
    await account('Customer');
    await account('Inventory Manager');

    await withServer(usersApp(), async (url) => {
      const res = await get(url, '/api/v1/users', auth(viewer));
      assert.equal(res.status, 200);
      const roles = new Set(res.body.data.map((u) => u.role));
      assert.ok(!roles.has('Inventory Manager'), 'a customer-desk View must not list staff');
    });
  });

  test('Product Details View reads the list and refuses every write', async () => {
    const viewer = await roleWithCells('Content Auditor', [
      { module: 'inventory', submodule: 'product_content', actions: ['view'] },
    ]);
    const app = buildTestApp({ mount: (a) => a.use('/api/v1/product-details', productDetailRoutes) });
    await withServer(app, async (url) => {
      const a = auth(viewer);
      assert.equal((await get(url, '/api/v1/product-details', a)).status, 200, 'may read');
      const wrote = await put(url, '/api/v1/product-details/K-1', { description: 'x' }, a);
      assert.equal(wrote.status, 403, JSON.stringify(wrote.body));
    });
  });
});

// ───────────────────────────────────────────────────────────────────────────
// 2. VIEW SHOWS THE DATA
// ───────────────────────────────────────────────────────────────────────────

describe('seesAllRecords', () => {
  test('is true for staff and for the wildcard, false for a customer', () => {
    assert.equal(seesAllRecords({ role: 'Super Admin' }), true);
    assert.equal(seesAllRecords({ role: 'Sales' }), true);
    assert.equal(seesAllRecords({ role: 'Inventory Manager' }), true);
    assert.equal(seesAllRecords({ role: 'Customer' }), false);
  });

  test('fails CLOSED on an absent, blank or unknown role', () => {
    assert.equal(seesAllRecords(null), false);
    assert.equal(seesAllRecords({}), false);
    assert.equal(seesAllRecords({ role: '' }), false);
    assert.equal(seesAllRecords({ role: 'Not A Role' }), false);
  });

  test('ownRecordsFilter narrows a customer and leaves staff alone', () => {
    const id = new mongoose.Types.ObjectId();
    assert.deepEqual(ownRecordsFilter({ role: 'Customer', _id: id }, 'customerId'), { customerId: id });
    assert.deepEqual(ownRecordsFilter({ role: 'Sales', _id: id }, 'customerId'), {});
  });

  test('a custom staff role the Super Admin invented reads everything', async () => {
    await Role.create({
      name: 'Desk Reviewer',
      grants: [{ module: 'customer_portal', submodule: 'booking_history', actions: ['view'] }],
    });
    await loadRoles();
    assert.equal(seesAllRecords({ role: 'Desk Reviewer' }), true);
    // ...and holds the read key, and nothing more.
    const perms = resolveUserPermissions({ role: 'Desk Reviewer' });
    assert.deepEqual([...perms].sort(), ['view_orders']);
  });

  test('a custom role marked portalOnly is still held to its own records', async () => {
    await Role.create({
      name: 'Tied Customer', portalOnly: true,
      grants: [{ module: 'customer_portal', submodule: 'booking_history', actions: ['view'] }],
    });
    await loadRoles();
    assert.equal(seesAllRecords({ role: 'Tied Customer' }), false);
  });
});

describe('Booking History with View only', () => {
  const ordersApp = () => buildTestApp({ mount: (a) => a.use('/api/v1/orders', orderRoutes) });

  const booking = async (customer, orderId) => Order.create({
    orderId,
    user: customer._id,
    skuCode: `SKU-${orderId}`,
    brand: 'Koken',
    requestedQty: 1,
    confirmedQty: 1,
    status: 'PO Received',
  });

  test('a staff role with only view_orders sees every customer\'s bookings', async () => {
    // THE REPORTED DEFECT. `view_orders` is what Booking History -> View
    // compiles to; the list used to be scoped by `view_all_bookings`, the sales
    // DESK's key, so this role passed the guard and got an empty table.
    const viewer = await roleWithCells('Booking Auditor', [
      { module: 'customer_portal', submodule: 'booking_history', actions: ['view'] },
    ]);
    const c1 = await account('Customer');
    const c2 = await account('Customer');
    await booking(c1, 'BO-1');
    await booking(c2, 'BO-2');

    await withServer(ordersApp(), async (url) => {
      const res = await get(url, '/api/v1/orders', auth(viewer));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.data.map((o) => o.orderId).sort(), ['BO-1', 'BO-2']);
    });
  });

  test('a customer still sees only their own', async () => {
    const c1 = await account('Customer', { brandAccess: { koken: true } });
    const c2 = await account('Customer', { brandAccess: { koken: true } });
    await booking(c1, 'BO-1');
    await booking(c2, 'BO-2');

    await withServer(ordersApp(), async (url) => {
      const res = await get(url, '/api/v1/orders', auth(c1));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.data.map((o) => o.orderId), ['BO-1']);
    });
  });

  test('a View-only role cannot change a booking it can read', async () => {
    const viewer = await roleWithCells('Booking Auditor 2', [
      { module: 'customer_portal', submodule: 'booking_history', actions: ['view'] },
    ]);
    const c1 = await account('Customer');
    await booking(c1, 'BO-9');

    await withServer(ordersApp(), async (url) => {
      const a = auth(viewer);
      assert.equal((await get(url, '/api/v1/orders', a)).status, 200);
      const res = await put(url, '/api/v1/orders/booking/BO-9/status', { status: 'Dispatched' }, a);
      assert.equal(res.status, 403, JSON.stringify(res.body));
    });
  });
});

describe('Indent History with View only', () => {
  test('a staff role with only view_orders sees every customer\'s indents', async () => {
    const viewer = await roleWithCells('Indent Auditor', [
      { module: 'customer_portal', submodule: 'indent_history', actions: ['view'] },
    ]);
    const c1 = await account('Customer');
    const c2 = await account('Customer');
    let n = 0;
    for (const [c, sku] of [[c1, 'S1'], [c2, 'S2']]) {
      n += 1;
      // A real product row: the handler drops any indent whose SKU it cannot
      // resolve, so a placeholder id would make this pass for the wrong reason.
      const prod = await ProductKoken.create({
        skuCode: sku, availableForSale: 0, totalAvailableQuantity: 0, bookedQuantity: 0,
      });
      await Reservation.create({
        reservationId: `RES-${n}`,
        customerId: c._id, productId: prod._id, skuCode: sku,
        brand: 'Koken', quantity: 5, status: 'Pending',
        reservedBy: c._id, expiryDate: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      });
    }

    const app = buildTestApp({ mount: (a) => a.use('/api/v1/reservations', reservationRoutes) });
    await withServer(app, async (url) => {
      const res = await get(url, '/api/v1/reservations/pending', auth(viewer));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.data.length, 2);
    });
  });

  test('scheduling an indent is the Edit cell, not "is this an admin"', async () => {
    // It was `isSuperAdmin(req.user)` inside the handler — a hardcoded
    // admin-only condition the matrix could not reach, so ticking Edit did
    // nothing. The View-only role must still be refused.
    const viewer = await roleWithCells('Indent Auditor 2', [
      { module: 'customer_portal', submodule: 'indent_history', actions: ['view'] },
    ]);
    const editor = await roleWithCells('Indent Editor', [
      { module: 'customer_portal', submodule: 'indent_history', actions: ['view', 'edit'] },
    ]);

    const app = buildTestApp({ mount: (a) => a.use('/api/v1/reservations', reservationRoutes) });
    await withServer(app, async (url) => {
      assert.equal((await post(url, '/api/v1/reservations/schedule', { lines: [] }, auth(viewer))).status, 403);
      // The editor gets past the PERMISSION gate; the payload is what it then
      // objects to, which is the point — 403 would mean the cell did nothing.
      const allowed = await post(url, '/api/v1/reservations/schedule', { lines: [] }, auth(editor));
      assert.notEqual(allowed.status, 403, JSON.stringify(allowed.body));
    });
  });
});

describe('notifications belong to one person', () => {
  test('an unrestricted account reads its own bell, not everybody\'s', async () => {
    const admin = await account('Super Admin');
    const other = await account('Customer');
    await Notification.create({ user: admin._id, title: 'mine', message: 'm', type: 'order' });
    await Notification.create({ user: other._id, title: 'theirs', message: 'm', type: 'order' });

    const app = buildTestApp({ mount: (a) => a.use('/api/v1/notifications', notificationRoutes) });
    await withServer(app, async (url) => {
      const res = await get(url, '/api/v1/notifications', auth(admin));
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.data.map((n) => n.title), ['mine']);
    });
  });

  test('"mark all read" clears only the caller\'s', async () => {
    const admin = await account('Super Admin');
    const other = await account('Customer');
    await Notification.create({ user: admin._id, title: 'mine', message: 'm', type: 'order' });
    await Notification.create({ user: other._id, title: 'theirs', message: 'm', type: 'order' });

    const app = buildTestApp({ mount: (a) => a.use('/api/v1/notifications', notificationRoutes) });
    await withServer(app, async (url) => {
      assert.equal((await put(url, '/api/v1/notifications/mark-read', {}, auth(admin))).status, 200);
    });
    assert.equal((await Notification.findOne({ user: other._id }).lean()).read, false);
    assert.equal((await Notification.findOne({ user: admin._id }).lean()).read, true);
  });
});
