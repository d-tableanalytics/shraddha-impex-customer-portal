/**
 * THE LEGACY BOOKING ENDPOINT — POST /api/orders — AS A FIRST-CLASS BOOKING.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS FILE EXISTS
 * ─────────────────────────────────────────────────────────────────────────
 *
 * This route predates the reservation/confirmation flow and keeps its own
 * request and response contract. For a long time it also kept its own idea of
 * what a booking row looks like, and that is where D8 came from: it wrote
 * `requestedQty` and left `confirmedQty` at 0 while moving real units into
 * `bookedQuantity`.
 *
 * Every settlement path reads `confirmedQty` — utils/stockSettlement.js is
 * literally `const qty = row.confirmedQty || 0` — so cancelling or expiring one
 * of these bookings released NOTHING. The units stayed booked for ever,
 * availability was understated permanently, and `available + booked === total`
 * went on holding, so no integrity check could see it.
 *
 * LEG-04 is the regression test for that defect: it books through this route,
 * cancels through the real cancel route, and asserts the shelf is whole again.
 * It FAILS against the old implementation (0 units come back) and passes now.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT IS DELIBERATELY NOT ASSERTED
 * ─────────────────────────────────────────────────────────────────────────
 *
 * This endpoint refuses a shortfall with a 400 instead of splitting the
 * remainder into a Pending Indent, and applies no MOQ. Those are legacy
 * BUSINESS rules, not integrity rules, and they were left exactly as they were
 * — LEG-08 pins the refusal so a later change cannot alter it by accident.
 *
 * Isolated: in-memory replica set on 127.0.0.1, mailer mocked, no existing
 * database is reachable (tests/helpers/isolation.js).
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
      if (!user) return res.status(401).json({ success: false });
      req.user = { ...user, id: String(user._id) };
      return next();
    },
  },
});

const { default: app } = await import('../app.js');
const { default: User } = await import('../models/User.js');
UserModel = User;
const { default: Order } = await import('../models/Order.js');
const { default: Location } = await import('../models/Location.js');
const { default: InventoryConfig } = await import('../models/InventoryConfig.js');
const { default: StockMovement } = await import('../models/StockMovement.js');
const { default: AuditLog } = await import('../models/AuditLog.js');
const { createProductModel } = await import('../models/Product.js');
const { seedBrands } = await import('../utils/brandRegistry.js');
const { runPoSettlement } = await import('../modules/orders/poExpiryJob.js');
const { drainOutbox } = await import('../modules/inventory/outboxDrain.js');

let server;
let U;

before(async () => { await startTestReplSet(); server = await startServer(app); });
after(async () => { await server?.close(); await stopTestMongo(); });

let seq = 0;
const mkUser = async (role, extra = {}) => (await User.create({
  email: `leg${++seq}@example.com`, password: 'x'.repeat(12),
  user: `${role} ${seq}`, company: `${role} Co ${seq}`, role, ...extra,
})).toObject();

beforeEach(async () => {
  await clearCollections();
  await seedBrands();
  await Location.create({ code: 'MAIN', name: 'Main', isDefault: true, active: true });
  await InventoryConfig.create({ scope: 'global', indentAssignmentMode: 'manual', effectiveFrom: new Date(0) });
  U = {
    admin: await mkUser('Admin'),
    alice: await mkUser('Customer', { brandAccess: { koken: true }, moq: 'SKIP' }),
    bob: await mkUser('Customer', { brandAccess: { koken: true }, moq: 'SKIP' }),
    bixie: await mkUser('Customer', { brandAccess: { bix: true }, moq: 'SKIP' }),
  };
});

// ── HTTP ────────────────────────────────────────────────────────────────────

const http = async (method, url, who, body) => {
  const headers = who ? { 'x-test-user': String(who._id) } : {};
  let payload;
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(`${server.url}${url}`, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json };
};

/** The legacy call, exactly as an external client would make it. */
const legacyBook = (who, body) => http('POST', '/api/orders', who, body);

const product = (sku, units, brand = 'Koken') => createProductModel(brand).create({
  skuCode: sku, totalAvailableQuantity: units, bookedQuantity: 0, availableForSale: units,
});

const stock = async (sku, brand = 'Koken') => {
  const p = await createProductModel(brand).findOne({ skuCode: sku }).lean();
  return { total: p.totalAvailableQuantity, booked: p.bookedQuantity, available: p.availableForSale };
};

/**
 * Ledger movements for a SKU, after the outbox has been drained.
 *
 * The immediate posting attempt is best-effort and never throws, so under
 * contention a row can still be pending when the assertion runs. drainOutbox is
 * idempotent, so this cannot hide a double-post — it can only stop a slow one
 * from reading as a missing one.
 */
const movements = async (skuCode, type = null) => {
  await drainOutbox();
  const q = { skuCode };
  if (type) q.movementType = type;
  return StockMovement.find(q).lean();
};

/** Age a booking past the seven-day PO deadline, on the field the rule reads. */
const age = (orderId, days) => Order.collection.updateMany({ orderId }, {
  $set: {
    date: new Date(Date.now() - days * 864e5),
    orderTimestamp: new Date(Date.now() - days * 864e5),
    createdAt: new Date(Date.now() - days * 864e5),
  },
});

// ════════════════════════════════════════════════════════════════════════════

describe('POST /api/orders — the legacy booking route', () => {
  test('LEG-01 the booking it writes is shaped like a booking', async () => {
    const p = await product('LG-01', 50);

    const res = await legacyBook(U.alice, { brand: 'Koken', skuCode: 'LG-01', requestedQty: 12 });

    assert.equal(res.status, 201, JSON.stringify(res.body));
    const row = await Order.findOne({ skuCode: 'LG-01' }).lean();
    assert.equal(row.confirmedQty, 12, 'confirmedQty is what every settlement path reads — D8');
    assert.equal(row.bookedQty, 12, 'what the caller asked for');
    assert.equal(row.requestedQty, 12, 'kept = confirmedQty for back-compat');
    assert.equal(row.pendingQty, 0, 'this route refuses a shortfall, so it never indents');
    assert.equal(row.stockState, 'reserved', 'the expiry job and settleBooking claim on this');
    assert.equal(row.lineSeq, 0, 'the picklist sorts by lineSeq');
    assert.ok(row.scheduledDate, 'a live line with no dispatch date shows an empty cell');
    assert.equal(String(row.user), String(U.alice._id));
    assert.equal(row.brand, 'Koken');
    assert.ok(p);
  });

  test('LEG-02 the reservation it takes matches the confirmed quantity exactly', async () => {
    await product('LG-02', 50);

    ok(await legacyBook(U.alice, { brand: 'Koken', skuCode: 'LG-02', requestedQty: 12 }));

    assert.deepEqual(await stock('LG-02'), { total: 50, booked: 12, available: 38 });
    const row = await Order.findOne({ skuCode: 'LG-02' }).lean();
    const s = await stock('LG-02');
    assert.equal(s.booked, row.confirmedQty, 'booked stock and the booking disagree');
    assert.equal(s.available + s.booked, s.total, 'the invariant holds');
  });

  test('LEG-03 it posts exactly one RESERVE movement, through the central primitive', async () => {
    await product('LG-03', 50);

    ok(await legacyBook(U.alice, { brand: 'Koken', skuCode: 'LG-03', requestedQty: 7 }));

    const reserves = await movements('LG-03', 'RESERVE');
    assert.equal(reserves.length, 1, 'a hand-rolled posting beside the primitive would double this');
    assert.equal(reserves[0].quantity, 7);
    const all = await movements('LG-03');
    assert.equal(all.length, 1, 'no second movement of any kind');
  });

  test('LEG-03b it writes an audit record the Activity Log can render', async () => {
    await product('LG-03b', 50);

    ok(await legacyBook(U.alice, { brand: 'Koken', skuCode: 'LG-03b', requestedQty: 4 }));

    const audits = await AuditLog.find({ 'meta.skuCode': 'LG-03b' }).lean();
    assert.equal(audits.length, 1, 'the booking left no audit trail');
    // The action AUDIT_ACTIONS already maps to "Booking confirmed".
    assert.equal(audits[0].action, 'Reservation Confirmed');
    assert.equal(audits[0].meta.quantity, 4);
  });

  /**
   * ── THE D8 REGRESSION TEST ──────────────────────────────────────────────
   *
   * Fails against the old implementation: confirmedQty was 0, so
   * `releaseStock(product, 0)` released nothing and the shelf stayed at 38.
   */
  test('LEG-04 cancelling a legacy booking returns every unit it held', async () => {
    await product('LG-04', 50);
    const res = await legacyBook(U.alice, { brand: 'Koken', skuCode: 'LG-04', requestedQty: 12 });
    const { orderId } = res.body.data;
    assert.deepEqual(await stock('LG-04'), { total: 50, booked: 12, available: 38 });

    const cancelled = await http('POST', `/api/v1/orders/${orderId}/cancel`, U.admin, {});

    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.deepEqual(
      await stock('LG-04'), { total: 50, booked: 0, available: 50 },
      'the units stayed booked — this is D8',
    );
    assert.equal((await Order.findOne({ orderId }).lean()).stockState, 'released');
  });

  test('LEG-05 the seven-day expiry cancels it and releases exactly what it held', async () => {
    await product('LG-05', 50);
    const res = await legacyBook(U.alice, { brand: 'Koken', skuCode: 'LG-05', requestedQty: 9 });
    const { orderId } = res.body.data;
    await age(orderId, 8);

    await runPoSettlement();

    assert.deepEqual(await stock('LG-05'), { total: 50, booked: 0, available: 50 });
    const row = await Order.findOne({ orderId }).lean();
    assert.equal(row.status, 'Cancelled');
    assert.equal(row.stockState, 'released');
    assert.ok(row.autoCancelledAt, 'the job did not mark it as its own doing');
    const releases = await movements('LG-05', 'RELEASE');
    assert.equal(releases.length, 1, 'exactly one release movement');
    // NEGATIVE by the ledger's convention: a RELEASE lowers the reserved
    // balance, so utils/stockLedger.js posts `quantity: -giveBack`. Asserted
    // on the signed value rather than its magnitude, so a sign flip in the
    // ledger cannot pass here unnoticed.
    assert.equal(releases[0].quantity, -9);
  });

  test('LEG-06 running the expiry again releases nothing a second time', async () => {
    await product('LG-06', 50);
    const res = await legacyBook(U.alice, { brand: 'Koken', skuCode: 'LG-06', requestedQty: 9 });
    await age(res.body.data.orderId, 8);

    await runPoSettlement();
    const once = await stock('LG-06');
    await runPoSettlement();
    await runPoSettlement();

    assert.deepEqual(await stock('LG-06'), once, 'a second run moved stock again');
    assert.equal((await movements('LG-06', 'RELEASE')).length, 1, 'stock was released twice');
  });

  test('LEG-07 concurrent legacy bookings for the last units cannot oversell', async () => {
    await product('LG-07', 10);

    const results = await Promise.all([
      legacyBook(U.alice, { brand: 'Koken', skuCode: 'LG-07', requestedQty: 10 }),
      legacyBook(U.bob, { brand: 'Koken', skuCode: 'LG-07', requestedQty: 10 }),
    ]);

    const won = results.filter((r) => r.status === 201);
    assert.equal(won.length, 1, `exactly one may take the last ten: ${JSON.stringify(results.map((r) => r.status))}`);
    const s = await stock('LG-07');
    assert.deepEqual(s, { total: 10, booked: 10, available: 0 });
    assert.equal(s.available + s.booked, s.total, 'the invariant holds');
    const held = (await Order.find({ skuCode: 'LG-07' }).lean())
      .reduce((n, r) => n + (r.confirmedQty || 0), 0);
    assert.equal(held, 10, 'the bookings together claim more than the shelf ever had');
  });

  test('LEG-08 a shortfall is refused, leaves no reservation, and keeps its legacy wording', async () => {
    await product('LG-08', 5);

    const res = await legacyBook(U.alice, { brand: 'Koken', skuCode: 'LG-08', requestedQty: 9 });

    // The legacy business rule: refuse, do NOT split the remainder into an
    // indent. Pinned deliberately — see the file header.
    assert.equal(res.status, 400);
    assert.equal(res.body.success, false);
    assert.match(res.body.message, /Insufficient stock/);
    assert.deepEqual(await stock('LG-08'), { total: 5, booked: 0, available: 5 }, 'a failed request stranded stock');
    assert.equal(await Order.countDocuments({ skuCode: 'LG-08' }), 0, 'a refused request left a booking');
    assert.equal((await movements('LG-08')).length, 0, 'a refused request posted a movement');
  });

  test('LEG-08b a validation refusal reserves nothing and writes nothing', async () => {
    await product('LG-08b', 20);

    const missing = await legacyBook(U.alice, { skuCode: 'LG-08b', requestedQty: 3 });
    const badBrand = await legacyBook(U.alice, { brand: 'Nope', skuCode: 'LG-08b', requestedQty: 3 });
    const zero = await legacyBook(U.alice, { brand: 'Koken', skuCode: 'LG-08b', requestedQty: 0 });
    const missingSku = await legacyBook(U.alice, { brand: 'Koken', skuCode: 'NOPE-1', requestedQty: 3 });

    for (const r of [missing, badBrand, zero, missingSku]) {
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(r.body.success, false);
      assert.ok(typeof r.body.message === 'string' && r.body.message.length > 0);
    }
    assert.deepEqual(await stock('LG-08b'), { total: 20, booked: 0, available: 20 });
    assert.equal(await Order.countDocuments({ skuCode: 'LG-08b' }), 0);
  });

  test('LEG-09 two identical requests reserve their own quantity each, never more', async () => {
    await product('LG-09', 50);
    const body = { brand: 'Koken', skuCode: 'LG-09', requestedQty: 6 };

    const a = await legacyBook(U.alice, body);
    const b = await legacyBook(U.alice, body);

    // Not idempotent, and never was: two calls are two bookings. What must
    // hold is that each takes exactly its own six and no call takes twice.
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.notEqual(a.body.data.orderId, b.body.data.orderId, 'two bookings shared one id');
    assert.deepEqual(await stock('LG-09'), { total: 50, booked: 12, available: 38 });
    const reserves = await movements('LG-09', 'RESERVE');
    assert.equal(reserves.length, 2);
    assert.deepEqual(reserves.map((m) => m.quantity).sort(), [6, 6]);
  });

  test('LEG-10 the request and response contract is unchanged', async () => {
    await product('LG-10', 50);

    const res = await legacyBook(U.alice, {
      brand: 'Koken', skuCode: 'LG-10', requestedQty: 3,
      poNumber: 'EXT-PO-1', remarks: 'from an integration', company: 'Acme Ltd',
    });

    assert.equal(res.status, 201);
    assert.equal(res.body.success, true);
    const d = res.body.data;
    // The fields a caller could be reading. Fields were ADDED by the D8 fix;
    // none of these changed shape or value.
    assert.match(d.orderId, /^SHR-\d+-\d+$/, 'the booking id format changed');
    assert.equal(d.status, 'Booked', 'the legacy status value changed');
    assert.equal(d.skuCode, 'LG-10');
    assert.equal(d.requestedQty, 3);
    assert.equal(d.brand, 'Koken');
    assert.equal(d.poNumber, 'EXT-PO-1');
    assert.equal(d.remarks, 'from an integration');
    assert.equal(d.company, 'Acme Ltd');
    assert.equal(d.emailId, U.alice.email);
    assert.ok(d._id, 'the row is still returned whole');
  });

  /**
    * ── WHERE THIS ROUTE IS, AND IS NOT ──────────────────────────────────────
    *
    * `app.js` mounts apiRoutes at BOTH /api and /api/v1, which looks as though
    * the legacy handler also answers /api/v1/orders. It does not:
    * modules/orders/order.routes.js:32 declares a root POST through
    * `router.route('/')`, mounted at /api/v1/orders on line 64 of app.js —
    * ahead of the catch-all — so /api/v1/orders reaches the MODERN
    * createOrder, which speaks `{ items: [...] }`.
    *
    * Pinned because the blast radius of this endpoint depends on it: the
    * legacy contract lives at /api/orders and nowhere else. If a future
    * reshuffle of app.js moved the mounts, this test says so.
    */
  test('LEG-10b /api/v1/orders is the MODERN handler, not this one', async () => {
    await product('LG-10b', 50);

    const legacyShape = await http('POST', '/api/v1/orders', U.alice,
      { brand: 'Koken', skuCode: 'LG-10b', requestedQty: 2 });

    assert.notEqual(legacyShape.status, 201, 'the legacy contract answered on /api/v1/orders');
    assert.match(
      String(legacyShape.body?.message), /order item/i,
      'expected the modern handler, which requires items[]',
    );
    assert.equal(await Order.countDocuments({ skuCode: 'LG-10b' }), 0);
    assert.deepEqual(await stock('LG-10b'), { total: 50, booked: 0, available: 50 });

    // ...and the legacy path still works at its own address.
    const legacy = await legacyBook(U.alice, { brand: 'Koken', skuCode: 'LG-10b', requestedQty: 2 });
    assert.equal(legacy.status, 201, JSON.stringify(legacy.body));
    assert.match(legacy.body.data.orderId, /^SHR-/);
    assert.equal((await Order.findOne({ skuCode: 'LG-10b' }).lean()).confirmedQty, 2);
  });

  test('LEG-11 the brand in the request decides the SKU, not the first brand holding it', async () => {
    // Koken is first in the built-in brand order, so a brand-blind lookup
    // would land there. The booking is BIX's.
    const koken = await product('DUP-LG', 20, 'Koken');
    const bix = await product('DUP-LG', 50, 'BIX');

    const res = await legacyBook(U.bixie, { brand: 'BIX', skuCode: 'DUP-LG', requestedQty: 6 });
    assert.equal(res.status, 201, JSON.stringify(res.body));

    assert.deepEqual(await stock('DUP-LG', 'BIX'), { total: 50, booked: 6, available: 44 });
    assert.deepEqual(
      await stock('DUP-LG', 'Koken'), { total: 20, booked: 0, available: 20 },
      'the other brand was debited for goods it never sold',
    );
    assert.equal((await Order.findOne({ skuCode: 'DUP-LG' }).lean()).brand, 'BIX');
    assert.ok(koken && bix);
  });

  test('LEG-11b cancelling settles the brand that was booked', async () => {
    await product('DUP-LGB', 20, 'Koken');
    await product('DUP-LGB', 50, 'BIX');
    const res = await legacyBook(U.bixie, { brand: 'BIX', skuCode: 'DUP-LGB', requestedQty: 6 });

    ok(await http('POST', `/api/v1/orders/${res.body.data.orderId}/cancel`, U.admin, {}));

    assert.deepEqual(await stock('DUP-LGB', 'BIX'), { total: 50, booked: 0, available: 50 });
    assert.deepEqual(await stock('DUP-LGB', 'Koken'), { total: 20, booked: 0, available: 20 });
  });

  test('LEG-12 a customer cannot book a brand they cannot see', async () => {
    await product('LG-12', 50, 'BIX');

    const res = await legacyBook(U.alice, { brand: 'BIX', skuCode: 'LG-12', requestedQty: 3 });

    assert.equal(res.status, 400);
    assert.match(res.body.message, /does not have access/i);
    assert.deepEqual(await stock('LG-12', 'BIX'), { total: 50, booked: 0, available: 50 });
  });
});

/** 2xx or the assertion names what came back instead. */
function ok(res, what = 'request') {
  assert.ok(res.status >= 200 && res.status < 300,
    `${what} failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res;
}
