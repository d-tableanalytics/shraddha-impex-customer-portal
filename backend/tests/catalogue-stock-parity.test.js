/**
 * Catalogue / Inventory stock parity.
 *
 * THE DEFECT (reported 4 Dec 2026, SKU 14146M.150-14)
 * ---------------------------------------------------
 * Inventory Master showed 62 on hand and 62 available. The Product Catalogue
 * showed 0 for the same SKU, to the same user, at the same moment. A
 * comparison across 8,577 live SKUs found 122 displaying different
 * availability on the two screens: 93 where the catalogue read LOW (1,693
 * units invisible to customers) and 29 where it read HIGH (2,942 units).
 *
 * Cause: two stores. The master read `stockbalances` (the M3 ledger
 * projection); the catalogue read the product document's own
 * `availableForSale`. Nothing kept them in step on every write path.
 *
 * THE FIX: one store, read through one function — `readStock()` in
 * utils/stockAvailability.js. The product document wins because it is the
 * field the booking engine atomically decrements, so "available" means
 * BOOKABLE; because it is the provably correct side on the 48 SKUs classified
 * `ledger-incomplete`; and because reading it writes nothing.
 *
 * These tests assert parity STRUCTURALLY — the same SKU is fetched from every
 * endpoint that reports stock and the figures are compared to each other,
 * rather than each being checked against a constant. A future change that
 * moves one screen to a different source fails here even if its own number
 * looks reasonable.
 *
 * Same harness as stock-integrity.test.js: the real app over HTTP, real
 * permissions, an in-memory replica set.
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
const { default: Location } = await import('../models/Location.js');
const { default: StockBalance } = await import('../models/StockBalance.js');
const { default: InventoryConfig } = await import('../models/InventoryConfig.js');
const { Product, createProductModel } = await import('../models/Product.js');
const { seedBrands } = await import('../utils/brandRegistry.js');
const { reserveStock } = await import('../utils/stockLedger.js');

let server;
let U;

before(async () => { await startTestReplSet(); server = await startServer(app); });
after(async () => { await server?.close(); await stopTestMongo(); });

let seq = 0;
const mkUser = async (role, extra = {}) => (await User.create({
  email: `${role.replace(/\s/g, '').toLowerCase()}${++seq}@example.com`, password: 'x'.repeat(12),
  user: `${role} ${seq}`, company: `${role} Co ${seq}`, role, ...extra,
})).toObject();

beforeEach(async () => {
  await clearCollections();
  await seedBrands();
  await Location.create({ code: 'MAIN', name: 'Main', isDefault: true, active: true });
  await InventoryConfig.create({ scope: 'global', indentAssignmentMode: 'auto', effectiveFrom: new Date(0) });
  U = {
    admin: await mkUser('Admin'),
    sales: await mkUser('Sales'),
    customer: await mkUser('Customer', { brandAccess: { koken: true }, moq: 'SKIP' }),
  };
});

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

const product = (sku, { total = 0, booked = 0, afs = total - booked, moq = 1, inTransit = 0 } = {}, brand = 'Koken') =>
  createProductModel(brand).create({
    skuCode: sku, totalAvailableQuantity: total, bookedQuantity: booked,
    availableForSale: afs, inTransitQty: inTransit, moq,
  });

/** A ledger position that DISAGREES with the product document. */
const balance = (sku, { onHand, reserved = 0, incoming = 0 }, brand = 'Koken') => StockBalance.create({
  skuCode: sku, brand, location: new mongoose.Types.ObjectId(), locationCode: 'MAIN',
  onHand, reserved, incoming,
});

const rowFor = (body, sku) => (body?.data || []).find((r) => r.skuCode === sku);

/**
 * Every figure the system reports for one SKU, from every endpoint that
 * reports one. The point of the suite is that these must be equal.
 */
const everyReportedAvailable = async (sku, who) => {
  const master = await GET(`/api/v1/inventory/items/${encodeURIComponent(sku)}`, U.admin);
  const list = await GET(`/api/v1/inventory/items?search=${encodeURIComponent(sku)}`, U.admin);
  const imsLookup = await POST('/api/v1/inventory/items/lookup', U.admin, { skuCodes: [sku] });
  const catalogue = await GET(`/api/v1/products?search=${encodeURIComponent(sku)}`, who);
  const detail = await GET(`/api/v1/products/koken/${encodeURIComponent(sku)}`, who);
  const picker = await GET(`/api/v1/products/search?search=${encodeURIComponent(sku)}`, who);
  const bulk = await POST('/api/v1/products/lookup', who, { skuCodes: [sku] });

  return {
    'inventory master detail': master.body.data.balances.available,
    'inventory master list': rowFor(list.body, sku).balances.available,
    'inventory bulk lookup': imsLookup.body.data.find((d) => d.skuCode === sku).available,
    'catalogue list': rowFor(catalogue.body, sku).availableForSale,
    'catalogue detail': detail.body.data.availableForSale,
    'catalogue picker': rowFor(picker.body, sku).availableForSale,
    'catalogue bulk lookup': bulk.body.data.find((d) => d.skuCode === sku).available,
  };
};

const allEqual = (figures, expected) => {
  const values = Object.values(figures);
  assert.deepEqual(
    values, values.map(() => expected),
    `the endpoints disagree: ${JSON.stringify(figures, null, 2)}`,
  );
};

// ════════════════════════════════════════════════════════════════════════════
// PARITY
// ════════════════════════════════════════════════════════════════════════════

describe('Every screen reports one stock figure', () => {
  test('CSP-01 the reported SKU: all seven endpoints agree, ledger disagreeing', async () => {
    // The exact reported shape: ledger says 62, product document says 0.
    await product('14146M.150-14', { total: 0, booked: 0, afs: 0 });
    await balance('14146M.150-14', { onHand: 62 });

    allEqual(await everyReportedAvailable('14146M.150-14', U.admin), 0);
  });

  test('CSP-02 and when the product document is the one carrying stock', async () => {
    await product('PAR-STOCK', { total: 100, booked: 0, afs: 100 });
    await balance('PAR-STOCK', { onHand: 0 });

    allEqual(await everyReportedAvailable('PAR-STOCK', U.admin), 100);
  });

  test('CSP-03 with stock booked against it', async () => {
    await product('PAR-BOOKED', { total: 100, booked: 40, afs: 60 });
    await balance('PAR-BOOKED', { onHand: 7, reserved: 3 });

    const figures = await everyReportedAvailable('PAR-BOOKED', U.admin);
    allEqual(figures, 60);

    // On hand and reserved travel together with it.
    const master = await GET('/api/v1/inventory/items/PAR-BOOKED', U.admin);
    const cat = rowFor((await GET('/api/v1/products?search=PAR-BOOKED', U.admin)).body, 'PAR-BOOKED');
    assert.equal(master.body.data.balances.onHand, cat.totalAvailableQuantity);
    assert.equal(master.body.data.balances.reserved, cat.bookedQuantity);
    assert.equal(master.body.data.balances.inTransit, cat.inTransitQty);
  });

  test('CSP-04 a CUSTOMER and an Admin are shown the same number', async () => {
    await product('PAR-ROLE', { total: 80, booked: 5, afs: 75 });
    await balance('PAR-ROLE', { onHand: 999 });

    for (const who of [U.admin, U.sales, U.customer]) {
      allEqual(await everyReportedAvailable('PAR-ROLE', who), 75);
    }
  });

  test('CSP-05 the figure shown is the figure a booking is granted from', async () => {
    // This is the whole justification for choosing this side. Book it down,
    // and every screen must move with it in the same step.
    const p = await product('PAR-GRANT', { total: 30, booked: 0, afs: 30 });
    await balance('PAR-GRANT', { onHand: 5 });

    allEqual(await everyReportedAvailable('PAR-GRANT', U.customer), 30);
    assert.equal(await reserveStock(p, 12, null, { workflow: 'booking-confirm' }), true);
    allEqual(await everyReportedAvailable('PAR-GRANT', U.customer), 18);
  });

  test('CSP-06 a SKU with no ledger row at all still agrees', async () => {
    await product('PAR-NOLEDGER', { total: 45, booked: 0, afs: 45 });
    allEqual(await everyReportedAvailable('PAR-NOLEDGER', U.admin), 45);
  });

  test('CSP-07 sorting by stock orders on the figure the rows display', async () => {
    await product('PAR-S1', { total: 10, booked: 0, afs: 10 });
    await product('PAR-S2', { total: 500, booked: 0, afs: 500 });
    await product('PAR-S3', { total: 50, booked: 0, afs: 50 });
    // A ledger that would invert the order if anything still read it.
    await balance('PAR-S1', { onHand: 9000 });
    await balance('PAR-S2', { onHand: 1 });

    const cat = await GET('/api/v1/products?sort=stock-desc&limit=50', U.admin);
    const ims = await GET('/api/v1/inventory/items?sort=stock-desc&limit=50', U.admin);
    const order = ['PAR-S2', 'PAR-S3', 'PAR-S1'];
    assert.deepEqual(cat.body.data.map((r) => r.skuCode).slice(0, 3), order);
    assert.deepEqual(ims.body.data.map((r) => r.skuCode).slice(0, 3), order, 'both lists must sort alike');
  });

  test('CSP-08 the dashboard out-of-stock tile counts the same figure', async () => {
    await product('PAR-GONE', { total: 0, booked: 0, afs: 0 });
    await balance('PAR-GONE', { onHand: 400 });        // ledger thinks it is stocked
    await product('PAR-HAS', { total: 400, booked: 0, afs: 400 });
    await balance('PAR-HAS', { onHand: 0 });           // ledger thinks it is empty

    const res = await GET('/api/v1/dashboard/stats', U.admin);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.lowStockAlerts, 1);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// WHAT MUST NOT HAVE CHANGED
// ════════════════════════════════════════════════════════════════════════════

describe('The fix is read-only and leaves booking alone', () => {
  test('CSP-09 reading any of these screens writes no stock quantity', async () => {
    await product('PAR-RO', { total: 70, booked: 10, afs: 60 });
    await balance('PAR-RO', { onHand: 3 });
    const before = await Product.findOne({ skuCode: 'PAR-RO' }).lean();

    await everyReportedAvailable('PAR-RO', U.customer);
    await GET('/api/v1/products?sort=stock-desc', U.admin);
    await GET('/api/v1/dashboard/stats', U.admin);

    const after = await Product.findOne({ skuCode: 'PAR-RO' }).lean();
    assert.equal(after.totalAvailableQuantity, before.totalAvailableQuantity);
    assert.equal(after.bookedQuantity, before.bookedQuantity);
    assert.equal(after.availableForSale, before.availableForSale);
    assert.equal(String(after.updatedAt), String(before.updatedAt), 'the product document was rewritten');

    // The ledger is untouched too — this fix reads neither store destructively.
    const bal = await StockBalance.findOne({ skuCode: 'PAR-RO' }).lean();
    assert.equal(bal.onHand, 3);
  });

  test('CSP-10 the booking guard is unchanged and still refuses an oversell', async () => {
    const p = await product('PAR-GUARD', { total: 10, booked: 0, afs: 10 });
    await balance('PAR-GUARD', { onHand: 400 });

    assert.equal(await reserveStock(p, 4, null, { workflow: 'booking-confirm' }), true);
    assert.equal(await reserveStock(p, 99, null, { workflow: 'booking-confirm' }), false);

    const after = await Product.findOne({ skuCode: 'PAR-GUARD' }).lean();
    assert.equal(after.availableForSale, 6, 'a refused reservation must not move the counter');
    assert.equal(after.bookedQuantity, 4);
    assert.equal(after.availableForSale + after.bookedQuantity, after.totalAvailableQuantity);
  });

  test('CSP-11 retiring a SKU is still fenced by the LEDGER, and says so', async () => {
    // The guard stays conservative on purpose: a SKU whose movement history
    // still shows stock must not be retired, even though the row reads 0.
    await product('PAR-RETIRE', { total: 0, booked: 0, afs: 0 });
    await balance('PAR-RETIRE', { onHand: 62 });

    const res = await http('PATCH', '/api/v1/inventory/items/PAR-RETIRE/planning', U.admin, {
      status: 'Discontinued',
    });
    assert.equal(res.status, 400);
    const message = JSON.stringify(res.body);
    assert.match(message, /ledger/i, 'the refusal must name the ledger as its source');
    assert.match(message, /62/, 'and quote the ledger position');
  });
});
