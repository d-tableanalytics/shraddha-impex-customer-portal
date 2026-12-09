/**
 * The BUSINESS RULES on an indent-line edit: MOQ and brand access.
 *
 * Kept apart from indent-line-edit-e2e.test.js, whose customers are all
 * deliberately MOQ-exempt and single-brand so that the inventory assertions in
 * that file are never clouded by a validation refusal. These two rules need
 * the opposite fixture, so they get their own.
 *
 * Both are rules the BOOKED line path already applies. The point of testing
 * them here is that an indent line is still the customer's demand, and a desk
 * that can route around MOQ or brand access by typing into the Indents table
 * instead of the booking table has not been stopped by either rule.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { startTestReplSet, stopTestMongo, clearCollections } from './helpers/mongo.js';
import { startServer } from './helpers/http.js';

let UserModel = null;
mock.module(new URL('../server.js', import.meta.url).href, {
  namedExports: { io: { emit: () => {}, to: () => ({ emit: () => {} }) } },
});
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: { sendEmail: async () => true },
});
mock.module(new URL('../middlewares/auth.js', import.meta.url).href, {
  namedExports: {
    protect: async (req, res, next) => {
      const id = req.headers['x-test-user'];
      const user = id && mongoose.isValidObjectId(id) ? await UserModel.findById(id).lean() : null;
      if (!user) return res.status(401).json({ success: false, message: 'Not authorized.' });
      req.user = { ...user, id: String(user._id) };
      return next();
    },
  },
});

const { default: app } = await import('../app.js');
const { default: User } = await import('../models/User.js');
UserModel = User;
const { default: Reservation } = await import('../models/Reservation.js');
const { default: Location } = await import('../models/Location.js');
const { default: InventoryConfig } = await import('../models/InventoryConfig.js');
const { createProductModel } = await import('../models/Product.js');
const { seedBrands } = await import('../utils/brandRegistry.js');

let server;
let U;

before(async () => {
  await startTestReplSet();
  server = await startServer(app);
});
after(async () => {
  await server?.close();
  await stopTestMongo();
});

let seq = 0;
const mkUser = async (role, extra = {}) => (await User.create({
  email: `${role.replace(/\s/g, '').toLowerCase()}${++seq}@example.com`,
  password: 'x'.repeat(12),
  user: `${role} ${seq}`, company: `${role} Co ${seq}`, role, ...extra,
})).toObject();

const http = async (method, url, who, body) => {
  const headers = who ? { 'x-test-user': String(who._id) } : {};
  let payload;
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(`${server.url}${url}`, { method, headers, body: payload });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const GET = (url, who) => http('GET', url, who);
const POST = (url, who, body) => http('POST', url, who, body);
const PATCH = (url, who, body) => http('PATCH', url, who, body);

beforeEach(async () => {
  await clearCollections();
  await seedBrands();
  await Location.create({ code: 'MAIN', name: 'Main', isDefault: true, active: true });
  await InventoryConfig.create({
    scope: 'global', indentAssignmentMode: 'manual', effectiveFrom: new Date(0),
  });
  U = {
    admin: await mkUser('Admin'),
    // MOQ Applicable, with a customer-level Multiple of 10.
    strict: await mkUser('Customer', {
      brandAccess: { koken: true }, moqMode: 'APPLICABLE', moqValue: 10,
    }),
    // Access to Koken only — used to prove a swap cannot move a booking onto a
    // brand its owner cannot open.
    kokenOnly: await mkUser('Customer', {
      brandAccess: { koken: true }, moq: 'SKIP',
    }),
  };
});

const product = (brand, sku, units, extra = {}) => createProductModel(brand).create({
  skuCode: sku, availableForSale: units, totalAvailableQuantity: units, bookedQuantity: 0, ...extra,
});

const book = async (who, p, qty) => {
  const res = await POST('/api/v1/reservations/direct-booking', who, {
    items: [{ productId: String(p._id), quantity: qty }],
  });
  assert.ok(res.status < 300, `booking failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data.orderId || res.body.data.indentId.replace(/^PI-/, 'BO-');
};

const lineFor = async (orderId, sku) => {
  const res = await GET(`/api/v1/sales/bookings/${encodeURIComponent(orderId)}`, U.admin);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const line = (res.body.data.indent?.lines ?? []).find((l) => l.skuCode === sku);
  assert.ok(line, `no open indent line for ${sku}`);
  return line;
};

const editUrl = (orderId, reservationId) =>
  `/api/v1/sales/bookings/${encodeURIComponent(orderId)}/indents/${encodeURIComponent(reservationId)}`;

// ─────────────────────────────────────────────────────────────────────────────
describe('MOQ applies to the indent, as it does to the booking', () => {
  test('a quantity off the customer\'s Multiple is refused', async () => {
    const p = await product('Koken', 'SKU-Z', 0);
    const orderId = await book(U.strict, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    const res = await PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 45 });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /multiple of 10/);
    assert.equal((await lineFor(orderId, 'SKU-Z')).quantity, 40, 'the refusal changes nothing');
  });

  test('a quantity on the Multiple is accepted', async () => {
    const p = await product('Koken', 'SKU-Z', 0);
    const orderId = await book(U.strict, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    const res = await PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 60 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await lineFor(orderId, 'SKU-Z')).quantity, 60);
  });

  /**
   * The rule is read off the customer the BOOKING belongs to, never the person
   * typing. The desk amending this booking is an Admin with no Multiple of
   * their own; if the check took the actor, every one of these edits would
   * pass and the customer's configuration would mean nothing at the desk.
   */
  test('the Multiple comes from the customer, not the Admin doing the typing', async () => {
    const p = await product('Koken', 'SKU-Z', 0);
    const orderId = await book(U.strict, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    const res = await PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 7 });
    assert.equal(res.status, 400, "the Admin's own exemption must not leak onto the customer's line");
  });

  test('a SKU swap is checked against the new SKU', async () => {
    const p = await product('Koken', 'SKU-Z', 0);
    await product('Koken', 'SKU-NEW', 0);
    const orderId = await book(U.strict, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    const bad = await PATCH(editUrl(orderId, line.reservationId), U.admin, {
      skuCode: 'SKU-NEW', quantity: 33,
    });
    assert.equal(bad.status, 400);
    assert.match(bad.body.message, /SKU-NEW/, 'the message names the SKU being set');

    const good = await PATCH(editUrl(orderId, line.reservationId), U.admin, {
      skuCode: 'SKU-NEW', quantity: 30,
    });
    assert.equal(good.status, 200, JSON.stringify(good.body));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('brand access', () => {
  /**
   * A booking carrying a brand its owner cannot open is a line that vanishes
   * from the customer's portal while still counting as demand in procurement's
   * queue — owed to somebody who cannot see that they are owed it.
   */
  test('a swap onto a brand the customer cannot access is refused', async () => {
    const p = await product('Koken', 'SKU-Z', 0);
    const other = await product('BIX', 'BIX-1', 0);
    assert.ok(other, 'the second brand must exist for this test to mean anything');

    const orderId = await book(U.kokenOnly, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    const res = await PATCH(editUrl(orderId, line.reservationId), U.admin, { skuCode: 'BIX-1' });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.match(res.body.message, /does not have access/);

    const row = await Reservation.findOne({ reservationId: line.reservationId }).lean();
    assert.equal(row.skuCode, 'SKU-Z', 'the refusal leaves the line on its original SKU');
    assert.equal(row.quantity, 40);
  });

  test('a swap within the customer\'s own brand is allowed', async () => {
    const p = await product('Koken', 'SKU-Z', 0);
    await product('Koken', 'SKU-OK', 0);
    const orderId = await book(U.kokenOnly, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    const res = await PATCH(editUrl(orderId, line.reservationId), U.admin, { skuCode: 'SKU-OK' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await lineFor(orderId, 'SKU-OK')).quantity, 40);
  });

  /**
   * A quantity-only edit must not be refused for a brand reason. The line is
   * already on the SKU it is on; re-validating the brand would make a booking
   * uneditable whenever a customer's access was narrowed after it was placed,
   * which is a problem to be fixed in Customer Management, not a reason to
   * freeze the demand they are still owed.
   */
  test('narrowing a customer\'s brand access does not freeze their existing indent', async () => {
    const p = await product('Koken', 'SKU-Z', 0);
    const orderId = await book(U.kokenOnly, p, 40);
    await User.updateOne({ _id: U.kokenOnly._id }, { $set: { brandAccess: {} } });

    const line = await lineFor(orderId, 'SKU-Z');
    const res = await PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 25 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await lineFor(orderId, 'SKU-Z')).quantity, 25);
  });
});
