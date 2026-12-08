/**
 * INDEPENDENT END-TO-END VERIFICATION of the "Synchronized MSIL code updates"
 * fix (commit 5193379).
 *
 * This file is NOT the author's test suite (tests/msil-sync.test.js). It was
 * written to probe the surfaces that suite does not touch:
 *
 *   - the Sales Desk DETAIL drawer and the picklist/pricing endpoint
 *   - the customer's own indent list (a different code path from /pending)
 *   - repeated edits, a swap between two SKUs, and a case-only change
 *   - the status-change email and the booking journey tables
 *   - unrelated records, stock figures and the ledger
 *
 * Everything is driven over real HTTP through the real app, with a real
 * MongoDB, exactly as the author's suite is.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

/*
 * SET BEFORE ANY IMPORT THAT REACHES utils/mailRecipients.js, which reads
 * SUPPORT_TEAM_EMAILS once at module load. Without it `supportRecipients()`
 * returns null and the SUPPORT copy of every indent mail is skipped - and the
 * support copy is the only one that renders the MSIL column (indentMail.js),
 * so test H1 would pass vacuously by finding no mail at all.
 */
process.env.SUPPORT_TEAM_EMAILS = 'support@shraddhaimpex.net';

import { startTestReplSet, stopTestMongo, clearCollections } from './helpers/mongo.js';
import { startServer } from './helpers/http.js';

let UserModel = null;
const sentMails = [];
mock.module(new URL('../server.js', import.meta.url).href, {
  namedExports: { io: { emit: () => {}, to: () => ({ emit: () => {} }) } },
});
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: {
    sendEmail: async (to, subject, body) => { sentMails.push({ to, subject, body }); return true; },
  },
});
mock.module(new URL('../middlewares/auth.js', import.meta.url).href, {
  namedExports: {
    protect: async (req, res, next) => {
      const id = req.headers['x-test-user'];
      const user = id && mongoose.isValidObjectId(id) ? await UserModel.findById(id).lean() : null;
      if (!user) return res.status(401).json({ success: false, message: 'Not authorized to access this route.' });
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
const { default: StockMovement } = await import('../models/StockMovement.js');
const { ProductKoken, ProductBIX } = await import('../models/Product.js');
const { seedBrands } = await import('../utils/brandRegistry.js');
const { buildBookingScheduleDoc } = await import('../utils/deliverySchedule.js');
const { buildBookingJourney } = await import('../utils/bookingJourney.js');

let server;
let U;

const OLD = 'MA0OLD00001';
const NEW = 'MA0NEW00002';
const ORDER_ID = 'BO-2026-000900';
const INDENT_ID = 'PI-2026-000900';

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
  email: `v${++seq}@example.com`,
  password: 'x'.repeat(12),
  user: `${role} ${seq}`,
  company: `${role} Co ${seq}`,
  role,
  brandAccess: { koken: true, bix: true, imada: true },
  ...extra,
})).toObject();

beforeEach(async () => {
  sentMails.length = 0;
  await clearCollections();
  await seedBrands();
  await Location.create({ code: 'MAIN', name: 'Main', isDefault: true, active: true });
  U = {
    im: await mkUser('Inventory Manager'),
    sales: await mkUser('Sales'),
    admin: await mkUser('Super Admin'),
    customer: await mkUser('Customer', {
      customerName: 'Maruti Suzuki India Ltd', customerCategory: 'MSIL', showMsilCode: true,
    }),
  };
});

const http = async (method, url, who, body) => {
  const headers = who ? { 'x-test-user': String(who._id) } : {};
  let payload;
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(`${server.url}${url}`, { method, headers, body: payload });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
};
const GET = (url, who) => http('GET', url, who);
const PATCH = (url, who, body) => http('PATCH', url, who, body);

const makeSku = (over = {}) => ProductKoken.create({
  skuCode: 'K-SYNC-1', description: 'Sync test SKU', msilCode: OLD,
  availableForSale: 120, totalAvailableQuantity: 200, bookedQuantity: 80, ...over,
});

const makeBooking = (over = {}) => Order.create({
  orderId: ORDER_ID, brand: 'Koken', user: U.customer._id, company: U.customer.company,
  skuCode: 'K-SYNC-1', msilCode: OLD, requestedQty: 40, bookedQty: 40, confirmedQty: 40,
  status: 'PO Received', poNumber: '7000012345',
  poGeneratedAt: new Date('2026-09-01T06:00:00Z'), lineSeq: 0, ...over,
});

const makeIndent = (productId, over = {}) => Reservation.create({
  reservationId: `RSV-${Math.random().toString(36).slice(2, 10)}`,
  customerId: U.customer._id, productId, reservedBy: U.customer._id,
  indentNumber: INDENT_ID, skuCode: 'K-SYNC-1', msilCode: OLD, quantity: 25,
  status: 'Pending', expiryDate: new Date('2027-01-01T00:00:00Z'), ...over,
});

const editCode = (to, sku = 'K-SYNC-1', brand = 'Koken') =>
  PATCH(`/api/v1/inventory/items/${sku}/planning`, U.im, { brand, msilCode: to });

/* ───────────────────────── A. surfaces not covered ───────────────────────── */

describe('A. Sales Desk detail drawer and picklist', () => {
  test('A1 the booking DETAIL endpoint (the drawer) shows the new code', async () => {
    await makeSku();
    await makeBooking();
    await editCode(NEW);

    const res = await GET(`/api/v1/sales/bookings/${ORDER_ID}`, U.sales);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.lines[0].msilCode, NEW);
  });

  test('A2 the pricing/picklist endpoint shows the new code', async () => {
    await makeSku();
    await makeBooking();
    await editCode(NEW);

    const res = await GET(`/api/v1/sales/bookings/${ORDER_ID}/pricing`, U.admin);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const lines = res.body.data?.lines || res.body.data?.quote?.lines || [];
    assert.ok(lines.length, `no lines in pricing payload: ${JSON.stringify(res.body.data).slice(0, 400)}`);
    assert.equal(lines[0].msilCode, NEW);
  });

  test('A3 the customer SELECTION LIST (/reservations) shows the new code', async () => {
    const p = await makeSku();
    // The selection list is `status: Reserved` held by the actor - not the
    // Pending indent rows that /reservations/pending serves.
    await makeIndent(p._id, { status: 'Reserved' });
    await editCode(NEW);

    const res = await GET('/api/v1/reservations', U.customer);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.length, 1, JSON.stringify(res.body.data));
    assert.equal(res.body.data[0].msilCode, NEW);
  });

  test('A4 a single booking read by id shows the new code', async () => {
    await makeSku();
    const row = await makeBooking();
    await editCode(NEW);

    const res = await GET(`/api/v1/orders/${row._id}`, U.customer);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.msilCode, NEW);
  });
});

/* ───────────────────────── B. repeated edits / edges ─────────────────────── */

describe('B. multiple updates and edge cases', () => {
  test('B1 three successive edits each land; the last one wins everywhere', async () => {
    await makeSku();
    await makeBooking();

    for (const code of ['MA0AAA00001', 'MA0BBB00002', 'MA0CCC00003']) {
      assert.equal((await editCode(code)).status, 200, `edit to ${code}`);
      const orders = await GET('/api/v1/orders', U.customer);
      const desk = await GET('/api/v1/sales/bookings', U.sales);
      assert.equal(orders.body.data[0].msilCode, code, `customer portal after ${code}`);
      assert.equal(
        desk.body.data.find((b) => b.orderId === ORDER_ID).lines[0].msilCode, code,
        `sales desk after ${code}`,
      );
    }
  });

  test('B2 two SKUs SWAPPING codes do not cross-contaminate', async () => {
    await ProductKoken.create({ skuCode: 'K-A', description: 'A', msilCode: 'MA0AAA00001', availableForSale: 10 });
    await ProductKoken.create({ skuCode: 'K-B', description: 'B', msilCode: 'MA0BBB00002', availableForSale: 10 });
    await makeBooking({ skuCode: 'K-A', msilCode: 'MA0AAA00001', lineSeq: 0 });
    await makeBooking({ skuCode: 'K-B', msilCode: 'MA0BBB00002', lineSeq: 1 });

    // Park A's code, give A's old code to B, then give B's old code to A.
    assert.equal((await editCode('MA0TMP00009', 'K-A')).status, 200);
    assert.equal((await editCode('MA0AAA00001', 'K-B')).status, 200);
    assert.equal((await editCode('MA0BBB00002', 'K-A')).status, 200);

    const res = await GET('/api/v1/orders', U.customer);
    const bySku = Object.fromEntries(res.body.data.map((r) => [r.skuCode, r.msilCode]));
    assert.deepEqual(bySku, { 'K-A': 'MA0BBB00002', 'K-B': 'MA0AAA00001' });
  });

  test('B3 a CASE-ONLY change is accepted and propagates', async () => {
    await makeSku({ msilCode: 'ma0old00001' });
    await makeBooking({ msilCode: 'ma0old00001' });

    const r = await editCode('MA0OLD00001');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const res = await GET('/api/v1/orders', U.customer);
    assert.equal(res.body.data[0].msilCode, 'MA0OLD00001');
  });

  test('B4 a duplicate code is REFUSED and nothing moves', async () => {
    await makeSku();
    await ProductKoken.create({ skuCode: 'K-OTHER', description: 'Other', msilCode: 'MA0DUP00001', availableForSale: 5 });
    await makeBooking();

    const r = await editCode('ma0dup00001');            // same code, other case
    assert.equal(r.status, 400, `expected refusal, got ${r.status}: ${JSON.stringify(r.body)}`);

    assert.equal((await ProductKoken.findOne({ skuCode: 'K-SYNC-1' }).lean()).msilCode, OLD);
    const res = await GET('/api/v1/orders', U.customer);
    assert.equal(res.body.data[0].msilCode, OLD, 'the booking still shows the unchanged code');
  });

  test('B5 clearing then re-setting a code round-trips', async () => {
    await makeSku();
    await makeBooking();

    assert.equal((await editCode('')).status, 200);
    assert.equal((await GET('/api/v1/orders', U.customer)).body.data[0].msilCode, null);

    assert.equal((await editCode(NEW)).status, 200);
    assert.equal((await GET('/api/v1/orders', U.customer)).body.data[0].msilCode, NEW);
  });

  test('B6 an edit on one brand leaves the same SKU code on another brand alone', async () => {
    await ProductKoken.create({ skuCode: 'SHARED', description: 'K', msilCode: 'MA0KOK00001', availableForSale: 5 });
    await ProductBIX.create({ skuCode: 'SHARED', description: 'B', msilCode: 'MA0BIX00001', availableForSale: 5 });
    await makeBooking({ skuCode: 'SHARED', brand: 'Koken', msilCode: 'MA0KOK00001', lineSeq: 0 });
    await makeBooking({ skuCode: 'SHARED', brand: 'BIX', msilCode: 'MA0BIX00001', lineSeq: 1 });

    assert.equal((await editCode('MA0KOK00099', 'SHARED', 'Koken')).status, 200);

    const res = await GET('/api/v1/orders', U.customer);
    const byBrand = Object.fromEntries(res.body.data.map((r) => [r.brand, r.msilCode]));
    assert.deepEqual(byBrand, { Koken: 'MA0KOK00099', BIX: 'MA0BIX00001' });
    assert.equal((await ProductBIX.findOne({ skuCode: 'SHARED' }).lean()).msilCode, 'MA0BIX00001');
  });
});

/* ───────────────────── C. documents, emails and journeys ─────────────────── */

describe('C. newly generated documents and mails', () => {
  test('C1 a delivery-schedule document built AFTER the edit quotes the new code', async () => {
    const p = await makeSku();
    await makeBooking();
    await makeIndent(p._id);
    await editCode(NEW);

    const doc = await buildBookingScheduleDoc(ORDER_ID);
    assert.equal(doc.lines[0].msilCode, NEW);
    assert.equal(doc.indentLines[0].msilCode, NEW);
  });

  test('C2 the booking journey (status-mail tables) quotes the new code', async () => {
    await makeSku();
    await makeBooking();
    await editCode(NEW);

    const j = await buildBookingJourney({ orderId: ORDER_ID });
    assert.equal(j.summary.lines[0].msilCode, NEW);
  });

  test('C3 a status-change mail sent after the edit carries the new code', async () => {
    await makeSku();
    await makeBooking();
    await editCode(NEW);
    sentMails.length = 0;

    const r = await http('PUT', `/api/v1/orders/booking/${ORDER_ID}/status`, U.sales, {
      status: 'Ready for Dispatch',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const mail = sentMails.find((m) => /dispatch/i.test(m.subject || ''));
    assert.ok(mail, `no status mail sent; got ${JSON.stringify(sentMails.map((m) => m.subject))}`);
    assert.ok(!mail.body.includes(OLD), 'the mail must not quote the superseded code');
  });
});

/* ──────────────────── D. nothing unrelated is disturbed ──────────────────── */

describe('D. isolation', () => {
  test('D1 an edit writes NO stock movement and moves no quantity', async () => {
    const p = await makeSku();
    await makeBooking();
    const before = await ProductKoken.findById(p._id).lean();
    const movesBefore = await StockMovement.countDocuments({});

    await editCode(NEW);

    const after = await ProductKoken.findById(p._id).lean();
    assert.equal(await StockMovement.countDocuments({}), movesBefore, 'no ledger entry');
    for (const f of ['availableForSale', 'totalAvailableQuantity', 'bookedQuantity']) {
      assert.equal(after[f], before[f], f);
    }
  });

  test('D2 another customer\'s booking on a DIFFERENT sku is untouched', async () => {
    const other = await mkUser('Customer', { customerCategory: 'MSIL', showMsilCode: true });
    await makeSku();
    await ProductKoken.create({ skuCode: 'K-OTHER', description: 'Other', msilCode: 'MA0OTH00001', availableForSale: 50 });
    await makeBooking();
    await Order.create({
      orderId: 'BO-2026-000901', brand: 'Koken', user: other._id, company: other.company,
      skuCode: 'K-OTHER', msilCode: 'MA0OTH00001', requestedQty: 5, bookedQty: 5,
      confirmedQty: 5, status: 'PO Received', lineSeq: 0,
    });

    await editCode(NEW);

    const res = await GET('/api/v1/orders', other);
    assert.equal(res.body.data[0].msilCode, 'MA0OTH00001');
    assert.equal(res.body.data[0].orderId, 'BO-2026-000901');
  });

  test('D3 booking status and quantities are unchanged by the edit', async () => {
    await makeSku();
    await makeBooking();
    const before = await Order.findOne({ orderId: ORDER_ID }).lean();
    await editCode(NEW);
    const after = await Order.findOne({ orderId: ORDER_ID }).lean();
    for (const f of ['status', 'confirmedQty', 'bookedQty', 'requestedQty', 'poNumber', 'stockState']) {
      assert.equal(String(after[f]), String(before[f]), f);
    }
  });
});

/* ───────────────────────── E. persistence / repeat reads ─────────────────── */

describe('E. the change persists', () => {
  test('E1 three consecutive reads after the edit all agree (a refresh shows the same)', async () => {
    await makeSku();
    await makeBooking();
    await editCode(NEW);
    for (let i = 0; i < 3; i += 1) {
      const res = await GET('/api/v1/orders', U.customer);
      assert.equal(res.body.data[0].msilCode, NEW, `read ${i + 1}`);
    }
  });

  test('E2 the Customer Portal and the Sales Desk agree on the same booking', async () => {
    await makeSku();
    await makeBooking();
    await editCode(NEW);

    const cust = await GET('/api/v1/orders', U.customer);
    const desk = await GET('/api/v1/sales/bookings', U.sales);
    const detail = await GET(`/api/v1/sales/bookings/${ORDER_ID}`, U.sales);
    assert.equal(cust.body.data[0].msilCode, NEW);
    assert.equal(desk.body.data.find((b) => b.orderId === ORDER_ID).lines[0].msilCode, NEW);
    assert.equal(detail.body.data.lines[0].msilCode, NEW);
  });
});

/* ───────────── F. the gaps found by inspection, probed directly ──────────── */

describe('F. remaining gaps', () => {
  test('F1 a line the desk REMOVED shows no MSIL code on the journey, '
    + 'though the master still holds one', async () => {
    await makeSku();
    await ProductKoken.create({
      skuCode: 'K-DROP', description: 'Dropped', msilCode: 'MA0DRP00001',
      availableForSale: 100, totalAvailableQuantity: 100,
    });
    await makeBooking({ status: 'Booked', poNumber: null, poGeneratedAt: null, stockState: 'reserved' });
    await makeBooking({
      skuCode: 'K-DROP', msilCode: 'MA0DRP00001', lineSeq: 1, status: 'Booked',
      poNumber: null, poGeneratedAt: null, stockState: 'reserved',
      requestedQty: 10, bookedQty: 10, confirmedQty: 10,
    });

    // Remove the K-DROP line through the real edit endpoint.
    const edit = await http('PUT', `/api/v1/sales/bookings/${ORDER_ID}/items`, U.admin, {
      lines: [{ skuCode: 'K-SYNC-1', quantity: 40 }],
    });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));

    const j = await buildBookingJourney({ orderId: ORDER_ID });
    const dropped = j.summary.lines.find((l) => l.skuCode === 'K-DROP');
    assert.ok(dropped, `K-DROP not on the journey: ${JSON.stringify(j.summary.lines)}`);
    assert.equal(
      dropped.msilCode, 'MA0DRP00001',
      'the removed line should carry the code the master still holds',
    );
  });

  test('F2 the cancel-booking RESPONSE quotes the stamped code, not the current one', async () => {
    await makeSku();
    await makeBooking({ status: 'Booked', poNumber: null, poGeneratedAt: null, stockState: 'reserved' });
    await editCode(NEW);

    const r = await http('POST', `/api/v1/orders/${ORDER_ID}/cancel`, U.admin, { reason: 'test' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(
      r.body.data.lines[0].msilCode, NEW,
      'the cancellation response should quote the current code',
    );
  });
});

/* ───────────── G. the brand must select the product, not the index ───────── */

describe('G. an ambiguous SKU code is disambiguated, never guessed', () => {
  const twoBrands = async () => {
    await ProductKoken.create({ skuCode: 'SHARED', description: 'K', msilCode: 'MA0KOK00001', availableForSale: 5 });
    await ProductBIX.create({ skuCode: 'SHARED', description: 'B', msilCode: 'MA0BIX00001', availableForSale: 5 });
  };

  test('G1 GET /items/:sku?brand= returns the brand that was asked for', async () => {
    await twoBrands();
    const k = await GET('/api/v1/inventory/items/SHARED?brand=Koken', U.im);
    const b = await GET('/api/v1/inventory/items/SHARED?brand=BIX', U.im);
    assert.equal(k.body.data.brand, 'Koken');
    assert.equal(k.body.data.msilCode, 'MA0KOK00001');
    assert.equal(b.body.data.brand, 'BIX');
    assert.equal(b.body.data.msilCode, 'MA0BIX00001');
  });

  test('G2 the brand is matched whatever its case', async () => {
    await twoBrands();
    const r = await GET('/api/v1/inventory/items/SHARED?brand=koken', U.im);
    assert.equal(r.body.data.brand, 'Koken');
  });

  test('G3 GET with NO brand on an ambiguous code is refused, naming both', async () => {
    await twoBrands();
    const r = await GET('/api/v1/inventory/items/SHARED', U.im);
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.message, /Give the brand/);
    assert.match(r.body.message, /Koken/);
    assert.match(r.body.message, /BIX/);
  });

  test('G4 a code only ONE brand holds still needs no brand', async () => {
    await makeSku();
    const r = await GET('/api/v1/inventory/items/K-SYNC-1', U.im);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.msilCode, OLD);
  });

  test('G5 PATCH .../planning edits the brand it was told to, and only that one', async () => {
    await twoBrands();
    const r = await editCode('MA0KOK00099', 'SHARED', 'Koken');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.brand, 'Koken', 'the response names the brand that was edited');

    assert.equal((await ProductKoken.findOne({ skuCode: 'SHARED' }).lean()).msilCode, 'MA0KOK00099');
    assert.equal((await ProductBIX.findOne({ skuCode: 'SHARED' }).lean()).msilCode, 'MA0BIX00001');
  });

  test('G6 PATCH with NO brand on an ambiguous code writes NOTHING', async () => {
    await twoBrands();
    const r = await PATCH('/api/v1/inventory/items/SHARED/planning', U.im, { msilCode: 'MA0ZZZ00099' });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal((await ProductKoken.findOne({ skuCode: 'SHARED' }).lean()).msilCode, 'MA0KOK00001');
    assert.equal((await ProductBIX.findOne({ skuCode: 'SHARED' }).lean()).msilCode, 'MA0BIX00001');
  });

  test('G7 a brand the caller cannot see answers 404, not 403', async () => {
    await twoBrands();
    // NOT an Inventory Manager: that role is in INVENTORY_ROLES, which
    // `seesAllBrands` short-circuits to every brand regardless of the flags.
    // A brand-scoped internal account is one whose own brandAccess decides.
    const narrow = await mkUser('Sales', {
      brandAccess: { koken: true, bix: false, imada: false },
    });
    const r = await GET('/api/v1/inventory/items/SHARED?brand=BIX', narrow);
    assert.equal(r.status, 404, JSON.stringify(r.body));
    // ...and with no brand it is NOT ambiguous for them: they see one product.
    const own = await GET('/api/v1/inventory/items/SHARED', narrow);
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.data.brand, 'Koken');
  });

  test('G8 the two brands stay independent through the booking payload', async () => {
    await twoBrands();
    await makeBooking({ skuCode: 'SHARED', brand: 'Koken', msilCode: 'MA0KOK00001', lineSeq: 0 });
    await makeBooking({ skuCode: 'SHARED', brand: 'BIX', msilCode: 'MA0BIX00001', lineSeq: 1 });

    assert.equal((await editCode('MA0KOK00099', 'SHARED', 'Koken')).status, 200);

    const res = await GET('/api/v1/orders', U.customer);
    const byBrand = Object.fromEntries(res.body.data.map((r) => [r.brand, r.msilCode]));
    assert.deepEqual(byBrand, { Koken: 'MA0KOK00099', BIX: 'MA0BIX00001' });
  });
});

/* ──────────── H. the material-inward support mail (defect 4) ─────────────── */

describe('H. the material-inward support mail', () => {
  test('H1 quotes the code the master holds now, not the indent\'s snapshot', async () => {
    const { processAvailableIndents } = await import('../modules/inventory/indentAvailability.service.js');
    // Stock short of the indent, so it stays OPEN after the auto-book pass -
    // which is the case that sends the material-inward notice.
    const p = await makeSku({ availableForSale: 0, totalAvailableQuantity: 0, bookedQuantity: 0 });
    await makeIndent(p._id, { status: 'Pending', quantity: 25 });
    await editCode(NEW);
    sentMails.length = 0;

    // `event: 'material-inward'` is the gate on the notice - see
    // processAvailableIndents(); the default 'stock-change' sends nothing.
    await processAvailableIndents(['K-SYNC-1'], {
      event: 'material-inward',
      reference: 'GRN-1',
      inwardBySku: new Map([['K-SYNC-1', 5]]),
    });

    const support = sentMails.find((m) => /MSIL Code/i.test(m.body || ''));
    assert.ok(support, `no support copy sent: ${JSON.stringify(sentMails.map((m) => m.subject))}`);
    assert.ok(support.body.includes(NEW), 'the support mail should carry the current code');
    assert.ok(!support.body.includes(OLD), 'and not the superseded one');
  });
});
