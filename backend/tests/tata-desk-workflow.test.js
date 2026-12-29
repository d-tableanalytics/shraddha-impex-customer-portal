/**
 * TATA PARTIAL DISPATCH FROM THE SALES DESK — END TO END, AS ADMIN AND AS SALES.
 *
 * The business example, driven through the REAL route stacks (the permission
 * middleware and the controllers exactly as order.routes.js / sales.routes.js
 * mount them; only token parsing is skipped): a Tata customer books 20 units
 * — once directly, once through Sales booking on the customer's behalf — the
 * booking appears on the Sales Desk, the PO is raised, and three partial
 * picklists of 12, 5 and 3 are generated against the ONE original booking,
 * then dispatched and delivered.
 *
 * At every step: the eligible quantity the desk would offer, the picklist's
 * reference / number / creator, the parent booking's status, and the stock —
 * which must not move after the PO.
 */
import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';

import { startTestReplSet, stopTestMongo, clearCollections } from './helpers/mongo.js';

process.env.IMS_LEDGER_POSTING = 'sync';

mock.module(new URL('../server.js', import.meta.url).href, {
  namedExports: { io: { emit: () => {}, to: () => ({ emit: () => {} }) } },
});
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: { sendEmail: async () => true },
});

const { default: Order } = await import('../models/Order.js');
const { default: User } = await import('../models/User.js');
const { default: Location } = await import('../models/Location.js');
const { default: InventoryConfig } = await import('../models/InventoryConfig.js');
const { default: AuditLog } = await import('../models/AuditLog.js');
const { default: StockMovement } = await import('../models/StockMovement.js');
const { ProductKoken } = await import('../models/Product.js');
const { createDirectBooking, createReservation, confirmBooking } = await import('../modules/reservations/reservation.controller.js');
const { protect } = await import('../middlewares/auth.js');
const { errorHandler } = await import('../middlewares/errorHandler.js');
const { default: orderRouter } = await import('../modules/orders/order.routes.js');
const { default: salesRouter } = await import('../modules/sales/sales.routes.js');

before(async () => { await startTestReplSet(); });
after(async () => { await stopTestMongo(); });
beforeEach(async () => {
  await clearCollections();
  await Location.create({ code: 'MAIN', name: 'Main', isDefault: true, active: true });
  await InventoryConfig.create({ scope: 'global', indentAssignmentMode: 'auto', effectiveFrom: new Date(0) });
});

const mkRes = () => {
  const res = { statusCode: 200, payload: null, on: () => {} };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.payload = b; return res; };
  return res;
};

/** Run one route exactly as its router mounts it, minus `protect`. */
const route = async (router, method, path, req) => {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
  assert.ok(layer, `no ${method.toUpperCase()} ${path}`);
  const res = mkRes();
  const full = {
    body: {}, params: {}, query: {}, headers: {}, method: method.toUpperCase(), originalUrl: path, ip: '127.0.0.1', ...req,
  };
  for (const { handle } of layer.route.stack) {
    if (handle === protect) continue;
    let nexted = false;
    let err = null;
    await handle(full, res, (e) => { nexted = true; err = e || null; });
    if (err) { errorHandler(err, full, res, () => {}); return res; }
    if (!nexted) return res;
  }
  return res;
};
const call = async (handler, req) => {
  const res = mkRes();
  const full = { body: {}, params: {}, query: {}, headers: {}, method: 'POST', originalUrl: '/t', ...req };
  let err = null;
  await handler(full, res, (e) => { err = e; });
  if (err) errorHandler(err, full, res, () => {});
  return res;
};

let n = 0;
const account = async (over) => (await User.create({
  email: `u${++n}@example.com`, password: 'x', status: 'Active', brandAccess: { koken: true }, moq: 'SKIP', ...over,
})).toObject();
const accounts = {
  Admin: () => account({ user: 'Admin One', role: 'Super Admin' }),
  Sales: () => account({ user: 'Sales Person A', company: 'Shraddha Impex', role: 'Sales' }),
};
const tataCustomer = () => account({ user: 'Tata Buyer', customerName: 'Tata Motors', company: 'Tata Motors Ltd', role: 'Customer', customerCategory: 'TATA' });

const snapshot = async (id) => {
  const p = await ProductKoken.findById(id).lean();
  return { available: p.availableForSale, physical: p.totalAvailableQuantity, booked: p.bookedQuantity };
};

/** The desk's own reading of the booking: what the drawer renders from. */
const deskView = async (staff, orderId) => {
  const res = await route(salesRouter, 'get', '/bookings/:orderId', { user: staff, params: { orderId } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  return res.payload.data;
};
const picklistView = async (staff, orderId) => {
  const res = await route(orderRouter, 'get', '/booking/:orderId/partial-picklist', { user: staff, params: { orderId } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  return res.payload.data;
};
const generate = (staff, orderId, lineId, quantity, date, remarks) => route(orderRouter, 'post', '/booking/:orderId/partial-picklist', {
  user: staff, params: { orderId }, body: { lines: [{ lineId, quantity }], requestedDispatchDate: date, remarks },
});
const moveBatch = (staff, orderId, at, status) => route(orderRouter, 'put', '/booking/:orderId/allocation-batches/status', {
  user: staff, params: { orderId }, body: { at, status },
});

/** A Tata booking of 20, placed `how` ('direct' by the customer, or 'on-behalf' by `staff`). */
const tataBooking = async (how, staff, p) => {
  const tata = await tataCustomer();
  if (how === 'direct') {
    const res = await call(createDirectBooking, { user: tata, body: { items: [{ productId: String(p._id), quantity: 20 }] } });
    assert.ok(res.payload?.data?.orderId, JSON.stringify(res.payload));
    return { tata, orderId: res.payload.data.orderId };
  }
  const added = await call(createReservation, { user: staff, body: { productId: String(p._id), quantity: 20, customerId: String(tata._id) } });
  assert.ok([200, 201].includes(added.statusCode), JSON.stringify(added.payload));
  const res = await call(confirmBooking, { user: staff, body: { customerId: String(tata._id) } });
  const orderId = res.payload?.data?.orderId || res.payload?.orderId || res.payload?.data?.order?.orderId;
  assert.ok(orderId, JSON.stringify(res.payload));
  return { tata, orderId };
};

for (const [who, how] of [['Admin', 'direct'], ['Sales', 'on-behalf']]) {
  describe(`${who}: a Tata booking of 20 dispatched as 12, 5 and 3 (${how} booking)`, () => {
    test('one booking, three partial picklists, nothing moves after the PO, done only when all 20 are out', async () => {
      const staff = await accounts[who]();
      const p = await ProductKoken.create({
        skuCode: `TD-${who}`, description: 'Hex Socket 10mm', availableForSale: 100, totalAvailableQuantity: 100, bookedQuantity: 0,
      });
      const { orderId } = await tataBooking(how, staff, p);
      assert.deepEqual(await snapshot(p._id), { available: 80, physical: 100, booked: 20 }, 'the full 20 reserved once');

      // On the Sales Desk, like any booking.
      const list = await route(salesRouter, 'get', '/bookings', { user: staff, query: { status: 'pending' } });
      assert.equal(list.statusCode, 200, JSON.stringify(list.payload));
      assert.ok(list.payload.data.some((b) => b.orderId === orderId), 'listed on the desk awaiting its PO');

      // Before the PO there is nothing to pick.
      const early = await generate(staff, orderId, String((await Order.findOne({ orderId }))._id), 12, '2026-12-20');
      assert.equal(early.statusCode, 409, 'no partial picklist before the PO');

      const po = await route(orderRouter, 'put', '/:orderId/po', { user: staff, params: { orderId }, body: { poNumber: `PO-${who}-1` } });
      assert.equal(po.statusCode, 200, JSON.stringify(po.payload));
      const afterPo = await snapshot(p._id);
      assert.deepEqual(afterPo, { available: 80, physical: 80, booked: 0 }, 'stock leaves at PO');
      const ledgerAfterPo = await StockMovement.countDocuments({ skuCode: p.skuCode });

      const desk = await deskView(staff, orderId);
      const line = desk.lines[0];
      assert.equal(line.productName, 'Hex Socket 10mm', 'the dialog lists the product by name');
      assert.equal(line.bookedQty, 20);
      assert.equal(line.confirmedQty, 20);
      const lineId = String(line.id);

      // ── Partial Dispatch 1: 12 of 20 ────────────────────────────────────
      let view = await picklistView(staff, orderId);
      assert.equal(view.lines[0].eligibleForPicklistQty, 20);
      const first = await generate(staff, orderId, lineId, 12, '2026-12-20', 'Pune plant, gate 3');
      assert.equal(first.statusCode, 201, JSON.stringify(first.payload));
      assert.equal(first.payload.data.batch, 1);
      assert.equal(first.payload.data.reference, `${orderId}-PD1`);
      assert.equal(first.payload.data.createdByName, staff.user);
      view = await picklistView(staff, orderId);
      assert.equal(view.lines[0].eligibleForPicklistQty, 8, '20 − 12 = 8 left to schedule');
      assert.equal(view.lines[0].dispatchedQty, 0, 'generating is not dispatching');

      // More than what is left is refused by the server, whatever the screen sent.
      assert.equal((await generate(staff, orderId, lineId, 9, '2026-12-22')).statusCode, 409);

      // ── Partial Dispatch 2: 5 of the 8 ──────────────────────────────────
      const second = await generate(staff, orderId, lineId, 5, '2026-12-22');
      assert.equal(second.statusCode, 201, JSON.stringify(second.payload));
      assert.equal(second.payload.data.reference, `${orderId}-PD2`);
      view = await picklistView(staff, orderId);
      assert.equal(view.lines[0].eligibleForPicklistQty, 3, '8 − 5 = 3');

      // ── Partial Dispatch 3: the last 3 ─────────────────────────────────
      const third = await generate(staff, orderId, lineId, 3, '2026-12-24');
      assert.equal(third.statusCode, 201, JSON.stringify(third.payload));
      assert.equal(third.payload.data.reference, `${orderId}-PD3`);
      view = await picklistView(staff, orderId);
      assert.equal(view.lines[0].eligibleForPicklistQty, 0);
      assert.equal((await generate(staff, orderId, lineId, 1, '2026-12-25')).statusCode, 409, 'nothing left to put on a picklist');

      // History on the booking: three picklists, each with its own reference,
      // date, creator and status, all against the one booking and PO.
      assert.deepEqual(view.batches.map((b) => [b.reference, b.quantity, b.status]), [
        [`${orderId}-PD1`, 12, 'PO Received'],
        [`${orderId}-PD2`, 5, 'PO Received'],
        [`${orderId}-PD3`, 3, 'PO Received'],
      ]);
      assert.ok(view.batches.every((b) => b.createdByName === staff.user && b.createdAt));
      assert.equal(view.poNumber, `PO-${who}-1`);
      assert.equal(view.batches[0].remarks, 'Pune plant, gate 3');
      assert.equal(await Order.countDocuments({ orderId }), 1, 'no booking per partial dispatch');
      const deskAllocations = (await deskView(staff, orderId)).lines[0].allocations;
      assert.ok(deskAllocations.every((a) => a.source === 'split' && a.createdByName === staff.user));

      // Nothing moved for any of it.
      assert.deepEqual(await snapshot(p._id), afterPo);
      assert.equal(await StockMovement.countDocuments({ skuCode: p.skuCode }), ledgerAfterPo, 'no ledger rows for picklists');

      // ── Dispatch them one by one: the booking stays open until the last ──
      assert.equal((await moveBatch(staff, orderId, first.payload.data.at, 'Dispatched')).statusCode, 200);
      assert.equal((await Order.findOne({ orderId }).lean()).status, 'PO Received', '12 of 20 out: still open');
      assert.equal((await moveBatch(staff, orderId, second.payload.data.at, 'Dispatched')).statusCode, 200);
      assert.equal((await Order.findOne({ orderId }).lean()).status, 'PO Received', '17 of 20 out: still open');
      assert.equal((await moveBatch(staff, orderId, third.payload.data.at, 'Dispatched')).statusCode, 200);
      assert.equal((await Order.findOne({ orderId }).lean()).status, 'Dispatched', 'all 20 out: Dispatched');

      for (const b of [first, second, third]) {
        assert.equal((await moveBatch(staff, orderId, b.payload.data.at, 'Delivered')).statusCode, 200);
      }
      assert.equal((await Order.findOne({ orderId }).lean()).status, 'Delivered');
      assert.deepEqual(await snapshot(p._id), afterPo, 'dispatch and delivery moved no stock either');
      assert.equal(await StockMovement.countDocuments({ skuCode: p.skuCode }), ledgerAfterPo);

      // Traceable: each generation and status change is in the audit trail.
      const generated = await AuditLog.find({ action: 'Partial Picklist Generated', 'meta.orderId': orderId }).lean();
      assert.deepEqual(generated.map((a) => a.meta.reference).sort(), [1, 2, 3].map((i) => `${orderId}-PD${i}`));
      assert.equal(await AuditLog.countDocuments({ action: 'Partial Picklist Status Updated', 'meta.orderId': orderId }), 6);
    });
  });
}

describe('Sales Desk: cancelling a pending picklist and picking again', () => {
  test('the cancelled 5 become eligible on the same booking, never general stock', async () => {
    const staff = await accounts.Sales();
    const p = await ProductKoken.create({ skuCode: 'TD-C', availableForSale: 100, totalAvailableQuantity: 100, bookedQuantity: 0 });
    const { orderId } = await tataBooking('direct', staff, p);
    await route(orderRouter, 'put', '/:orderId/po', { user: staff, params: { orderId }, body: { poNumber: 'PO-C' } });
    const lineId = String((await Order.findOne({ orderId }))._id);
    await generate(staff, orderId, lineId, 12, '2026-12-20');
    const second = await generate(staff, orderId, lineId, 5, '2026-12-22');
    const before = await snapshot(p._id);

    const seq = second.payload.data.lines[0].seq;
    const cancelled = await route(orderRouter, 'delete', '/booking/:orderId/partial-picklist/:lineId/:seq', {
      user: staff, params: { orderId, lineId, seq: String(seq) }, body: { reason: 'customer postponed' },
    });
    assert.equal(cancelled.statusCode, 200, JSON.stringify(cancelled.payload));
    assert.equal((await picklistView(staff, orderId)).lines[0].eligibleForPicklistQty, 8);
    assert.deepEqual(await snapshot(p._id), before, 'no stock returned to the pool');

    // Edit a pending picklist: 12 → 10 frees 2 more for later.
    const firstAt = (await picklistView(staff, orderId)).batches[0].at;
    const edited = await route(orderRouter, 'patch', '/booking/:orderId/partial-picklist', {
      user: staff, params: { orderId }, body: { at: firstAt, lines: [{ lineId, quantity: 10 }], requestedDispatchDate: '2026-12-21' },
    });
    assert.equal(edited.statusCode, 200, JSON.stringify(edited.payload));
    assert.equal((await picklistView(staff, orderId)).lines[0].eligibleForPicklistQty, 10);
    const again = await generate(staff, orderId, lineId, 10, '2026-12-28');
    assert.equal(again.payload.data.reference, `${orderId}-PD3`, 'numbering continues past the cancelled one');
    assert.deepEqual(await snapshot(p._id), before);
  });
});

describe('only Tata, and only whoever holds the key', () => {
  test('a Regular booking has no partial picklists; a customer and a picklist-less role are refused', async () => {
    const staff = await accounts.Sales();
    const p = await ProductKoken.create({ skuCode: 'TD-R', availableForSale: 50, totalAvailableQuantity: 50, bookedQuantity: 0 });
    const regular = await account({ user: 'Reg', company: 'Reg Co', role: 'Customer', customerCategory: 'Customer' });
    const booked = await call(createDirectBooking, { user: regular, body: { items: [{ productId: String(p._id), quantity: 5 }] } });
    const orderId = booked.payload.data.orderId;
    await route(orderRouter, 'put', '/:orderId/po', { user: staff, params: { orderId }, body: { poNumber: 'PO-R' } });
    const lineId = String((await Order.findOne({ orderId }))._id);
    const refused = await generate(staff, orderId, lineId, 2, '2026-12-20');
    assert.ok([400, 409].includes(refused.statusCode), `regular booking refused (${refused.statusCode})`);

    const tp = await ProductKoken.create({ skuCode: 'TD-T', availableForSale: 50, totalAvailableQuantity: 50, bookedQuantity: 0 });
    const { tata, orderId: tataOrder } = await tataBooking('direct', staff, tp);
    await route(orderRouter, 'put', '/:orderId/po', { user: staff, params: { orderId: tataOrder }, body: { poNumber: 'PO-T' } });
    const tataLine = String((await Order.findOne({ orderId: tataOrder }))._id);
    assert.equal((await generate(tata, tataOrder, tataLine, 2, '2026-12-20')).statusCode, 403, 'the customer cannot');

    const dispatchOnly = await account({
      user: 'Dispatcher', role: 'Sales', accessMode: 'user', userPermissions: ['manage_orders', 'view_all_bookings'], userGrants: [],
    });
    assert.equal((await generate(dispatchOnly, tataOrder, tataLine, 2, '2026-12-20')).statusCode, 403, 'manage_orders alone cannot generate');

    const pickerOnly = await account({
      user: 'Picker', role: 'Sales', accessMode: 'user', userPermissions: ['generate_partial_picklist', 'view_all_bookings'], userGrants: [],
    });
    const made = await generate(pickerOnly, tataOrder, tataLine, 2, '2026-12-20');
    assert.equal(made.statusCode, 201, JSON.stringify(made.payload));
    assert.equal((await moveBatch(pickerOnly, tataOrder, made.payload.data.at, 'Dispatched')).statusCode, 403,
      'generating a picklist grants no right to dispatch it');
  });
});
