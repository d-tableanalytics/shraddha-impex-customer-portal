/**
 * EDITING AN MSIL CODE REACHES EVERY SCREEN THAT SHOWS IT.
 *
 * ===========================================================================
 * THE DEFECT
 * ===========================================================================
 *
 * `Product.msilCode` is the Inventory Master's answer and it is editable. Every
 * operational record that mentions a code holds a COPY, stamped when the record
 * was written — `Order.msilCode`, `Reservation.msilCode`. So an edit moved the
 * master and left every booking, indent, PO, delivery schedule, report and
 * export quoting the code the SKU answered to on the day it was ordered.
 *
 * The customer's paperwork then disagreed with ours on the one field an MSIL
 * customer reconciles by, and nothing anywhere said which of the two was right.
 *
 * ===========================================================================
 * WHAT IS PINNED HERE
 * ===========================================================================
 *
 *   1. the edit lands on records that ALREADY EXISTED, on both portals;
 *   2. a record created AFTER the edit carries the new code too;
 *   3. CLEARING a code clears it, rather than falling back to the stamp — the
 *      trap a `??` fallback would walk straight into;
 *   4. HISTORY IS UNTOUCHED: the stored copies, the audit trail and the ledger
 *      still say what they said;
 *   5. the edit moves NO STOCK and breaks no relationship — the thing the
 *      requirement is most insistent about.
 *
 * Driven over HTTP through the real app, because "reaches every screen" is a
 * claim about responses, not about a helper.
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
const { default: AuditLog } = await import('../models/AuditLog.js');
const { ProductKoken, ProductBIX } = await import('../models/Product.js');
const { seedBrands } = await import('../utils/brandRegistry.js');
const { buildBookingScheduleDoc } = await import('../utils/deliverySchedule.js');
const { gatherBookingRows, gatherIndentRows } = await import('../modules/orders/historyReport.service.js');
const { currentMsilCodes, resolveMsil } = await import('../utils/msilResolver.js');

let server;
let U;

const OLD_CODE = 'MA0OLD00001';
const NEW_CODE = 'MA0NEW00002';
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
  email: `msil${++seq}@example.com`,
  password: 'x'.repeat(12),
  user: `${role} ${seq}`,
  company: `${role} Co ${seq}`,
  role,
  brandAccess: { koken: true, bix: true, imada: true },
  ...extra,
})).toObject();

beforeEach(async () => {
  await clearCollections();
  await seedBrands();
  await Location.create({ code: 'MAIN', name: 'Main', isDefault: true, active: true });
  U = {
    im: await mkUser('Inventory Manager'),
    sales: await mkUser('Sales'),
    customer: await mkUser('Customer', {
      customerName: 'Maruti Suzuki India Ltd',
      customerCategory: 'MSIL',
    }),
  };
});

const http = async (method, url, who, body) => {
  const headers = who ? { 'x-test-user': String(who._id) } : {};
  let payload;
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(`${server.url}${url}`, { method, headers, body: payload });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const GET = (url, who) => http('GET', url, who);
const PATCH = (url, who, body) => http('PATCH', url, who, body);

/** The SKU, with stock on it so the "stock is untouched" assertions mean something. */
const makeSku = (over = {}) => ProductKoken.create({
  skuCode: 'K-SYNC-1',
  description: 'Sync test SKU',
  msilCode: OLD_CODE,
  availableForSale: 120,
  totalAvailableQuantity: 200,
  bookedQuantity: 80,
  ...over,
});

/** A booking line stamped with the OLD code, as every pre-existing row is. */
const makeBooking = (over = {}) => Order.create({
  orderId: ORDER_ID,
  brand: 'Koken',
  user: U.customer._id,
  company: U.customer.company,
  skuCode: 'K-SYNC-1',
  msilCode: OLD_CODE,
  requestedQty: 40,
  bookedQty: 40,
  confirmedQty: 40,
  status: 'PO Received',
  poNumber: '7000012345',
  poGeneratedAt: new Date('2026-09-01T06:00:00Z'),
  lineSeq: 0,
  ...over,
});

/** An indent line, likewise stamped with the OLD code. */
const makeIndent = (productId, over = {}) => Reservation.create({
  reservationId: `RSV-${Math.random().toString(36).slice(2, 10)}`,
  customerId: U.customer._id,
  productId,
  reservedBy: U.customer._id,
  indentNumber: INDENT_ID,
  skuCode: 'K-SYNC-1',
  msilCode: OLD_CODE,
  quantity: 25,
  status: 'Pending',
  expiryDate: new Date('2027-01-01T00:00:00Z'),
  ...over,
});

/** Edit the code through the real Inventory Master endpoint. */
const editCode = (to) =>
  PATCH('/api/v1/inventory/items/K-SYNC-1/planning', U.im, { brand: 'Koken', msilCode: to });

/* ────────────────────────────────────────────────────────────────────────── */

describe('an edit reaches records that already existed', () => {
  test('the Customer Portal booking history shows the new code', async () => {
    const p = await makeSku();
    await makeBooking();

    const before = await GET('/api/v1/orders', U.customer);
    assert.equal(before.body.data[0].msilCode, OLD_CODE);

    assert.equal((await editCode(NEW_CODE)).status, 200);

    const after = await GET('/api/v1/orders', U.customer);
    assert.equal(after.body.data[0].msilCode, NEW_CODE, 'the customer sees the current code');
    // The relationship is intact: it is still the same booking, same SKU.
    assert.equal(after.body.data[0].orderId, ORDER_ID);
    assert.equal(after.body.data[0].skuCode, 'K-SYNC-1');
    assert.equal(String(p._id), String((await ProductKoken.findOne({ skuCode: 'K-SYNC-1' }))._id));
  });

  test('the Sales Desk shows the new code on the same booking', async () => {
    await makeSku();
    await makeBooking();
    await editCode(NEW_CODE);

    const desk = await GET('/api/v1/sales/bookings', U.sales);
    assert.equal(desk.status, 200, JSON.stringify(desk.body));
    const booking = desk.body.data.find((b) => b.orderId === ORDER_ID);
    assert.ok(booking, 'the booking is on the desk');
    assert.equal(booking.lines[0].msilCode, NEW_CODE);
  });

  test('the indent, which is a different collection, moves too', async () => {
    const p = await makeSku();
    await makeIndent(p._id);

    const pending = await GET('/api/v1/reservations/pending', U.customer);
    assert.equal(pending.body.data[0].msilCode, OLD_CODE);

    await editCode(NEW_CODE);

    const after = await GET('/api/v1/reservations/pending', U.customer);
    assert.equal(after.body.data[0].msilCode, NEW_CODE);
    // The indent still points at the same product.
    assert.equal(String(after.body.data[0].productId._id ?? after.body.data[0].productId.id), String(p._id));
  });

  test('a newly generated PDF/Excel document quotes the new code; both of its sections do', async () => {
    const p = await makeSku();
    await makeBooking();
    await makeIndent(p._id, { skuCode: 'K-SYNC-1' });
    await editCode(NEW_CODE);

    const doc = await buildBookingScheduleDoc(ORDER_ID);
    assert.equal(doc.lines[0].msilCode, NEW_CODE, 'the booked section');
    assert.equal(doc.indentLines[0].msilCode, NEW_CODE, 'the indent section');
  });

  test('the history report — the weekly spreadsheet — quotes the new code on both sheets', async () => {
    const p = await makeSku();
    await makeBooking();
    await makeIndent(p._id);
    await editCode(NEW_CODE);

    const window = { from: new Date('2020-01-01'), to: new Date('2099-01-01') };
    const [bookings, indents] = await Promise.all([
      gatherBookingRows(window),
      gatherIndentRows(window),
    ]);
    assert.equal(bookings[0].msilCode, NEW_CODE);
    assert.equal(indents[0].msilCode, NEW_CODE);
  });
});

describe('records created after the edit', () => {
  test('carry the new code, and agree with the old ones on screen', async () => {
    await makeSku();
    await makeBooking();                       // stamped OLD
    await editCode(NEW_CODE);
    await makeBooking({                        // created after the edit
      lineSeq: 1, skuCode: 'K-SYNC-1', msilCode: NEW_CODE, confirmedQty: 10,
    });

    const res = await GET('/api/v1/orders', U.customer);
    const codes = res.body.data.map((r) => r.msilCode);
    assert.deepEqual(codes, [NEW_CODE, NEW_CODE], 'old and new rows read alike');
  });
});

describe('clearing a code', () => {
  test('clears it everywhere, rather than falling back to the stamp', async () => {
    // The `??` trap. A cleared code and an unresolvable product are different
    // facts; collapsing them would leave a deleted code showing for ever.
    await makeSku();
    await makeBooking();

    assert.equal((await editCode('')).status, 200);
    assert.equal((await ProductKoken.findOne({ skuCode: 'K-SYNC-1' }).lean()).msilCode, null);

    const res = await GET('/api/v1/orders', U.customer);
    assert.equal(res.body.data[0].msilCode, null);
  });

  test('a SKU the master no longer knows keeps its stamp — there is nothing better', async () => {
    await makeBooking({ skuCode: 'K-GONE', msilCode: OLD_CODE });
    const res = await GET('/api/v1/orders', U.customer);
    assert.equal(res.body.data[0].msilCode, OLD_CODE);
  });
});

describe('history is not rewritten', () => {
  test('the stored copies on the records themselves are untouched', async () => {
    const p = await makeSku();
    await makeBooking();
    await makeIndent(p._id);
    await editCode(NEW_CODE);

    // Read the raw documents, not a response. Resolution happens on the way
    // OUT; a migration would have rewritten these, and the requirement rules
    // one out explicitly.
    assert.equal((await Order.findOne({ orderId: ORDER_ID }).lean()).msilCode, OLD_CODE);
    assert.equal((await Reservation.findOne({ indentNumber: INDENT_ID }).lean()).msilCode, OLD_CODE);
  });

  test('the edit is recorded in the audit trail, before and after', async () => {
    await makeSku();
    await editCode(NEW_CODE);

    const entry = await AuditLog.findOne({ action: 'Inventory Planning Updated' }).lean();
    assert.ok(entry, 'the edit was audited');
    assert.equal(entry.meta.before.msilCode, OLD_CODE);
    assert.equal(entry.meta.after.msilCode, NEW_CODE);
  });
});

describe('the edit touches nothing else', () => {
  test('stock, SKU mapping and booking relationships are all exactly as they were', async () => {
    const p = await makeSku();
    await makeBooking();
    const indent = await makeIndent(p._id);

    const stockBefore = await ProductKoken.findById(p._id).lean();
    await editCode(NEW_CODE);
    const stockAfter = await ProductKoken.findById(p._id).lean();

    assert.equal(stockAfter.availableForSale, stockBefore.availableForSale);
    assert.equal(stockAfter.totalAvailableQuantity, stockBefore.totalAvailableQuantity);
    assert.equal(stockAfter.bookedQuantity, stockBefore.bookedQuantity);
    assert.equal(stockAfter.skuCode, 'K-SYNC-1', 'the SKU code itself is not an MSIL field');

    const row = await Order.findOne({ orderId: ORDER_ID }).lean();
    assert.equal(row.confirmedQty, 40);
    assert.equal(row.stockState, 'reserved');
    assert.equal(String(row.user), String(U.customer._id));

    const res = await Reservation.findById(indent._id).lean();
    assert.equal(res.quantity, 25);
    assert.equal(res.status, 'Pending');
    assert.equal(String(res.productId), String(p._id));
  });
});

describe('the resolver itself', () => {
  test('refuses to answer when two brands claim the same SKU code', async () => {
    // Koken and BIX are different products with different Maruti numbers. A
    // record carrying no brand (an audit-trail line the desk removed) must get
    // NO answer rather than whichever one the query returned first.
    await ProductKoken.create({
      skuCode: 'SHARED', msilCode: 'MA-KOKEN',
      availableForSale: 0, totalAvailableQuantity: 0, bookedQuantity: 0,
    });
    await ProductBIX.create({
      skuCode: 'SHARED', msilCode: 'MA-BIX',
      availableForSale: 0, totalAvailableQuantity: 0, bookedQuantity: 0,
    });

    const map = await currentMsilCodes([{ skuCode: 'SHARED' }]);
    assert.equal(map.has('SHARED'), false, 'the ambiguous bare key is withheld');
    // Named with its brand, each still resolves correctly.
    assert.equal(resolveMsil(map, { skuCode: 'SHARED', brand: 'Koken' }), 'MA-KOKEN');
    assert.equal(resolveMsil(map, { skuCode: 'SHARED', brand: 'BIX' }), 'MA-BIX');
    // With no brand, the caller's stamped value survives.
    assert.equal(resolveMsil(map, { skuCode: 'SHARED', msilCode: 'STAMPED' }), 'STAMPED');
  });

  test('resolves by productId, which survives a SKU being re-coded', async () => {
    const p = await ProductKoken.create({
      skuCode: 'K-ID', msilCode: 'MA-BY-ID',
      availableForSale: 0, totalAvailableQuantity: 0, bookedQuantity: 0,
    });
    const map = await currentMsilCodes([{ productId: p._id, skuCode: 'STALE-SKU' }]);
    assert.equal(resolveMsil(map, { productId: p._id, skuCode: 'STALE-SKU' }), 'MA-BY-ID');
  });

  test('costs ONE query for a whole page, however many rows it has', async () => {
    /*
     * The property that makes this safe to call inside a list response. A
     * per-row lookup would be an N+1 that nothing at the call site could see,
     * and this backend talks to a cluster in another country — fifty round
     * trips where one would do is seconds, not milliseconds.
     *
     * Counted by wrapping `Product.find` itself, so the assertion fails if
     * somebody later moves the lookup inside the map().
     */
    await makeSku();
    const rows = Array.from({ length: 50 }, (_, i) => ({
      skuCode: 'K-SYNC-1', brand: 'Koken', lineSeq: i,
    }));

    const realFind = ProductKoken.base.Model.find;
    let finds = 0;
    const { Product } = await import('../models/Product.js');
    const spy = mock.method(Product, 'find', function counted(...args) {
      finds += 1;
      return realFind.apply(this, args);
    });

    try {
      const map = await currentMsilCodes(rows);
      assert.equal(map.get('K-SYNC-1::Koken'), OLD_CODE);
      assert.equal(finds, 1, `expected one product query for 50 rows, made ${finds}`);
    } finally {
      spy.mock.restore();
    }

    // And none at all when there is nothing to resolve.
    assert.equal((await currentMsilCodes([])).size, 0);
  });
});
