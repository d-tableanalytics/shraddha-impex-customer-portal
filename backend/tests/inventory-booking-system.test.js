/**
 * THE INVENTORY AND BOOKING SYSTEM, ASSERTED AS ONE SYSTEM.
 *
 * Every scenario in the remediation brief (INV-01 … INV-48), run against the
 * REAL routes, the real middleware, the real controllers and the real stock
 * engine, on an isolated in-memory replica set. Nothing here mocks a service
 * whose behaviour is the thing under test: only the socket server, the mailer
 * and the JWT check are stood in for, exactly as the existing suites do.
 *
 * WHY A REPLICA SET AND NOT THE STANDALONE HELPER. Confirmation, PO raise,
 * cancellation and the expiry job all run inside `runInTransaction`, which
 * silently falls back to "no transaction" on a standalone server. A suite
 * about double-reservation and double-release that took the fallback would be
 * testing the one path production never uses. See tests/helpers/mongo.js.
 *
 * THE THREE FIGURES every scenario is stated in are read straight off the
 * product document — `total` / `booked` / `available` — because that is the
 * row the booking guard tests and the catalogue displays
 * (utils/stockAvailability.js). An assertion against a derived number could
 * pass while the figure a customer is shown is wrong.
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
const mails = [];
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: { sendEmail: async (to, subject) => { mails.push({ to: String(to), subject }); return true; } },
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
const { default: Reservation } = await import('../models/Reservation.js');
const { default: Location } = await import('../models/Location.js');
const { default: InventoryConfig } = await import('../models/InventoryConfig.js');
const { default: StockMovement } = await import('../models/StockMovement.js');
const { default: AuditLog } = await import('../models/AuditLog.js');
const { Product, createProductModel } = await import('../models/Product.js');
const { seedBrands } = await import('../utils/brandRegistry.js');
const { runPoSettlement } = await import('../modules/orders/poExpiryJob.js');
const { runReservationExpiryChecks } = await import('../modules/reservations/reservationExpiryJob.js');
const { drainOutbox } = await import('../modules/inventory/outboxDrain.js');
const { auditStockIntegrity, describeFindings } = await import('../utils/stockIntegrity.js');

let server;
let U;
const DAY = 864e5;

before(async () => { await startTestReplSet(); server = await startServer(app); });
after(async () => { await server?.close(); await stopTestMongo(); });

let seq = 0;
const mkUser = async (role, extra = {}) => (await User.create({
  email: `${role.replace(/\s/g, '').toLowerCase()}${++seq}@example.com`, password: 'x'.repeat(12),
  user: `${role} ${seq}`, company: `${role} Co ${seq}`, role, ...extra,
})).toObject();

beforeEach(async () => {
  await clearCollections();
  mails.length = 0;
  await seedBrands();
  await Location.create({ code: 'MAIN', name: 'Main', isDefault: true, active: true });
  await InventoryConfig.create({ scope: 'global', indentAssignmentMode: 'manual', effectiveFrom: new Date(0) });
  U = {
    admin: await mkUser('Admin'),
    sales: await mkUser('Sales'),
    warehouse: await mkUser('Warehouse User'),
    alice: await mkUser('Customer', { brandAccess: { koken: true }, moq: 'SKIP' }),
    bob: await mkUser('Customer', { brandAccess: { koken: true }, moq: 'SKIP' }),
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
const GET = (u, w) => http('GET', u, w);
const POST = (u, w, b) => http('POST', u, w, b);
const PUT = (u, w, b) => http('PUT', u, w, b);
const DEL = (u, w) => http('DELETE', u, w);

const ok = (res, what) => {
  assert.ok(res.status < 300, `${what} failed with ${res.status}: ${JSON.stringify(res.body)}`);
  return res;
};

// ── fixtures ────────────────────────────────────────────────────────────────

const product = (sku, units) => createProductModel('Koken').create({
  skuCode: sku, totalAvailableQuantity: units, bookedQuantity: 0, availableForSale: units,
});

/** total / booked / available — the three figures every scenario is stated in. */
const stock = async (sku) => {
  const p = await Product.findOne({ skuCode: sku }).lean();
  return {
    total: p.totalAvailableQuantity ?? 0,
    booked: p.bookedQuantity ?? 0,
    available: p.availableForSale ?? 0,
  };
};

/** The selection list line, as the customer's own request creates it. */
const addToList = async (who, p, quantity) =>
  ok(await POST('/api/v1/reservations', who, { productId: String(p._id), quantity }),
    'add to selection list').body.data;

/** Confirm the whole selection list. */
const confirm = async (who, body = {}) =>
  ok(await POST('/api/v1/reservations/confirm', who, body), 'confirm booking').body.data;

/** Book straight through, skipping the list — the bulk-upload path. */
const book = async (who, p, qty, body = {}) => {
  const res = ok(await POST('/api/v1/reservations/direct-booking', who,
    { items: [{ productId: String(p._id), quantity: qty }], ...body }), 'direct booking');
  return res.body.data.orderId || res.body.data.indentId.replace(/^PI-/, 'BO-');
};

/** The booking's lines, in line order. */
const lines = (orderId) => Order.find({ orderId }).sort({ lineSeq: 1 }).lean();
const lineFor = async (orderId, sku) => Order.findOne({ orderId, skuCode: sku }).lean();

/** The booking's OPEN indent for a SKU — the live reservation, not the snapshot. */
const openIndent = async (orderId, sku) => {
  const rows = await Reservation.find({
    indentNumber: orderId.replace(/^[A-Z]+-/, 'PI-'),
    skuCode: sku,
    status: { $in: ['Pending', 'Partially Confirmed'] },
  }).lean();
  return rows.reduce((n, r) => n + (r.quantity || 0), 0);
};

/** The desk's view of the booking: what the three tables actually show. */
const deskView = async (orderId) => {
  const res = ok(await GET(`/api/v1/sales/bookings/${orderId}`, U.admin), 'sales booking detail');
  return res.body.data;
};

/** Edit the booking's line set through the Sales Desk route. */
const setLines = (orderId, who, lineSet) =>
  PUT(`/api/v1/sales/bookings/${orderId}/items`, who, { lines: lineSet });

const raisePo = (orderId, who, poNumber) =>
  POST(`/api/v1/sales/bookings/${orderId}/po`, who, { poNumber });

/** Push a booking back in time so the 7-day deadline has genuinely passed. */
const age = async (orderId, days) => {
  const when = new Date(Date.now() - days * DAY);
  await Order.collection.updateMany({ orderId }, { $set: { orderTimestamp: when, createdAt: when, date: when } });
};

/**
 * Stock movements for a booking, AFTER the outbox has been drained.
 *
 * A posting is written to `stockoutbox` inside the transaction that moved the
 * stock, and turned into a `StockMovement` afterwards. In `sync` mode
 * (tests/helpers/isolation.js) the immediate attempt is awaited — but it is a
 * BEST-EFFORT attempt by design: it never throws, and under contention it can
 * leave the row pending for the drain worker. Counting without draining
 * therefore races the worker, and this assertion flaked exactly once in three
 * runs for that reason.
 *
 * Draining first asserts the guarantee that actually matters — every movement
 * is posted, and posted ONCE — rather than the incidental timing of the first
 * attempt. `drainOutbox` is itself idempotent (tests/stock-outbox.test.js), so
 * calling it here cannot manufacture a duplicate and hide a double-post.
 */
/**
 * Every movement recorded against a SKU, drained first — for the assertions
 * that a path wrote NONE. A pending outbox row would otherwise let a movement
 * that should not exist pass unnoticed, which is the wrong way round for a
 * test whose whole claim is "nothing moved".
 */
const movementsForSku = async (sku) => {
  await drainOutbox();
  return StockMovement.countDocuments({ skuCode: sku });
};

const movements = async (orderId, sku, movementType) => {
  await drainOutbox();
  return StockMovement.countDocuments({
    referenceId: orderId, skuCode: sku, ...(movementType ? { movementType } : {}),
  });
};

/** The split as the desk reports it: booked from stock vs waiting on an indent. */
const split = async (orderId, sku) => {
  const row = await lineFor(orderId, sku);
  return {
    confirmed: row?.confirmedQty ?? 0,
    indent: await openIndent(orderId, sku),
  };
};

// ════════════════════════════════════════════════════════════════════════════
// §2 — THE SELECTION LIST HOLDS NO STOCK                       INV-01 … INV-05
// ════════════════════════════════════════════════════════════════════════════

describe('§2 Selection List — no inventory impact', () => {
  test('INV-01 adding an SKU to the selection list moves nothing', async () => {
    const p = await product('SL-01', 20);
    const before = await stock('SL-01');

    await addToList(U.alice, p, 12);

    assert.deepEqual(await stock('SL-01'), before, 'adding to the list moved stock');
    assert.deepEqual(before, { total: 20, booked: 0, available: 20 });
    assert.equal(await movementsForSku('SL-01'), 0,
      'a selection-list line wrote a stock movement');
  });

  test('INV-02 increasing the quantity moves nothing', async () => {
    const p = await product('SL-02', 20);
    const line = await addToList(U.alice, p, 5);

    ok(await PUT(`/api/v1/reservations/${line._id}`, U.alice, { quantity: 18 }), 'increase');

    assert.deepEqual(await stock('SL-02'), { total: 20, booked: 0, available: 20 });
    assert.equal(await movementsForSku('SL-02'), 0);
  });

  test('INV-03 decreasing the quantity moves nothing', async () => {
    const p = await product('SL-03', 20);
    const line = await addToList(U.alice, p, 18);

    ok(await PUT(`/api/v1/reservations/${line._id}`, U.alice, { quantity: 2 }), 'decrease');

    assert.deepEqual(await stock('SL-03'), { total: 20, booked: 0, available: 20 });
    assert.equal(await movementsForSku('SL-03'), 0);
  });

  test('INV-04 deleting the line moves nothing', async () => {
    const p = await product('SL-04', 20);
    const line = await addToList(U.alice, p, 18);

    ok(await DEL(`/api/v1/reservations/${line._id}`, U.alice), 'delete');

    assert.deepEqual(await stock('SL-04'), { total: 20, booked: 0, available: 20 });
    assert.equal(await movementsForSku('SL-04'), 0);
  });

  test('INV-05 the 7-day selection-list expiry releases nothing', async () => {
    const p = await product('SL-05', 20);
    const line = await addToList(U.alice, p, 18);
    await Reservation.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(String(line._id)) },
      { $set: { reservationDate: new Date(Date.now() - 8 * DAY), expiryDate: new Date(Date.now() - DAY) } },
    );

    await runReservationExpiryChecks();

    assert.equal((await Reservation.findById(line._id).lean()).status, 'Expired');
    assert.deepEqual(await stock('SL-05'), { total: 20, booked: 0, available: 20 },
      'the selection-list expiry moved stock that was never held');
    assert.equal(await movementsForSku('SL-05'), 0);
  });

  test('INV-05b a selection-list line does not reduce what another customer can book', async () => {
    const p = await product('SL-05b', 20);
    await addToList(U.alice, p, 20);

    const orderId = await book(U.bob, p, 20);

    assert.equal((await lineFor(orderId, 'SL-05b')).confirmedQty, 20,
      "another customer's selection list blocked a booking");
  });
});

// ════════════════════════════════════════════════════════════════════════════
// §3/§4 — CONFIRMATION SPLITS AGAINST LIVE STOCK               INV-06 … INV-10
// ════════════════════════════════════════════════════════════════════════════

describe('§3 Booking confirmation — allocation against authoritative stock', () => {
  const scenario = async (name, available, requested) => {
    const p = await product(name, available);
    const line = await addToList(U.alice, p, requested);
    assert.ok(line, 'selection line');
    const data = await confirm(U.alice);
    const orderId = data.orderNumber || data.orderId;
    return { orderId, ...(await split(orderId, name)), stock: await stock(name) };
  };

  test('INV-06 available 20, requested 18 -> 18 booked, 0 indent, 2 left', async () => {
    const r = await scenario('CF-06', 20, 18);
    assert.equal(r.confirmed, 18, 'stock was available and was not allocated');
    assert.equal(r.indent, 0, 'an indent was raised against stock that existed');
    assert.equal(r.stock.available, 2);
  });

  test('INV-07 available 20, requested 19 -> 19 booked, 0 indent, 1 left', async () => {
    const r = await scenario('CF-07', 20, 19);
    assert.equal(r.confirmed, 19);
    assert.equal(r.indent, 0);
    assert.equal(r.stock.available, 1);
  });

  test('INV-08 available 20, requested 20 -> 20 booked, 0 indent, 0 left', async () => {
    const r = await scenario('CF-08', 20, 20);
    assert.equal(r.confirmed, 20);
    assert.equal(r.indent, 0);
    assert.equal(r.stock.available, 0);
  });

  test('INV-09 available 20, requested 25 -> 20 booked, 5 indent', async () => {
    const r = await scenario('CF-09', 20, 25);
    assert.equal(r.confirmed, 20);
    assert.equal(r.indent, 5);
    assert.equal(r.stock.available, 0);
  });

  test('INV-10 available 0, requested 10 -> 0 booked, 10 indent', async () => {
    const p = await product('CF-10', 0);
    await addToList(U.alice, p, 10);
    const data = await confirm(U.alice);
    const orderId = (data.orderNumber || data.indentId).replace(/^PI-/, 'BO-');

    assert.equal(await openIndent(orderId, 'CF-10'), 10);
    assert.equal(await lineFor(orderId, 'CF-10'), null, 'a zero-stock line became an order row');
    assert.deepEqual(await stock('CF-10'), { total: 0, booked: 0, available: 0 });
  });

  test('INV-06b physical stock is NOT deducted at reservation — only availability', async () => {
    const p = await product('CF-06b', 20);
    await book(U.alice, p, 18);
    assert.deepEqual(await stock('CF-06b'), { total: 20, booked: 18, available: 2 },
      'confirmation touched physical stock');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// §8 — A REDUCTION CANCELS THE INDENT BEFORE IT RELEASES STOCK INV-11 … INV-12
// ════════════════════════════════════════════════════════════════════════════

describe('§8 Quantity reduction — Pending Indent first', () => {
  /** 5 requested against 3 in stock: 3 booked + 2 indent, the brief's example. */
  const mixed = async (sku) => {
    const p = await product(sku, 3);
    const orderId = await book(U.alice, p, 5);
    assert.deepEqual(await split(orderId, sku), { confirmed: 3, indent: 2 }, 'fixture');
    assert.deepEqual(await stock(sku), { total: 3, booked: 3, available: 0 }, 'fixture stock');
    return { orderId, p };
  };

  const reduceTo = async (orderId, sku, qty, who = U.sales) => {
    const row = await lineFor(orderId, sku);
    return setLines(orderId, who, [{ id: String(row._id), skuCode: sku, quantity: qty }]);
  };

  test('INV-11 5 -> 3 (3 booked, 2 indent): the indent is cancelled, no stock released', async () => {
    const { orderId } = await mixed('RD-11');

    ok(await reduceTo(orderId, 'RD-11', 3), 'reduce to 3');

    assert.deepEqual(await split(orderId, 'RD-11'), { confirmed: 3, indent: 0 });
    assert.deepEqual(await stock('RD-11'), { total: 3, booked: 3, available: 0 },
      'stock was released when the indent could have absorbed the reduction');
  });

  test('INV-11b 5 -> 4 reduces the indent only', async () => {
    const { orderId } = await mixed('RD-11b');

    ok(await reduceTo(orderId, 'RD-11b', 4), 'reduce to 4');

    assert.deepEqual(await split(orderId, 'RD-11b'), { confirmed: 3, indent: 1 });
    assert.deepEqual(await stock('RD-11b'), { total: 3, booked: 3, available: 0 });
  });

  test('INV-12 5 -> 2 cancels both indent units and releases exactly one', async () => {
    const { orderId } = await mixed('RD-12');

    ok(await reduceTo(orderId, 'RD-12', 2), 'reduce to 2');

    assert.deepEqual(await split(orderId, 'RD-12'), { confirmed: 2, indent: 0 });
    assert.deepEqual(await stock('RD-12'), { total: 3, booked: 2, available: 1 },
      'the wrong number of units came back');
  });

  test('INV-12b the full sequence 5->4->3->2->1 releases 0,0,1,1 in order', async () => {
    const { orderId } = await mixed('RD-12b');
    const avail = async () => (await stock('RD-12b')).available;

    ok(await reduceTo(orderId, 'RD-12b', 4), '5->4'); assert.equal(await avail(), 0, 'after 5->4');
    ok(await reduceTo(orderId, 'RD-12b', 3), '4->3'); assert.equal(await avail(), 0, 'after 4->3');
    ok(await reduceTo(orderId, 'RD-12b', 2), '3->2'); assert.equal(await avail(), 1, 'after 3->2');
    ok(await reduceTo(orderId, 'RD-12b', 1), '2->1'); assert.equal(await avail(), 2, 'after 2->1');
    assert.deepEqual(await split(orderId, 'RD-12b'), { confirmed: 1, indent: 0 });
  });

  test('INV-12c a reduction never reserves MORE stock, even when some is free', async () => {
    // 5 requested against 3: 3 booked + 2 indent. Then 10 more units arrive.
    const { orderId, p } = await mixed('RD-12c');
    await p.constructor.updateOne({ _id: p._id }, { $inc: { totalAvailableQuantity: 10, availableForSale: 10 } });
    assert.deepEqual(await stock('RD-12c'), { total: 13, booked: 3, available: 10 });

    ok(await reduceTo(orderId, 'RD-12c', 4), 'reduce to 4');

    assert.deepEqual(await split(orderId, 'RD-12c'), { confirmed: 3, indent: 1 },
      'reducing a quantity quietly reserved more stock');
    assert.deepEqual(await stock('RD-12c'), { total: 13, booked: 3, available: 10 },
      'a reduction moved stock');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// §9 — AN INCREASE TAKES AVAILABLE STOCK FIRST                 INV-13 … INV-14
// ════════════════════════════════════════════════════════════════════════════

describe('§9 Quantity increase — available stock first', () => {
  test('INV-13 increase with ample stock reserves only the difference', async () => {
    const p = await product('IN-13', 20);
    const orderId = await book(U.alice, p, 5);
    assert.deepEqual(await stock('IN-13'), { total: 20, booked: 5, available: 15 });

    const row = await lineFor(orderId, 'IN-13');
    ok(await setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'IN-13', quantity: 10 }]), 'increase');

    assert.deepEqual(await split(orderId, 'IN-13'), { confirmed: 10, indent: 0 });
    assert.deepEqual(await stock('IN-13'), { total: 20, booked: 10, available: 10 },
      'more than the delta was reserved');
  });

  test('INV-14 increase 5 -> 10 with only 3 free: 8 booked, 2 indent, 3 newly reserved', async () => {
    const p = await product('IN-14', 8);
    const orderId = await book(U.alice, p, 5);
    assert.deepEqual(await stock('IN-14'), { total: 8, booked: 5, available: 3 });

    const row = await lineFor(orderId, 'IN-14');
    ok(await setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'IN-14', quantity: 10 }]), 'increase');

    assert.deepEqual(await split(orderId, 'IN-14'), { confirmed: 8, indent: 2 },
      'the shortfall was not indented correctly');
    assert.deepEqual(await stock('IN-14'), { total: 8, booked: 8, available: 0 });
  });

  test('INV-14b an increase on a line that already has an indent adds only the delta', async () => {
    // 5 requested against 3 -> 3 booked + 2 indent. Then 4 units arrive.
    const p = await product('IN-14b', 3);
    const orderId = await book(U.alice, p, 5);
    await p.constructor.updateOne({ _id: p._id }, { $inc: { totalAvailableQuantity: 4, availableForSale: 4 } });
    assert.deepEqual(await stock('IN-14b'), { total: 7, booked: 3, available: 4 });

    const row = await lineFor(orderId, 'IN-14b');
    ok(await setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'IN-14b', quantity: 8 }]), 'increase');

    // +3 requested, 4 free -> all 3 newly reserved; the existing 2-unit indent
    // is PRESERVED, not quietly filled from stock the customer did not ask for.
    assert.deepEqual(await split(orderId, 'IN-14b'), { confirmed: 6, indent: 2 });
    assert.deepEqual(await stock('IN-14b'), { total: 7, booked: 6, available: 1 });
  });
});

// ════════════════════════════════════════════════════════════════════════════
// §10 — ADD, DELETE AND REPLACE                                INV-15 … INV-18
// ════════════════════════════════════════════════════════════════════════════

describe('§10 SKU addition, deletion and replacement', () => {
  test('INV-15 deleting a fully reserved SKU releases its reservation', async () => {
    const a = await product('DL-15a', 20);
    const b = await product('DL-15b', 20);
    const res = ok(await POST('/api/v1/reservations/direct-booking', U.alice, {
      items: [{ productId: String(a._id), quantity: 5 }, { productId: String(b._id), quantity: 7 }],
    }), 'booking');
    const orderId = res.body.data.orderId;

    const keep = await lineFor(orderId, 'DL-15b');
    ok(await setLines(orderId, U.sales, [{ id: String(keep._id), skuCode: 'DL-15b', quantity: 7 }]), 'delete a');

    assert.deepEqual(await stock('DL-15a'), { total: 20, booked: 0, available: 20 });
    assert.deepEqual(await stock('DL-15b'), { total: 20, booked: 7, available: 13 }, 'the other line moved');
    assert.equal(await lineFor(orderId, 'DL-15a'), null);
  });

  test('INV-16 deleting an indent-only SKU cancels the indent and releases nothing', async () => {
    // A line stock could not cover AT ALL never becomes an order row — it
    // exists only as the booking's indent (utils/bookingBifurcation.js, trap
    // 2). So it is withdrawn through the indent route, which is the only one
    // that can reach it.
    const a = await product('DL-16a', 0);   // nothing in stock -> indent only
    const b = await product('DL-16b', 20);
    const res = ok(await POST('/api/v1/reservations/direct-booking', U.alice, {
      items: [{ productId: String(a._id), quantity: 6 }, { productId: String(b._id), quantity: 4 }],
    }), 'booking');
    const orderId = res.body.data.orderId;
    assert.equal(await openIndent(orderId, 'DL-16a'), 6, 'fixture');

    const indentLine = await Reservation.findOne({ skuCode: 'DL-16a', status: 'Pending' }).lean();
    ok(await DEL(`/api/v1/sales/bookings/${orderId}/indents/${indentLine.reservationId}`, U.sales),
      'withdraw indent');

    assert.equal(await openIndent(orderId, 'DL-16a'), 0, 'the indent was not withdrawn');
    assert.deepEqual(await stock('DL-16a'), { total: 0, booked: 0, available: 0 },
      'stock was released for a line that held none');
    assert.equal(await movementsForSku('DL-16a'), 0,
      'a stock movement was written for an indent-only SKU');
  });

  test('INV-17 deleting a mixed line releases the reserved part and cancels the indent', async () => {
    const a = await product('DL-17a', 3);
    const b = await product('DL-17b', 20);
    const res = ok(await POST('/api/v1/reservations/direct-booking', U.alice, {
      items: [{ productId: String(a._id), quantity: 5 }, { productId: String(b._id), quantity: 4 }],
    }), 'booking');
    const orderId = res.body.data.orderId;
    assert.deepEqual(await split(orderId, 'DL-17a'), { confirmed: 3, indent: 2 }, 'fixture');

    const keep = await lineFor(orderId, 'DL-17b');
    ok(await setLines(orderId, U.sales, [{ id: String(keep._id), skuCode: 'DL-17b', quantity: 4 }]), 'save');

    assert.deepEqual(await stock('DL-17a'), { total: 3, booked: 0, available: 3 });
    assert.equal(await openIndent(orderId, 'DL-17a'), 0, 'the indent outlived its line');
  });

  test('INV-18 replacing an SKU releases the old one and allocates the new', async () => {
    const a = await product('RP-18a', 10);
    await product('RP-18b', 10);
    const orderId = await book(U.alice, a, 6);

    const row = await lineFor(orderId, 'RP-18a');
    ok(await setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'RP-18b', quantity: 6 }]), 'replace');

    assert.deepEqual(await stock('RP-18a'), { total: 10, booked: 0, available: 10 });
    assert.deepEqual(await stock('RP-18b'), { total: 10, booked: 6, available: 4 });
    assert.equal((await lineFor(orderId, 'RP-18b')).confirmedQty, 6);
  });

  test('INV-46 a replacement that cannot be stocked leaves the original intact', async () => {
    const a = await product('RP-46a', 10);
    await product('RP-46b', 1);              // not enough for the swap
    const orderId = await book(U.alice, a, 6);

    const row = await lineFor(orderId, 'RP-46a');
    const res = await setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'RP-46b', quantity: 6 }]);

    assert.equal(res.status, 409, 'an impossible replacement was accepted');
    assert.deepEqual(await stock('RP-46a'), { total: 10, booked: 6, available: 4 },
      'the original SKU lost its reservation to a failed swap');
    assert.deepEqual(await stock('RP-46b'), { total: 1, booked: 0, available: 1 });
    assert.equal((await lineFor(orderId, 'RP-46a')).confirmedQty, 6);
  });

  test('INV-19 adding an SKU before the PO allocates stock correctly', async () => {
    const a = await product('AD-19a', 10);
    await product('AD-19b', 4);
    const orderId = await book(U.alice, a, 3);

    const keep = await lineFor(orderId, 'AD-19a');
    ok(await setLines(orderId, U.sales, [
      { id: String(keep._id), skuCode: 'AD-19a', quantity: 3 },
      { skuCode: 'AD-19b', quantity: 4 },
    ]), 'add line');

    assert.deepEqual(await stock('AD-19b'), { total: 4, booked: 4, available: 0 });
    assert.equal((await lineFor(orderId, 'AD-19b')).confirmedQty, 4);
  });

  test('INV-20 modifying a quantity before the PO adjusts inventory once', async () => {
    const p = await product('MD-20', 10);
    const orderId = await book(U.alice, p, 4);
    const row = await lineFor(orderId, 'MD-20');

    ok(await setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'MD-20', quantity: 6 }]), 'to 6');
    assert.deepEqual(await stock('MD-20'), { total: 10, booked: 6, available: 4 });

    ok(await setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'MD-20', quantity: 2 }]), 'to 2');
    assert.deepEqual(await stock('MD-20'), { total: 10, booked: 2, available: 8 });
  });
});

// ════════════════════════════════════════════════════════════════════════════
// §6/§11 — PO GENERATION, PICKLIST AND POST-PO EDITS           INV-21 … INV-27
// ════════════════════════════════════════════════════════════════════════════

describe('§6 PO generation and the picklist', () => {
  test('INV-21 raising a PO consumes the reserved units exactly once', async () => {
    const p = await product('PO-21', 10);
    const orderId = await book(U.alice, p, 4);
    assert.deepEqual(await stock('PO-21'), { total: 10, booked: 4, available: 6 });

    ok(await raisePo(orderId, U.sales, 'PO-21-X'), 'raise po');

    assert.deepEqual(await stock('PO-21'), { total: 6, booked: 0, available: 6 },
      'the PO did not consume the reservation correctly');
    assert.equal((await lineFor(orderId, 'PO-21')).stockState, 'consumed');
  });

  test('INV-21b a second PO request moves no further stock', async () => {
    const p = await product('PO-21b', 10);
    const orderId = await book(U.alice, p, 4);
    ok(await raisePo(orderId, U.sales, 'PO-21b-X'), 'first');
    const after = await stock('PO-21b');

    const second = await raisePo(orderId, U.sales, 'PO-21b-Y');

    assert.equal(second.status, 423, 'a locked booking accepted a second PO');
    assert.deepEqual(await stock('PO-21b'), after, 'a repeated PO moved stock again');
  });

  test('INV-22 the picklist is refused before a PO exists', async () => {
    const p = await product('PK-22', 10);
    const orderId = await book(U.alice, p, 4);

    const res = await GET(`/api/v1/sales/bookings/${orderId}/picklist`, U.sales);

    assert.equal(res.status, 409, 'a picklist was produced before the PO was raised');
  });

  test('INV-23 after the PO the picklist carries the booked lines only', async () => {
    const a = await product('PK-23a', 10);
    const b = await product('PK-23b', 0);     // indent only
    const res = ok(await POST('/api/v1/reservations/direct-booking', U.alice, {
      items: [{ productId: String(a._id), quantity: 4 }, { productId: String(b._id), quantity: 3 }],
    }), 'booking');
    const orderId = res.body.data.orderId;
    ok(await raisePo(orderId, U.sales, 'PO-23-X'), 'raise po');
    const before = await stock('PK-23a');

    const pick = ok(await GET(`/api/v1/sales/bookings/${orderId}/picklist`, U.sales), 'picklist');

    const skus = pick.body.data.lines.map((l) => l.skuCode);
    assert.deepEqual(skus, ['PK-23a'], 'the picklist carried an indent-only SKU');
    assert.equal(pick.body.data.lines[0].quantity, 4);
    assert.deepEqual(await stock('PK-23a'), before, 'drawing a picklist moved stock');
  });

  test('INV-24 increasing a quantity after the PO keeps inventory and picklist in step', async () => {
    const p = await product('PK-24', 10);
    const orderId = await book(U.alice, p, 4);
    ok(await raisePo(orderId, U.sales, 'PO-24-X'), 'raise po');
    assert.deepEqual(await stock('PK-24'), { total: 6, booked: 0, available: 6 });

    const row = await lineFor(orderId, 'PK-24');
    ok(await setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'PK-24', quantity: 6 }]), 'increase');

    assert.deepEqual(await stock('PK-24'), { total: 4, booked: 0, available: 4 },
      'a post-PO increase did not take the extra units out of inventory');
    const pick = ok(await GET(`/api/v1/sales/bookings/${orderId}/picklist`, U.sales), 'picklist');
    assert.equal(pick.body.data.lines[0].quantity, 6, 'the picklist kept the old quantity');
  });

  test('INV-25 decreasing a quantity after the PO returns the difference', async () => {
    const p = await product('PK-25', 10);
    const orderId = await book(U.alice, p, 6);
    ok(await raisePo(orderId, U.sales, 'PO-25-X'), 'raise po');
    assert.deepEqual(await stock('PK-25'), { total: 4, booked: 0, available: 4 });

    const row = await lineFor(orderId, 'PK-25');
    ok(await setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'PK-25', quantity: 2 }]), 'decrease');

    assert.deepEqual(await stock('PK-25'), { total: 8, booked: 0, available: 8 });
    const pick = ok(await GET(`/api/v1/sales/bookings/${orderId}/picklist`, U.sales), 'picklist');
    assert.equal(pick.body.data.lines[0].quantity, 2);
  });

  test('INV-26 deleting a line after the PO releases its units and drops it from the picklist', async () => {
    const a = await product('PK-26a', 10);
    const b = await product('PK-26b', 10);
    const res = ok(await POST('/api/v1/reservations/direct-booking', U.alice, {
      items: [{ productId: String(a._id), quantity: 3 }, { productId: String(b._id), quantity: 5 }],
    }), 'booking');
    const orderId = res.body.data.orderId;
    ok(await raisePo(orderId, U.sales, 'PO-26-X'), 'raise po');

    const keep = await lineFor(orderId, 'PK-26b');
    ok(await setLines(orderId, U.sales, [{ id: String(keep._id), skuCode: 'PK-26b', quantity: 5 }]), 'delete a');

    assert.deepEqual(await stock('PK-26a'), { total: 10, booked: 0, available: 10 });
    const pick = ok(await GET(`/api/v1/sales/bookings/${orderId}/picklist`, U.sales), 'picklist');
    assert.deepEqual(pick.body.data.lines.map((l) => l.skuCode), ['PK-26b']);
  });

  test('INV-27 adding a line after the PO allocates it and it reaches the picklist', async () => {
    const a = await product('PK-27a', 10);
    await product('PK-27b', 10);
    const orderId = await book(U.alice, a, 3);
    ok(await raisePo(orderId, U.sales, 'PO-27-X'), 'raise po');

    const keep = await lineFor(orderId, 'PK-27a');
    ok(await setLines(orderId, U.sales, [
      { id: String(keep._id), skuCode: 'PK-27a', quantity: 3 },
      { skuCode: 'PK-27b', quantity: 2 },
    ]), 'add line');

    assert.deepEqual(await stock('PK-27b'), { total: 8, booked: 0, available: 8 },
      'a line added post-PO was reserved rather than consumed');
    assert.equal((await lineFor(orderId, 'PK-27b')).stockState, 'consumed');
    const pick = ok(await GET(`/api/v1/sales/bookings/${orderId}/picklist`, U.sales), 'picklist');
    assert.deepEqual(pick.body.data.lines.map((l) => l.skuCode).sort(), ['PK-27a', 'PK-27b']);
  });

  test('INV-48 the picklist is drawn from live state, so an amended booking cannot be picked stale', async () => {
    const p = await product('PK-48', 10);
    const orderId = await book(U.alice, p, 6);
    ok(await raisePo(orderId, U.sales, 'PO-48-X'), 'raise po');
    const first = ok(await GET(`/api/v1/sales/bookings/${orderId}/picklist`, U.sales), 'picklist');
    assert.equal(first.body.data.lines[0].quantity, 6);

    const row = await lineFor(orderId, 'PK-48');
    ok(await setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'PK-48', quantity: 2 }]), 'amend');

    const second = ok(await GET(`/api/v1/sales/bookings/${orderId}/picklist`, U.sales), 'picklist');
    assert.equal(second.body.data.lines[0].quantity, 2, 'the picklist served a superseded quantity');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// §5 — THE SEVEN-DAY DEADLINE                                  INV-28 … INV-33
// ════════════════════════════════════════════════════════════════════════════

describe('§5 Seven-day PO expiry and cancellation', () => {
  const expired = async (sku, qty = 4, stockUnits = 10) => {
    const p = await product(sku, stockUnits);
    const orderId = await book(U.alice, p, qty);
    await age(orderId, 8);
    await runPoSettlement();
    return orderId;
  };

  test('INV-28 no PO within 7 days releases the reservation and cancels the booking', async () => {
    const orderId = await expired('EX-28');

    assert.deepEqual(await stock('EX-28'), { total: 10, booked: 0, available: 10 });
    const row = await lineFor(orderId, 'EX-28');
    assert.equal(row.status, 'Cancelled');
    assert.equal(row.stockState, 'released');
    assert.ok(row.cancellationReason, 'no cancellation reason recorded');
    assert.ok(row.autoCancelledAt, 'the expiry stamp is missing');
  });

  test("INV-28b the expiry cancels the booking's open indent too", async () => {
    const p = await product('EX-28b', 3);
    const orderId = await book(U.alice, p, 9);
    assert.equal(await openIndent(orderId, 'EX-28b'), 6, 'fixture');

    await age(orderId, 8);
    await runPoSettlement();

    assert.equal(await openIndent(orderId, 'EX-28b'), 0, 'the indent survived the expiry');
  });

  test('INV-29 running the expiry twice releases the stock once', async () => {
    const orderId = await expired('EX-29');
    const after = await stock('EX-29');

    await runPoSettlement();
    await runPoSettlement();

    assert.deepEqual(await stock('EX-29'), after, 'a repeated expiry released stock again');
    assert.equal(await movements(orderId, 'EX-29', 'RELEASE'), 1);
  });

  test('INV-30 a PO raised inside the window keeps the booking alive', async () => {
    const p = await product('EX-30', 10);
    const orderId = await book(U.alice, p, 4);
    ok(await raisePo(orderId, U.sales, 'PO-30-X'), 'raise po');
    const after = await stock('EX-30');

    await age(orderId, 9);
    await runPoSettlement();

    assert.deepEqual(await stock('EX-30'), after);
    assert.notEqual((await lineFor(orderId, 'EX-30')).status, 'Cancelled');
  });

  test('INV-31 a cancelled booking refuses an item edit', async () => {
    const orderId = await expired('EX-31');
    const row = await lineFor(orderId, 'EX-31');

    const res = await setLines(orderId, U.admin, [{ id: String(row._id), skuCode: 'EX-31', quantity: 2 }]);

    assert.equal(res.status, 409, 'a cancelled booking was edited');
    assert.deepEqual(await stock('EX-31'), { total: 10, booked: 0, available: 10 });
  });

  test('INV-32 a cancelled booking refuses a PO — on BOTH PO routes', async () => {
    const orderId = await expired('EX-32');

    const fromDesk = await raisePo(orderId, U.sales, 'PO-32-X');
    assert.equal(fromDesk.status, 409, 'the sales-desk PO route accepted a cancelled booking');

    const legacy = await PUT(`/api/v1/orders/${orderId}/po`, U.sales, { poNumber: 'PO-32-Y' });
    assert.equal(legacy.status, 409, 'the orders PO route accepted a cancelled booking');

    assert.deepEqual(await stock('EX-32'), { total: 10, booked: 0, available: 10 },
      'a PO on a cancelled booking moved stock');
  });

  test('INV-32b an OVERDUE booking refuses a PO on both routes before the job runs', async () => {
    const p = await product('EX-32b', 10);
    const orderId = await book(U.alice, p, 4);
    await age(orderId, 8);               // past the deadline, job has NOT run

    const fromDesk = await raisePo(orderId, U.sales, 'PO-32b-X');
    assert.equal(fromDesk.status, 409, 'the desk raised a PO past the deadline');

    const legacy = await PUT(`/api/v1/orders/${orderId}/po`, U.sales, { poNumber: 'PO-32b-Y' });
    assert.equal(legacy.status, 409,
      'the orders PO route raised a PO past the deadline — stock the expiry job is about to release');

    assert.equal((await lineFor(orderId, 'EX-32b')).stockState ?? 'reserved', 'reserved',
      'an overdue booking was consumed by a late PO');
  });

  test('INV-33 a cancelled booking refuses a picklist', async () => {
    const orderId = await expired('EX-33');

    const res = await GET(`/api/v1/sales/bookings/${orderId}/picklist`, U.sales);

    assert.equal(res.status, 409, 'a cancelled booking produced a picklist');
  });

  test('INV-43 a PO and the expiry job in the same moment yield exactly one outcome', async () => {
    const p = await product('EX-43', 10);
    const orderId = await book(U.alice, p, 5);
    await age(orderId, 6.5);             // inside the window, so both are plausible

    const [poRes] = await Promise.all([
      raisePo(orderId, U.sales, 'PO-43-X'),
      runPoSettlement(),
    ]);

    const rows = await lines(orderId);
    const consumed = rows.every((r) => r.stockState === 'consumed');
    const released = rows.every((r) => r.stockState === 'released');
    assert.ok(consumed || released, 'the booking ended in a mixed state');
    if (consumed) {
      assert.ok(poRes.status < 300);
      assert.deepEqual(await stock('EX-43'), { total: 5, booked: 0, available: 5 });
    } else {
      assert.deepEqual(await stock('EX-43'), { total: 10, booked: 0, available: 10 });
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════
// §14 — INTEGRITY UNDER CONCURRENCY AND FAILURE                INV-34 … INV-37
// ════════════════════════════════════════════════════════════════════════════

describe('§14 Integrity, concurrency and atomicity', () => {
  test('INV-34 concurrent bookings on one SKU never oversell', async () => {
    const p = await product('CC-34', 10);

    const [a, b] = await Promise.all([
      POST('/api/v1/reservations/direct-booking', U.alice,
        { items: [{ productId: String(p._id), quantity: 8 }] }),
      POST('/api/v1/reservations/direct-booking', U.bob,
        { items: [{ productId: String(p._id), quantity: 8 }] }),
    ]);
    assert.ok(a.status < 300 && b.status < 300, 'a booking failed outright');

    const s = await stock('CC-34');
    assert.equal(s.available, 0);
    assert.equal(s.booked, 10, `oversold: ${s.booked} booked against 10 on hand`);
    assert.equal(s.available + s.booked, s.total, 'the stock invariant broke');
  });

  test('INV-35 a duplicate confirmation request reserves nothing twice', async () => {
    const p = await product('CC-35', 20);
    await addToList(U.alice, p, 8);

    const [first, second] = await Promise.all([
      POST('/api/v1/reservations/confirm', U.alice, {}),
      POST('/api/v1/reservations/confirm', U.alice, {}),
    ]);
    const okCount = [first, second].filter((r) => r.status < 300).length;

    assert.equal(okCount, 1, 'both confirmations committed');
    assert.deepEqual(await stock('CC-35'), { total: 20, booked: 8, available: 12 });
  });

  test('INV-36 concurrent modifications leave one consistent final quantity', async () => {
    const p = await product('CC-36', 50);
    const orderId = await book(U.alice, p, 10);
    const row = await lineFor(orderId, 'CC-36');

    await Promise.all([
      setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'CC-36', quantity: 14 }]),
      setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'CC-36', quantity: 6 }]),
    ]);

    const final = await lineFor(orderId, 'CC-36');
    const s = await stock('CC-36');
    assert.equal(s.booked, final.confirmedQty, 'the reservation and the line disagree');
    assert.equal(s.available + s.booked, s.total, 'the stock invariant broke');
  });

  test('INV-37 a line that cannot be stocked rolls the whole edit back', async () => {
    const a = await product('AT-37a', 20);
    await product('AT-37b', 1);
    const orderId = await book(U.alice, a, 5);
    const before = await stock('AT-37a');

    const keep = await lineFor(orderId, 'AT-37a');
    const res = await setLines(orderId, U.sales, [
      { id: String(keep._id), skuCode: 'AT-37a', quantity: 9 },
      { skuCode: 'AT-37b', quantity: 5 },          // only 1 in stock -> refused
    ]);

    assert.equal(res.status, 409);
    assert.deepEqual(await stock('AT-37a'), before,
      'the first line kept a partial adjustment after the request failed');
    assert.equal((await lineFor(orderId, 'AT-37a')).confirmedQty, 5);
    assert.equal(await lineFor(orderId, 'AT-37b'), null, 'a refused line was created anyway');
  });

  /**
   * ── A SKU CODE IS UNIQUE PER BRAND, NOT GLOBALLY ──────────────────────────
   *
   * models/Product.js indexes `{ brand, skuCode }` unique, so two brands may
   * carry the same code. Every stock-moving path reaches for
   * `findProductBySku`, which used to walk the brands in registry order and
   * take the first hit — so a booking confirmed against one brand (resolved by
   * product id, correctly) was SETTLED against whichever sorted first.
   *
   * The damage is asymmetric and silent: the booked brand keeps a
   * `bookedQuantity` nobody will ever release, so it shows LESS available than
   * it has, and the next booking against it is pushed onto an indent while the
   * units sit on the shelf. That is the reported symptom in §4 of the brief,
   * and it compounds with every PO raised on a shared code.
   *
   * These two assert the settlement lands on the booked brand, through the
   * real PO and the real expiry.
   */
  test('INV-44a a PO consumes the brand that was booked, not the first brand with that code', async () => {
    // Koken is FIRST in the built-in brand order, so it is what a brand-blind
    // sweep reaches first. The booking is deliberately NOT Koken's: that is the
    // only arrangement in which the old code can be caught taking the wrong row.
    const koken = await createProductModel('Koken').create({
      skuCode: 'DUP-44', totalAvailableQuantity: 20, bookedQuantity: 0, availableForSale: 20,
    });
    const bix = await createProductModel('BIX').create({
      skuCode: 'DUP-44', totalAvailableQuantity: 50, bookedQuantity: 0, availableForSale: 50,
    });
    // Carol may only see BIX, so the booking is unambiguously BIX's.
    const carol = await mkUser('Customer', { brandAccess: { bix: true }, moq: 'SKIP' });
    const orderId = await book(carol, bix, 6);
    assert.equal((await createProductModel('BIX').findById(bix._id).lean()).bookedQuantity, 6);

    ok(await raisePo(orderId, U.sales, 'PO-44a-X'), 'raise po');

    const k = await createProductModel('Koken').findById(koken._id).lean();
    const b = await createProductModel('BIX').findById(bix._id).lean();
    assert.equal(b.bookedQuantity, 0, 'the booked brand was left holding its reservation');
    assert.equal(b.totalAvailableQuantity, 44, 'the goods did not leave the brand that sold them');
    assert.equal(b.availableForSale, 44);
    assert.deepEqual(
      { total: k.totalAvailableQuantity, booked: k.bookedQuantity, available: k.availableForSale },
      { total: 20, booked: 0, available: 20 },
      'the first brand holding this code was debited for goods it never sold',
    );
  });

  test('INV-44b the 7-day expiry releases the brand that was booked', async () => {
    const koken = await createProductModel('Koken').create({
      skuCode: 'DUP-44b', totalAvailableQuantity: 20, bookedQuantity: 0, availableForSale: 20,
    });
    const bix = await createProductModel('BIX').create({
      skuCode: 'DUP-44b', totalAvailableQuantity: 50, bookedQuantity: 0, availableForSale: 50,
    });
    const carol = await mkUser('Customer', { brandAccess: { bix: true }, moq: 'SKIP' });
    const orderId = await book(carol, bix, 6);

    await age(orderId, 8);
    await runPoSettlement();

    const k = await createProductModel('Koken').findById(koken._id).lean();
    const b = await createProductModel('BIX').findById(bix._id).lean();
    assert.equal(b.availableForSale, 50, 'the expired booking did not give the units back to its own brand');
    assert.equal(b.bookedQuantity, 0);
    assert.equal(k.availableForSale, 20, 'the first brand holding this code was credited with units it never held');
    assert.equal(k.bookedQuantity, 0);
  });

  test('INV-44 every workflow leaves available + booked === total', async () => {
    const p = await product('IV-44', 30);
    const keep = await book(U.alice, p, 6);
    const gone = await book(U.bob, p, 5);
    const row = await lineFor(keep, 'IV-44');
    await setLines(keep, U.sales, [{ id: String(row._id), skuCode: 'IV-44', quantity: 9 }]);
    await raisePo(keep, U.sales, 'PO-44-X');
    await age(gone, 8);
    await runPoSettlement();

    const s = await stock('IV-44');
    assert.equal(s.available + s.booked, s.total, `invariant broken: ${JSON.stringify(s)}`);
    assert.ok(s.available >= 0 && s.booked >= 0 && s.total >= 0, 'a counter went negative');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// §11/§13 — FULFILMENT PROTECTS WHAT HAS SHIPPED               INV-38 … INV-40
// ════════════════════════════════════════════════════════════════════════════

describe('§11 Dispatch and delivery', () => {
  const advance = (orderId, status, who = U.sales) =>
    PUT(`/api/v1/orders/booking/${orderId}/status`, who, { status });

  test('INV-38 marking a booking delivered deducts no further stock', async () => {
    const p = await product('FF-38', 10);
    const orderId = await book(U.alice, p, 4);
    ok(await raisePo(orderId, U.sales, 'PO-38-X'), 'raise po');
    const afterPo = await stock('FF-38');

    ok(await advance(orderId, 'Ready for Dispatch'), 'ready');
    ok(await advance(orderId, 'Dispatched'), 'dispatched');
    ok(await advance(orderId, 'Delivered'), 'delivered');

    assert.deepEqual(await stock('FF-38'), afterPo, 'a status change moved stock');
  });

  test('INV-47 a repeated dispatch request issues no stock twice', async () => {
    const p = await product('FF-47', 10);
    const orderId = await book(U.alice, p, 4);
    ok(await raisePo(orderId, U.sales, 'PO-47-X'), 'raise po');
    ok(await advance(orderId, 'Ready for Dispatch'), 'ready');
    ok(await advance(orderId, 'Dispatched'), 'dispatched');
    const after = await stock('FF-47');

    await advance(orderId, 'Dispatched');

    assert.deepEqual(await stock('FF-47'), after);
  });

  test('INV-39 a delivered quantity cannot be amended', async () => {
    const p = await product('FF-39', 10);
    const orderId = await book(U.alice, p, 4);
    ok(await raisePo(orderId, U.sales, 'PO-39-X'), 'raise po');
    ok(await advance(orderId, 'Ready for Dispatch'), 'ready');
    ok(await advance(orderId, 'Dispatched'), 'dispatched');
    ok(await advance(orderId, 'Delivered'), 'delivered');
    const after = await stock('FF-39');

    const row = await lineFor(orderId, 'FF-39');
    const res = await setLines(orderId, U.admin, [{ id: String(row._id), skuCode: 'FF-39', quantity: 1 }]);

    assert.equal(res.status, 409, 'a delivered booking was amended');
    assert.deepEqual(await stock('FF-39'), after);
  });

  /**
   * DISPATCHED IS AMENDABLE — decided 2026-12-11 by the product owner, who was
   * asked precisely because §11 of the brief protects "successfully delivered"
   * quantities and says nothing about goods still in transit. The bound moved
   * from the warehouse door to delivery.
   *
   * What the test still pins is the part that was never in question: whatever
   * the desk is permitted to do, the counters have to follow it exactly. See
   * the note on AMENDABLE_STATUSES in utils/bookingLock.js for the cost — a
   * line records what was confirmed, never how much physically shipped.
   */
  test('INV-40 a dispatched booking may be amended, and inventory follows it', async () => {
    const p = await product('FF-40', 10);
    const orderId = await book(U.alice, p, 4);
    ok(await raisePo(orderId, U.sales, 'PO-40-X'), 'raise po');
    ok(await advance(orderId, 'Ready for Dispatch'), 'ready');
    ok(await advance(orderId, 'Dispatched'), 'dispatched');
    assert.deepEqual(await stock('FF-40'), { total: 6, booked: 0, available: 6 });

    const row = await lineFor(orderId, 'FF-40');
    const res = await setLines(orderId, U.admin, [{ id: String(row._id), skuCode: 'FF-40', quantity: 8 }]);

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await lineFor(orderId, 'FF-40')).confirmedQty, 8);
    assert.deepEqual(await stock('FF-40'), { total: 2, booked: 0, available: 2 },
      'the four extra units did not leave inventory');
  });

  test('INV-40b a booking with a DELIVERED line is closed in full, so the delivered units are safe', async () => {
    const a = await product('FF-40b-a', 10);
    const b = await product('FF-40b-b', 10);
    const res = ok(await POST('/api/v1/reservations/direct-booking', U.alice, {
      items: [{ productId: String(a._id), quantity: 3 }, { productId: String(b._id), quantity: 5 }],
    }), 'booking');
    const orderId = res.body.data.orderId;
    ok(await raisePo(orderId, U.sales, 'PO-40b-X'), 'raise po');
    // One line delivered, the other still being prepared — a partially
    // fulfilled booking, written directly because the status route moves the
    // whole booking at once.
    await Order.collection.updateOne(
      { orderId, skuCode: 'FF-40b-a' }, { $set: { status: 'Delivered' } },
    );
    const before = { a: await stock('FF-40b-a'), b: await stock('FF-40b-b') };

    const rows = await lines(orderId);
    const edit = await setLines(orderId, U.admin, rows.map((r) => ({
      id: String(r._id), skuCode: r.skuCode, quantity: 1,
    })));

    assert.equal(edit.status, 409, 'a booking holding a delivered line was amended');
    assert.match(edit.body.message, /delivered/i);
    assert.deepEqual(await stock('FF-40b-a'), before.a, 'delivered units moved');
    assert.deepEqual(await stock('FF-40b-b'), before.b, 'the open line moved too');
  });

  /**
   * ── THE SHIPPED FLOOR ────────────────────────────────────────────────────
   *
   * Dispatched bookings are amendable by product decision (2026-12-11). What
   * that must NOT mean is that a reduction credits shipped goods back into
   * stock: adjustConsumedQty raises availableForSale and totalAvailableQuantity
   * together, so every unit it gives back is a unit the warehouse believes it
   * has. See utils/shippedQuantity.js.
   */
  test('INV-49 a dispatched line cannot be reduced below what has shipped', async () => {
    const p = await product('SH-49', 100);
    const orderId = await book(U.alice, p, 20);
    ok(await raisePo(orderId, U.sales, 'PO-49-X'), 'raise po');
    ok(await advance(orderId, 'Ready for Dispatch'), 'ready');
    ok(await advance(orderId, 'Dispatched'), 'dispatched');
    const shipped = await stock('SH-49');

    const row = await lineFor(orderId, 'SH-49');
    const res = await setLines(orderId, U.admin, [
      { id: String(row._id), skuCode: 'SH-49', quantity: 5 },
    ]);

    assert.equal(res.status, 409, 'shipped goods were credited back to stock');
    assert.match(res.body.message, /already been dispatched/i);
    assert.deepEqual(await stock('SH-49'), shipped, 'the shelf moved');
    assert.equal(
      (await lineFor(orderId, 'SH-49')).confirmedQty, 20,
      'the line was rewritten even though the amendment was refused',
    );
  });

  test('INV-50 a dispatched booking can still be INCREASED, which is what the floor leaves open', async () => {
    const p = await product('SH-50', 100);
    const orderId = await book(U.alice, p, 20);
    ok(await raisePo(orderId, U.sales, 'PO-50-X'), 'raise po');
    ok(await advance(orderId, 'Ready for Dispatch'), 'ready');
    ok(await advance(orderId, 'Dispatched'), 'dispatched');
    const before = await stock('SH-50');

    const row = await lineFor(orderId, 'SH-50');
    ok(await setLines(orderId, U.admin, [
      { id: String(row._id), skuCode: 'SH-50', quantity: 30 },
    ]), 'increase a dispatched booking');

    const after = await stock('SH-50');
    assert.equal((await lineFor(orderId, 'SH-50')).confirmedQty, 30);
    assert.equal(after.total, before.total - 10, 'the extra ten left inventory');
    assert.equal(after.available, before.available - 10);
    assert.equal(after.available + after.booked, after.total, 'the invariant holds');
  });

  test('INV-51 a dispatched line cannot be removed from its booking', async () => {
    const a = await product('SH-51-a', 50);
    const b = await product('SH-51-b', 50);
    const res0 = ok(await POST('/api/v1/reservations/direct-booking', U.alice, {
      items: [{ productId: String(a._id), quantity: 6 }, { productId: String(b._id), quantity: 4 }],
    }), 'booking');
    const orderId = res0.body.data.orderId;
    ok(await raisePo(orderId, U.sales, 'PO-51-X'), 'raise po');
    ok(await advance(orderId, 'Ready for Dispatch'), 'ready');
    ok(await advance(orderId, 'Dispatched'), 'dispatched');
    const before = { a: await stock('SH-51-a'), b: await stock('SH-51-b') };

    const keep = await lineFor(orderId, 'SH-51-a');
    const res = await setLines(orderId, U.admin, [
      { id: String(keep._id), skuCode: 'SH-51-a', quantity: 6 },
    ]);

    assert.equal(res.status, 409, 'a dispatched line was deleted and its units returned');
    assert.match(res.body.message, /already been dispatched/i);
    assert.deepEqual(await stock('SH-51-a'), before.a);
    assert.deepEqual(await stock('SH-51-b'), before.b);
    assert.equal((await lines(orderId)).length, 2, 'the booking lost a line');
  });

  /**
   * ── A CANCELLED BOOKING IS CLOSED, INCLUDING TO A STAGE CHANGE ───────────
   *
   * The status write matched every line of a booking, cancelled ones included,
   * so a cancelled booking could be moved to "Ready for Dispatch" and its lines
   * would read as live work again — with stockState still 'released' and
   * confirmedQty still set, which is the shape an amendment turns into invented
   * stock.
   */
  test('INV-52 a cancelled booking cannot be moved to another stage', async () => {
    const p = await product('CX-52', 40);
    const orderId = await book(U.alice, p, 10);
    ok(await POST(`/api/v1/orders/${orderId}/cancel`, U.admin, {}), 'cancel');
    const afterCancel = await stock('CX-52');

    const res = await advance(orderId, 'Ready for Dispatch', U.admin);

    assert.equal(res.status, 409, 'a cancelled booking was moved back into the lifecycle');
    assert.match(res.body.message, /cancelled/i);
    for (const row of await lines(orderId)) {
      assert.equal(row.status, 'Cancelled', `${row.skuCode} left the Cancelled state`);
    }
    assert.deepEqual(await stock('CX-52'), afterCancel, 'stock moved on a cancelled booking');
  });

  test('INV-53 a cancelled line inside a live booking stays cancelled when the booking advances', async () => {
    const a = await product('CX-53-a', 40);
    const b = await product('CX-53-b', 40);
    const res0 = ok(await POST('/api/v1/reservations/direct-booking', U.alice, {
      items: [{ productId: String(a._id), quantity: 5 }, { productId: String(b._id), quantity: 7 }],
    }), 'booking');
    const orderId = res0.body.data.orderId;
    // One line cancelled on its own, the rest of the booking still live.
    await Order.collection.updateOne(
      { orderId, skuCode: 'CX-53-b' }, { $set: { status: 'Cancelled', stockState: 'released' } },
    );
    ok(await raisePo(orderId, U.sales, 'PO-53-X'), 'raise po');

    ok(await advance(orderId, 'Ready for Dispatch'), 'advance the live part');

    const rows = await lines(orderId);
    const dead = rows.find((r) => r.skuCode === 'CX-53-b');
    const live = rows.find((r) => r.skuCode === 'CX-53-a');
    assert.equal(dead.status, 'Cancelled', 'the cancelled line was swept back into the lifecycle');
    assert.equal(live.status, 'Ready for Dispatch', 'the live line did not advance');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// §12/§15 — SYNCHRONISATION, AUDIT AND PERMISSIONS             INV-41 … INV-45
// ════════════════════════════════════════════════════════════════════════════

describe('§12 Sales Desk synchronisation and audit', () => {
  test('INV-41 one edit reaches every table of the Sales Desk response', async () => {
    const p = await product('SD-41', 4);
    const orderId = await book(U.alice, p, 10);     // 4 booked + 6 indent
    const row = await lineFor(orderId, 'SD-41');

    ok(await setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'SD-41', quantity: 7 }]), 'edit');

    // `totals` is what the desk's three tables read — All Bookings,
    // Successfully Booked and Pending Indent — derived once by
    // utils/bookingBifurcation.js. See bookingTotals() in booking.shape.js.
    const b = (await deskView(orderId)).totals;
    assert.equal(b.allocatedQty, 4, 'Successfully Booked is wrong');
    assert.equal(b.pendingIndentQty, 3, 'Pending Indent is wrong');
    assert.equal(b.totalBookedQty, 7, 'All Bookings total is wrong');
    assert.equal(b.allocatedQty + b.pendingIndentQty, b.totalBookedQty, 'the three tables do not add up');
    // The line's own snapshot must agree with the live reservation, or the
    // drawer and the Indents table report different shortfalls.
    assert.equal((await lineFor(orderId, 'SD-41')).pendingQty, b.pendingIndentQty,
      "the line's stored pendingQty disagrees with the live indent");
    const s = await stock('SD-41');
    assert.equal(s.booked, b.allocatedQty, 'reserved inventory disagrees with the desk');
  });

  test('INV-42 the audit trail records the previous and updated quantities', async () => {
    const p = await product('AU-42', 20);
    const orderId = await book(U.alice, p, 5);
    const row = await lineFor(orderId, 'AU-42');

    ok(await setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'AU-42', quantity: 9 }]), 'edit');

    const entries = await AuditLog.find({ 'meta.orderId': orderId }).lean();
    const edit = entries.find((e) => JSON.stringify(e.meta ?? {}).includes('AU-42'));
    assert.ok(edit, `no audit entry carries the SKU: ${JSON.stringify(entries.map((e) => e.action))}`);
    const text = JSON.stringify(edit.meta);
    assert.ok(text.includes('5') && text.includes('9'),
      `the audit entry does not carry both quantities: ${text}`);
  });

  test('INV-42b a reduction absorbed by the indent writes NO stock movement', async () => {
    const p = await product('AU-42b', 3);
    const orderId = await book(U.alice, p, 5);
    const before = await movements(orderId, 'AU-42b');
    const row = await lineFor(orderId, 'AU-42b');

    ok(await setLines(orderId, U.sales, [{ id: String(row._id), skuCode: 'AU-42b', quantity: 3 }]), 'edit');

    assert.equal(await movements(orderId, 'AU-42b'), before,
      'cancelling an indent produced a stock movement');
  });

  test('INV-45 a customer cannot amend another booking, nor may a warehouse account', async () => {
    const p = await product('PM-45', 20);
    const orderId = await book(U.alice, p, 5);
    const row = await lineFor(orderId, 'PM-45');

    const foreign = await setLines(orderId, U.bob, [{ id: String(row._id), skuCode: 'PM-45', quantity: 1 }]);
    assert.ok(foreign.status === 403 || foreign.status === 404,
      `another customer reached the booking: ${foreign.status}`);

    const warehouse = await setLines(orderId, U.warehouse, [{ id: String(row._id), skuCode: 'PM-45', quantity: 1 }]);
    assert.equal(warehouse.status, 403, 'a warehouse account amended a booking');

    assert.equal((await lineFor(orderId, 'PM-45')).confirmedQty, 5);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// §7/§11/§14 — THE OTHER DOORS INTO THE SAME BOOKING        INV-54 … INV-62
//
// Everything below asks the same questions INV-49 … INV-53 asked, but through
// a DIFFERENT entry point. A guard that lives on one route is not a rule; it
// is a habit the next route has not picked up yet.
// ════════════════════════════════════════════════════════════════════════════

describe('§11 Alternative entry points and authorization', () => {
  const advance = (orderId, status, who = U.sales) =>
    PUT(`/api/v1/orders/booking/${orderId}/status`, who, { status });

  const dispatchedBooking = async (sku, onHand, qty, poRef) => {
    const p = await product(sku, onHand);
    const orderId = await book(U.alice, p, qty);
    ok(await raisePo(orderId, U.sales, poRef), 'raise po');
    ok(await advance(orderId, 'Ready for Dispatch'), 'ready');
    ok(await advance(orderId, 'Dispatched'), 'dispatched');
    return orderId;
  };

  test('INV-54 a dispatched line cannot have its SKU swapped, which would release the shipped units', async () => {
    const other = await product('SW-54-b', 50);
    const orderId = await dispatchedBooking('SW-54-a', 60, 10, 'PO-54-X');
    const before = { a: await stock('SW-54-a'), b: await stock('SW-54-b') };

    const row = await lineFor(orderId, 'SW-54-a');
    const res = await setLines(orderId, U.admin, [
      { id: String(row._id), skuCode: 'SW-54-b', quantity: 10 },
    ]);

    assert.equal(res.status, 409, 'a shipped line changed what it shipped');
    assert.match(res.body.message, /already been dispatched/i);
    assert.deepEqual(await stock('SW-54-a'), before.a, 'the shipped SKU was credited back');
    assert.deepEqual(await stock('SW-54-b'), before.b, 'the replacement SKU was debited anyway');
    assert.equal((await lineFor(orderId, 'SW-54-a')).confirmedQty, 10, 'the line was rewritten');
    assert.ok(other);
  });

  test('INV-55 a cancelled booking is refused a PO on BOTH routes', async () => {
    const p = await product('CX-55', 40);
    const orderId = await book(U.alice, p, 8);
    ok(await POST(`/api/v1/orders/${orderId}/cancel`, U.admin, {}), 'cancel');
    const after = await stock('CX-55');

    const sales = await raisePo(orderId, U.sales, 'PO-55-X');
    const orders = await PUT(`/api/v1/orders/${orderId}/po`, U.admin, { poNumber: 'PO-55-Y' });

    assert.ok(sales.status >= 400, `sales route raised a PO on a cancelled booking: ${sales.status}`);
    assert.ok(orders.status >= 400, `orders route raised a PO on a cancelled booking: ${orders.status}`);
    assert.deepEqual(await stock('CX-55'), after, 'stock moved on a cancelled booking');
    for (const row of await lines(orderId)) {
      assert.equal(row.status, 'Cancelled');
      assert.ok(!row.poNumber || row.poNumber === '-', `a PO number was stamped: ${row.poNumber}`);
    }
  });

  test('INV-56 a cancelled booking cannot be amended', async () => {
    const p = await product('CX-56', 40);
    const orderId = await book(U.alice, p, 8);
    const row = await lineFor(orderId, 'CX-56');
    ok(await POST(`/api/v1/orders/${orderId}/cancel`, U.admin, {}), 'cancel');
    const after = await stock('CX-56');

    const res = await setLines(orderId, U.admin, [
      { id: String(row._id), skuCode: 'CX-56', quantity: 20 },
    ]);

    assert.equal(res.status, 409, 'a cancelled booking was amended');
    assert.deepEqual(await stock('CX-56'), after, 'stock moved on a cancelled booking');
  });

  test('INV-57 the per-row status route cannot reactivate a cancelled booking either', async () => {
    const p = await product('CX-57', 40);
    const orderId = await book(U.alice, p, 8);
    const row = await lineFor(orderId, 'CX-57');
    ok(await POST(`/api/v1/orders/${orderId}/cancel`, U.admin, {}), 'cancel');

    // PUT /orders/:id/status takes a LINE id, not a booking id — a second door
    // into applyBookingStatus. It must be shut by the same guard.
    const res = await PUT(`/api/v1/orders/${row._id}/status`, U.admin, { status: 'Ready for Dispatch' });

    assert.ok(res.status >= 400, `the per-row route reactivated a cancelled booking: ${res.status}`);
    for (const r of await lines(orderId)) {
      assert.equal(r.status, 'Cancelled', 'a cancelled line left the Cancelled state');
    }
  });

  /**
   * ── §7 WHO MAY AMEND A COMMITTED BOOKING ─────────────────────────────────
   *
   * accessMode: 'user' makes the account's own ticks the whole answer
   * (utils/roleResolver.js), which is how a Sales user WITHOUT the key is
   * built here without inventing a Role row that would change every other
   * Sales user in the test.
   */
  const salesWith = (keys) => mkUser('Sales', {
    accessMode: 'user',
    userPermissions: keys,
  });
  const BASE = ['view_all_bookings', 'edit_booking_pre_po', 'raise_po', 'manage_orders'];

  test('INV-58 Admin may amend a booking whose PO is out', async () => {
    const p = await product('PM-58', 60);
    const orderId = await book(U.alice, p, 10);
    ok(await raisePo(orderId, U.sales, 'PO-58-X'), 'raise po');
    const row = await lineFor(orderId, 'PM-58');

    ok(await setLines(orderId, U.admin, [
      { id: String(row._id), skuCode: 'PM-58', quantity: 15 },
    ]), 'admin amendment');

    assert.equal((await lineFor(orderId, 'PM-58')).confirmedQty, 15);
  });

  test('INV-59 a Sales user WITH amend_booking_post_po may amend it', async () => {
    const who = await salesWith([...BASE, 'amend_booking_post_po']);
    const p = await product('PM-59', 60);
    const orderId = await book(U.alice, p, 10);
    ok(await raisePo(orderId, U.sales, 'PO-59-X'), 'raise po');
    const row = await lineFor(orderId, 'PM-59');

    ok(await setLines(orderId, who, [
      { id: String(row._id), skuCode: 'PM-59', quantity: 15 },
    ]), 'sales amendment');

    assert.equal((await lineFor(orderId, 'PM-59')).confirmedQty, 15);
  });

  test('INV-60 a Sales user WITHOUT it is refused 423, and the booking does not move', async () => {
    const who = await salesWith(BASE);
    const p = await product('PM-60', 60);
    const orderId = await book(U.alice, p, 10);
    ok(await raisePo(orderId, U.sales, 'PO-60-X'), 'raise po');
    const after = await stock('PM-60');
    const row = await lineFor(orderId, 'PM-60');

    const res = await setLines(orderId, who, [
      { id: String(row._id), skuCode: 'PM-60', quantity: 15 },
    ]);

    assert.equal(res.status, 423, 'the PO lock did not hold against a Sales user without the key');
    assert.match(res.body.message, /locked/i);
    assert.equal((await lineFor(orderId, 'PM-60')).confirmedQty, 10, 'the line changed anyway');
    assert.deepEqual(await stock('PM-60'), after, 'stock moved on a refused amendment');
  });

  test('INV-61 the same user may still amend BEFORE the PO — the key is about the lock, nothing else', async () => {
    const who = await salesWith(BASE);
    const p = await product('PM-61', 60);
    const orderId = await book(U.alice, p, 10);
    const row = await lineFor(orderId, 'PM-61');

    ok(await setLines(orderId, who, [
      { id: String(row._id), skuCode: 'PM-61', quantity: 15 },
    ]), 'pre-PO amendment');

    assert.equal((await lineFor(orderId, 'PM-61')).confirmedQty, 15);
  });

  test('INV-62 amend_booking_post_po does not grant the wider override', async () => {
    const who = await salesWith([...BASE, 'amend_booking_post_po']);
    const p = await product('PM-62', 60);
    const orderId = await book(U.alice, p, 10);
    ok(await raisePo(orderId, U.sales, 'PO-62-X'), 'raise po');

    // A SECOND PO is canOverrideLock() territory, which this key does not
    // reach. If it did, the separation of duties in config/permissions.js
    // would be gone without anyone deciding to remove it.
    const second = await raisePo(orderId, who, 'PO-62-SECOND');

    assert.ok(second.status >= 400, `a second PO was raised: ${second.status}`);
    const row = await lineFor(orderId, 'PM-62');
    assert.equal(row.poNumber, 'PO-62-X', 'the PO number was overwritten');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// THE RELATIONSHIP THE DATABASE VALIDATOR CANNOT EXPRESS       INV-63 … INV-65
// ════════════════════════════════════════════════════════════════════════════

describe('Stock integrity beyond available + booked === total', () => {
  test('INV-63 every lifecycle leaves bookedQuantity equal to what live lines claim', async () => {
    const p = await product('IG-63', 100);
    const keep = await book(U.alice, p, 20);
    const expire = await book(U.bob, p, 15);
    const amended = await book(U.alice, p, 10);

    const row = await lineFor(amended, 'IG-63');
    ok(await setLines(amended, U.sales, [{ id: String(row._id), skuCode: 'IG-63', quantity: 25 }]), 'amend');
    ok(await raisePo(keep, U.sales, 'PO-63-X'), 'raise po');
    await age(expire, 8);
    await runPoSettlement();

    const products = await Product.find({ skuCode: 'IG-63' }).lean();
    const orders = await Order.find({ skuCode: 'IG-63' }).lean();
    const findings = auditStockIntegrity({ products, orders });

    assert.deepEqual(findings, [], describeFindings(findings));
  });

  test('INV-64 the audit catches a D8-shaped row that the identity check cannot', async () => {
    // Synthetic, built by hand: stock held, no live line claiming it. This is
    // exactly the shape POST /api/orders used to write.
    await createProductModel('Koken').create({
      skuCode: 'IG-64', totalAvailableQuantity: 50, bookedQuantity: 12, availableForSale: 38,
    });
    await Order.create({
      orderId: 'SHR-FAKE-1', brand: 'Koken', user: U.alice._id, skuCode: 'IG-64',
      status: 'Booked', stockState: 'reserved', requestedQty: 12, confirmedQty: 0,
    });

    const products = await Product.find({ skuCode: 'IG-64' }).lean();
    const orders = await Order.find({ skuCode: 'IG-64' }).lean();

    // The database validator's rule still holds perfectly...
    const s = await stock('IG-64');
    assert.equal(s.available + s.booked, s.total, 'the identity should still hold — that is the point');

    // ...and the commitment check still finds it.
    const findings = auditStockIntegrity({ products, orders });
    assert.equal(findings.length, 1, describeFindings(findings));
    assert.equal(findings[0].kind, 'COMMITMENT_MISMATCH');
    assert.match(findings[0].message, /no live booking line claims/);
  });

  test('INV-65 a cancelled or released line claims nothing, and that is not a mismatch', async () => {
    const p = await product('IG-65', 40);
    const orderId = await book(U.alice, p, 9);
    ok(await POST(`/api/v1/orders/${orderId}/cancel`, U.admin, {}), 'cancel');

    const products = await Product.find({ skuCode: 'IG-65' }).lean();
    const orders = await Order.find({ skuCode: 'IG-65' }).lean();
    const findings = auditStockIntegrity({ products, orders });

    assert.deepEqual(findings, [], describeFindings(findings));
    assert.deepEqual(await stock('IG-65'), { total: 40, booked: 0, available: 40 });
    assert.ok(p);
  });
});
