/**
 * MSIL picklist access after the Supply Date (utils/picklistAccess.js).
 *
 * After an MSIL booking's Supply Date its customer sees on the picklist only
 * the SKUs an admin approved, until the day the admin chose. One request covers
 * every SKU not already pending or approved; the desk decides each SKU.
 * Non-MSIL customers, bookings with no Supply Date and staff are untouched.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { startTestReplSet, stopTestMongo, clearCollections } from './helpers/mongo.js';

mock.module(new URL('../server.js', import.meta.url).href, {
  namedExports: { io: { emit: () => {}, to: () => ({ emit: () => {} }) } },
});
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: { sendEmail: async () => true },
});

const { default: Order } = await import('../models/Order.js');
const { default: User } = await import('../models/User.js');
const { default: Location } = await import('../models/Location.js');
const { default: Notification } = await import('../models/Notification.js');
const { default: InventoryConfig } = await import('../models/InventoryConfig.js');
const { default: PicklistAccessRequest } = await import('../models/PicklistAccessRequest.js');
const { ProductKoken } = await import('../models/Product.js');
const { picklistAccess, skuAccessState } = await import('../utils/picklistAccess.js');
const { parseIstDay, istYmd } = await import('../utils/businessDay.js');
const { createDirectBooking } = await import('../modules/reservations/reservation.controller.js');
const { getPicklistAccess, requestPicklistAccess } = await import('../modules/orders/order.controller.js');
const { getBookings, getPicklistRequests, decidePicklistRequestLine } = await import('../modules/sales/sales.controller.js');
const { errorHandler } = await import('../middlewares/errorHandler.js');

const DAY = 864e5;
const ADMIN = { _id: new mongoose.Types.ObjectId(), user: 'Desk', role: 'Super Admin', permissions: ['*'] };

before(async () => { await startTestReplSet(); });
after(async () => { await stopTestMongo(); });
beforeEach(async () => {
  await clearCollections();
  await Location.create({ code: 'MAIN', name: 'Main', isDefault: true, active: true });
  await InventoryConfig.create({ scope: 'global', indentAssignmentMode: 'auto', effectiveFrom: new Date(0) });
  await User.create({ email: 'admin@example.com', password: 'x', user: 'Admin', role: 'Admin' });
});

const call = async (handler, req) => {
  const res = { statusCode: 200, payload: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.payload = b; return res; };
  const full = { body: {}, params: {}, query: {}, headers: {}, method: 'POST', originalUrl: '/test', ...req };
  let err = null;
  await handler(full, res, (e) => { err = e; });
  if (err) {
    const log = console.error;
    console.error = () => {};
    try { errorHandler(err, full, res, () => {}); } finally { console.error = log; }
  }
  return res;
};

let seq = 0;
const customer = async (category = 'MSIL') => (await User.create({
  email: `c${++seq}@example.com`, password: 'x', user: `Customer ${seq}`, company: `Co ${seq}`,
  role: 'Customer', customerCategory: category, brandAccess: { koken: true }, moq: 'SKIP',
})).toObject();

const product = (sku, units = 50) => ProductKoken.create({
  skuCode: sku, availableForSale: units, totalAvailableQuantity: units, bookedQuantity: 0,
});

/** Book 1 of each product, all in stock. */
const book = async (user, products) => {
  const res = await call(createDirectBooking, {
    user, body: { items: products.map((p) => ({ productId: String(p._id), quantity: 1 })) },
  });
  assert.equal(res.statusCode < 300, true, JSON.stringify(res.payload));
  return res.payload.data.orderId;
};

const ymd = (offset) => istYmd(new Date(Date.now() + offset * DAY));
/** Written straight to the rows, as the desk's Supply Date save does. */
const setSupplyDate = (orderId, offset) =>
  Order.updateMany({ orderId }, { $set: { msilSupplyDate: parseIstDay(ymd(offset)) } });

const access = async (user, orderId) => call(getPicklistAccess, { user, params: { orderId }, method: 'GET' });
const ask = async (user, orderId, note) => call(requestPicklistAccess, { user, params: { orderId }, body: { note } });
const decide = (requestId, skuCode, body, user = ADMIN) =>
  call(decidePicklistRequestLine, { user, params: { requestId: String(requestId), skuCode }, body });

describe('the rule', () => {
  const msil = { customerCategory: 'MSIL' };
  const supplyDate = parseIstDay('2026-12-20');

  test('does not apply to non-MSIL customers or without a Supply Date', () => {
    assert.deepEqual(picklistAccess({ customer: { customerCategory: 'Customer' }, supplyDate, skuCodes: ['A'] }), { applies: false });
    assert.deepEqual(picklistAccess({ customer: msil, supplyDate: null, skuCodes: ['A'] }), { applies: false });
  });

  test('open through the whole Supply Date, closed after it', () => {
    const lastMinute = new Date('2026-12-20T23:59:00+05:30');
    const nextDay = new Date('2026-12-21T00:00:01+05:30');
    const before = picklistAccess({ customer: msil, supplyDate, skuCodes: ['A', 'B'], now: lastMinute });
    assert.equal(before.open, true);
    assert.deepEqual(before.approvedSkus, ['A', 'B']);
    assert.equal(before.canRequest, false);
    const afterIt = picklistAccess({ customer: msil, supplyDate, skuCodes: ['A', 'B'], now: nextDay });
    assert.equal(afterIt.open, false);
    assert.deepEqual(afterIt.approvedSkus, []);
    assert.equal(afterIt.canRequest, true);
  });

  test('per SKU: newest request decides; an approval ends at its day', () => {
    const now = new Date('2026-12-22T10:00:00+05:30');
    const requests = [
      { requestedAt: new Date('2026-12-21'), lines: [
        { skuCode: 'A', status: 'Approved', accessUntil: new Date('2026-12-21T23:59:59+05:30') },
        { skuCode: 'B', status: 'Rejected', reason: 'No' },
      ] },
      { requestedAt: new Date('2026-12-22'), lines: [{ skuCode: 'B', status: 'Approved', accessUntil: new Date('2026-12-25T23:59:59+05:30') }] },
    ];
    assert.equal(skuAccessState('A', requests, now).state, 'expired');
    assert.equal(skuAccessState('B', requests, now).state, 'approved');
    assert.equal(skuAccessState('C', requests, now).state, 'none');
    const out = picklistAccess({ customer: msil, supplyDate, skuCodes: ['A', 'B', 'C'], requests, now });
    assert.deepEqual(out.approvedSkus, ['B']);
    assert.equal(out.canRequest, true);
  });
});

describe('customer and desk', () => {
  test('before the Supply Date the picklist is open and nothing can be requested', async () => {
    const c = await customer();
    const orderId = await book(c, [await product('PA-1')]);
    await setSupplyDate(orderId, 3);
    const res = await access(c, orderId);
    assert.equal(res.payload.data.applies, true);
    assert.equal(res.payload.data.open, true);
    assert.equal((await ask(c, orderId)).statusCode, 400);
  });

  test('non-MSIL bookings, and MSIL ones with no date, are untouched', async () => {
    const regular = await customer('Customer');
    const o1 = await book(regular, [await product('PB-1')]);
    await setSupplyDate(o1, -3);
    assert.deepEqual((await access(regular, o1)).payload.data, { applies: false });
    assert.equal((await ask(regular, o1)).statusCode, 400);

    const msil = await customer();
    const o2 = await book(msil, [await product('PB-2')]);
    assert.deepEqual((await access(msil, o2)).payload.data, { applies: false });
  });

  test('staff are never restricted; another customer gets a 404', async () => {
    const c = await customer();
    const orderId = await book(c, [await product('PC-1')]);
    await setSupplyDate(orderId, -2);
    assert.deepEqual((await access(ADMIN, orderId)).payload.data, { applies: false });
    const other = await customer();
    assert.equal((await access(other, orderId)).statusCode, 404);
    assert.equal((await ask(other, orderId)).statusCode, 404);
  });

  test('after the date: request all SKUs, desk approves one and rejects one', async () => {
    const c = await customer();
    const orderId = await book(c, [await product('PD-1'), await product('PD-2')]);
    await setSupplyDate(orderId, -2);

    const locked = (await access(c, orderId)).payload.data;
    assert.equal(locked.open, false);
    assert.deepEqual(locked.approvedSkus, []);
    assert.equal(locked.canRequest, true);

    const sent = await ask(c, orderId, 'Need it for the dock');
    assert.equal(sent.statusCode, 201);
    assert.deepEqual(sent.payload.data.skus.map((s) => s.state), ['pending', 'pending']);
    assert.equal(sent.payload.data.canRequest, false);
    assert.equal((await ask(c, orderId)).statusCode, 409, 'nothing left to ask for');
    const told = await Notification.findOne({ title: 'Picklist access requested' }).lean();
    assert.ok(told, 'the desk is told');
    assert.match(told.message, /Remark: "Need it for the dock"/, 'with the customer\'s remark');

    const [request] = (await call(getPicklistRequests, { user: ADMIN, params: { orderId } })).payload.data;
    assert.equal(request.note, 'Need it for the dock');
    assert.deepEqual(request.lines.map((l) => l.skuCode).sort(), ['PD-1', 'PD-2']);

    // The desk list counts it and filters to it.
    const list = (await call(getBookings, { user: ADMIN, query: { status: 'picklist-requests' } })).payload;
    assert.equal(list.meta.picklistRequests, 1);
    assert.deepEqual(list.data.map((b) => b.orderId), [orderId]);
    assert.equal(list.data[0].picklistRequests, 2);

    assert.equal((await decide(request._id, 'PD-1', { decision: 'approve', accessUntil: ymd(-1) })).statusCode, 400, 'past end date');
    assert.equal((await decide(request._id, 'PD-1', { decision: 'approve' })).statusCode, 400, 'end date required');
    assert.equal((await decide(request._id, 'PD-1', { decision: 'approve', accessUntil: ymd(2) })).statusCode, 200);
    assert.equal((await decide(request._id, 'PD-2', { decision: 'reject', reason: 'Too late' })).statusCode, 200);
    assert.equal((await decide(request._id, 'PD-2', { decision: 'approve', accessUntil: ymd(2) })).statusCode, 409, 'already decided');

    const after = (await access(c, orderId)).payload.data;
    assert.deepEqual(after.approvedSkus, ['PD-1']);
    assert.equal(after.skus.find((s) => s.skuCode === 'PD-2').reason, 'Too late');
    assert.equal(after.canRequest, true, 'the rejected SKU may be asked for again');
    assert.equal(await Notification.countDocuments({ user: c._id, title: /Picklist access/ }), 2);

    const done = (await call(getBookings, { user: ADMIN, query: { status: 'all' } })).payload;
    assert.equal(done.meta.picklistRequests, 0);
    assert.equal(await PicklistAccessRequest.countDocuments({ hasPending: true }), 0);
  });

  test('an approval stops at the end of its day', async () => {
    const c = await customer();
    const orderId = await book(c, [await product('PE-1')]);
    await setSupplyDate(orderId, -5);
    await ask(c, orderId);
    const request = await PicklistAccessRequest.findOne({ orderId });
    await decide(request._id, 'PE-1', { decision: 'approve', accessUntil: ymd(0) });
    assert.deepEqual((await access(c, orderId)).payload.data.approvedSkus, ['PE-1']);
    // Move the approval into the past.
    await PicklistAccessRequest.updateOne({ _id: request._id }, { $set: { 'lines.0.accessUntil': new Date(Date.now() - DAY) } });
    const later = (await access(c, orderId)).payload.data;
    assert.deepEqual(later.approvedSkus, []);
    assert.equal(later.skus[0].state, 'expired');
    assert.equal(later.canRequest, true);
  });
});
