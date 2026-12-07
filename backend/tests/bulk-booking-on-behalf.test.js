/**
 * BULK BOOKING ON A CUSTOMER'S BEHALF.
 *
 * Create Booking already let a Sales Person or Admin name a customer and place
 * the booking on THEIR account. Bulk Upload did not: it posted to the same
 * endpoint without a `customerId`, so a sheet the desk uploaded for a customer
 * landed on the SALESPERSON's own account — their Booking History, their
 * indents, their email — and had to be cancelled and redone by hand.
 *
 * `createDirectBooking` already resolved a customer (it shares
 * `runConfirmationRequest` with Create Booking), so the fix is the client
 * sending the field and the VALIDATION step learning about it. The second half
 * matters as much as the first: brand access, MSIL applicability and MOQ are
 * all properties of the account the booking will belong to, and validating a
 * sheet under the uploader's rules previewed rows the commit then refused.
 *
 * These pin both halves, and the refusals that stop it being an escalation.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';

import { startTestReplSet, stopTestMongo, clearCollections } from './helpers/mongo.js';

mock.module(new URL('../server.js', import.meta.url).href, {
  namedExports: { io: { emit: () => {}, to: () => ({ emit: () => {} }) } },
});
const sent = [];
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: {
    sendEmail: async (to, subject, body, options = {}) => {
      sent.push({ to, subject, body, cc: (options.cc || []).map((a) => String(a).toLowerCase()) });
      return true;
    },
  },
});

const { default: Order } = await import('../models/Order.js');
const { default: Reservation } = await import('../models/Reservation.js');
const { default: User } = await import('../models/User.js');
const { default: Location } = await import('../models/Location.js');
const { default: AuditLog } = await import('../models/AuditLog.js');
const { ProductKoken, ProductBIX } = await import('../models/Product.js');
const { createDirectBooking, validateBulk } = await import('../modules/reservations/reservation.controller.js');
const { errorHandler } = await import('../middlewares/errorHandler.js');

before(async () => { await startTestReplSet(); });
after(async () => { await stopTestMongo(); });
beforeEach(async () => {
  await clearCollections();
  sent.length = 0;
  await Location.create({ code: 'MAIN', name: 'Main', isDefault: true, active: true });
});

const call = async (handler, req) => {
  const res = { statusCode: 200, payload: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.payload = b; return res; };
  const full = {
    body: {}, params: {}, query: {}, headers: {}, method: 'POST',
    originalUrl: '/api/v1/reservations/direct-booking', ...req,
  };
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
const account = async (over = {}) => (await User.create({
  email: `bulk${++seq}@example.com`,
  password: 'x',
  role: 'Customer',
  brandAccess: { koken: true, bix: true, imada: true },
  moq: 'SKIP',
  ...over,
})).toObject();

const customerAbc = () => account({
  email: 'abc-bulk@example.com', user: 'Asha', customerName: 'Customer ABC', company: 'ABC Industries',
});
const sales = () => account({
  email: 'salesbulk@shraddhaimpex.net', user: 'Sales Person B', company: 'Shraddha Impex', role: 'Sales',
});
const adminUser = () => account({
  email: 'adminbulk@shraddhaimpex.net', user: 'Admin Two', role: 'Super Admin',
});
const warehouse = () => account({
  email: 'whbulk@shraddhaimpex.net', user: 'Warehouse One', role: 'Warehouse User',
});

const product = (sku, stock = 100, Model = ProductKoken, over = {}) => Model.create({
  skuCode: sku, availableForSale: stock, totalAvailableQuantity: stock, bookedQuantity: 0, ...over,
});

const upload = (user, items, customerId) =>
  call(createDirectBooking, { user, body: { items, ...(customerId ? { customerId } : {}) } });

/* ── Who the sheet books for ──────────────────────────────────────────────── */

describe('the booking belongs to the selected customer', () => {
  test('Sales uploading for a customer: theirs to own, the salesperson to answer for', async () => {
    const abc = await customerAbc();
    const s = await sales();
    const p = await product('SKU-B1');

    const res = await upload(s, [{ productId: String(p._id), quantity: 12 }], String(abc._id));
    assert.equal(res.statusCode, 201, JSON.stringify(res.payload));
    assert.equal(res.payload.data.customer.id, String(abc._id));
    assert.equal(res.payload.data.customer.name, 'Customer ABC');
    assert.equal(res.payload.data.createdBy.name, 'Sales Person B');

    const rows = await Order.find({ orderId: res.payload.data.orderId }).lean();
    assert.equal(rows.length, 1);
    assert.equal(String(rows[0].user), String(abc._id), 'the booking is the CUSTOMER\'s');
    assert.equal(rows[0].company, 'ABC Industries');
    assert.equal(rows[0].emailId, 'abc-bulk@example.com');
    // Accountability: the real logged-in user, stamped on the row.
    assert.equal(String(rows[0].createdBy), String(s._id));
    assert.equal(rows[0].createdByName, 'Sales Person B');
    assert.equal(rows[0].createdByRole, 'Sales');
  });

  test('an Admin may do the same', async () => {
    const abc = await customerAbc();
    const a = await adminUser();
    const p = await product('SKU-B1');

    const res = await upload(a, [{ productId: String(p._id), quantity: 5 }], String(abc._id));
    assert.equal(res.statusCode, 201, JSON.stringify(res.payload));
    const [row] = await Order.find({ orderId: res.payload.data.orderId }).lean();
    assert.equal(String(row.user), String(abc._id));
    assert.equal(row.createdByName, 'Admin Two');
  });

  test('the customer is mailed and the uploader is copied — never the other way round', async () => {
    const abc = await customerAbc();
    const s = await sales();
    const p = await product('SKU-B1');
    await upload(s, [{ productId: String(p._id), quantity: 5 }], String(abc._id));

    const toCustomer = sent.filter((m) => m.to === 'abc-bulk@example.com');
    assert.equal(toCustomer.length, 1, 'exactly one mail to the customer');
    assert.equal(sent.filter((m) => m.to === 'salesbulk@shraddhaimpex.net').length, 0,
      'the salesperson is never the To: address for a customer\'s booking');
    assert.ok(toCustomer[0].cc.includes('salesbulk@shraddhaimpex.net'),
      'but they are copied, as the person who placed it');
  });

  test('the Activity Log records the real logged-in user, and names the customer', async () => {
    const abc = await customerAbc();
    const s = await sales();
    const p = await product('SKU-B1');
    await upload(s, [{ productId: String(p._id), quantity: 5 }], String(abc._id));

    const entries = await AuditLog.find({ action: 'Reservation Confirmed' }).lean();
    assert.equal(entries.length, 1, 'the booking was audited');

    // ACCOUNTABILITY: the actor is whoever pressed the button, never the
    // account the booking landed on. An audit trail that recorded the customer
    // would say a customer placed a booking they have never seen.
    assert.equal(String(entries[0].user), String(s._id));
    assert.notEqual(String(entries[0].user), String(abc._id));
    // And the remark says who it was placed for, so the trail is readable
    // without joining it back to the order rows.
    assert.match(entries[0].remarks, /placed by Sales Person B for Customer ABC/);
  });

  test("a customer's own upload names nobody — null still means 'the customer'", async () => {
    const abc = await customerAbc();
    const p = await product('SKU-B1');
    await upload(abc, [{ productId: String(p._id), quantity: 5 }]);

    const [entry] = await AuditLog.find({ action: 'Reservation Confirmed' }).lean();
    assert.equal(String(entry.user), String(abc._id));
    assert.ok(!/placed by/.test(entry.remarks));
  });

  test('a sheet short of stock splits into a booking AND an indent, both the customer\'s', async () => {
    const abc = await customerAbc();
    const s = await sales();
    const p = await product('SKU-B1', 4);

    const res = await upload(s, [{ productId: String(p._id), quantity: 10 }], String(abc._id));
    assert.equal(res.statusCode, 201, JSON.stringify(res.payload));
    assert.equal(res.payload.data.outcome, 'booking+indent');
    assert.equal(res.payload.data.totals.totalConfirmed, 4);
    assert.equal(res.payload.data.totals.totalPending, 6);

    const indents = await Reservation.find({ indentNumber: res.payload.data.indentId }).lean();
    assert.equal(indents.length, 1);
    assert.equal(String(indents[0].customerId), String(abc._id), 'the indent is the customer\'s too');
    assert.equal(indents[0].quantity, 6);
  });
});

/* ── Nothing changes for an upload with no customer named ─────────────────── */

describe('an upload with no customer named', () => {
  test("a customer's own sheet books onto their own account, unstamped", async () => {
    const abc = await customerAbc();
    const p = await product('SKU-B1');

    const res = await upload(abc, [{ productId: String(p._id), quantity: 3 }]);
    assert.equal(res.statusCode, 201, JSON.stringify(res.payload));
    assert.equal(res.payload.data.createdBy, null, 'null still means "the customer"');
    const [row] = await Order.find({ orderId: res.payload.data.orderId }).lean();
    assert.equal(String(row.user), String(abc._id));
    assert.equal(row.createdBy, null);
    assert.equal(row.createdByName, null);
  });

  test('the desk uploading with no customer books onto its own account, as it always did', async () => {
    const s = await sales();
    const p = await product('SKU-B1');

    const res = await upload(s, [{ productId: String(p._id), quantity: 3 }]);
    assert.equal(res.statusCode, 201, JSON.stringify(res.payload));
    const [row] = await Order.find({ orderId: res.payload.data.orderId }).lean();
    assert.equal(String(row.user), String(s._id));
    assert.equal(row.createdBy, null);
  });
});

/* ── The refusals ─────────────────────────────────────────────────────────── */

describe('who may book for somebody else', () => {
  test('a customer naming another customer is refused', async () => {
    const abc = await customerAbc();
    const other = await account({ email: 'other-bulk@example.com', customerName: 'Other Co' });
    const p = await product('SKU-B1');

    const res = await upload(abc, [{ productId: String(p._id), quantity: 1 }], String(other._id));
    assert.equal(res.statusCode, 403);
    assert.match(res.payload.message, /only create bookings for your own account/i);
    assert.equal(await Order.countDocuments({}), 0, 'nothing was written');
  });

  test('a role with no booking-desk permission is refused', async () => {
    const abc = await customerAbc();
    const wh = await warehouse();
    const p = await product('SKU-B1');

    const res = await upload(wh, [{ productId: String(p._id), quantity: 1 }], String(abc._id));
    assert.equal(res.statusCode, 403);
    assert.equal(await Order.countDocuments({}), 0);
  });

  test('a staff account cannot be booked FOR — a booking belongs to a customer', async () => {
    const s = await sales();
    const otherStaff = await account({ email: 'staff2@shraddhaimpex.net', role: 'Sales' });
    const p = await product('SKU-B1');

    const res = await upload(s, [{ productId: String(p._id), quantity: 1 }], String(otherStaff._id));
    assert.equal(res.statusCode, 400);
    assert.match(res.payload.message, /customer accounts/i);
  });

  test('an inactive customer is refused — nobody could sign in to see the booking', async () => {
    const s = await sales();
    const frozen = await account({ email: 'frozen@example.com', customerName: 'Frozen Co', status: 'Inactive' });
    const p = await product('SKU-B1');

    const res = await upload(s, [{ productId: String(p._id), quantity: 1 }], String(frozen._id));
    assert.equal(res.statusCode, 409);
    assert.equal(await Order.countDocuments({}), 0);
  });
});

/* ── Validation follows the customer, not the uploader ────────────────────── */

describe('validating the sheet', () => {
  const validate = (user, rows, customerId) =>
    call(validateBulk, {
      user, body: { rows, ...(customerId ? { customerId } : {}) },
      originalUrl: '/api/v1/reservations/validate-bulk',
    });

  test("MOQ is checked against the CUSTOMER's rule, not the salesperson's exemption", async () => {
    // Staff are MOQ-exempt (utils/moq.js skips company addresses). Validated
    // against the salesperson, this sheet previewed clean and was then refused
    // on the Continue button by the commit, which resolves the real customer.
    const moqCustomer = await account({
      email: 'moq-bulk@example.com', customerName: 'MOQ Co',
      customerCategory: 'Customer', moqMode: 'APPLICABLE', moqValue: 10, moq: undefined,
    });
    const s = await sales();
    await product('SKU-M1');

    const clean = await validate(s, [{ skuCode: 'SKU-M1', quantity: 7 }]);
    assert.equal(clean.payload.data[0].status, 'valid', 'the uploader is exempt, so it passes');

    const checked = await validate(s, [{ skuCode: 'SKU-M1', quantity: 7 }], String(moqCustomer._id));
    assert.equal(checked.payload.data[0].status, 'error');
    assert.match(checked.payload.data[0].errors.join(' '), /multiple of 10/i);

    // A quantity that DOES satisfy the customer's rule still passes.
    const ok = await validate(s, [{ skuCode: 'SKU-M1', quantity: 20 }], String(moqCustomer._id));
    assert.equal(ok.payload.data[0].status, 'valid', JSON.stringify(ok.payload.data[0].errors));
  });

  test("brands are scoped to the CUSTOMER's access, so a brand they cannot order is unknown", async () => {
    const kokenOnly = await account({
      email: 'koken-only@example.com', customerName: 'Koken Only Co',
      brandAccess: { koken: true, bix: false, imada: false },
    });
    const s = await sales();
    await product('SKU-BIX1', 50, ProductBIX);

    // The salesperson sees every brand, so their own validation resolves it.
    const forStaff = await validate(s, [{ skuCode: 'SKU-BIX1', quantity: 2 }]);
    assert.equal(forStaff.payload.data[0].status, 'valid');

    // For the customer it is not an orderable SKU at all.
    const forCustomer = await validate(s, [{ skuCode: 'SKU-BIX1', quantity: 2 }], String(kokenOnly._id));
    assert.equal(forCustomer.payload.data[0].status, 'error');
    assert.match(forCustomer.payload.data[0].errors.join(' '), /does not exist/i);
  });

  test('MSIL applicability follows the customer: the code is resolved for an MSIL account only', async () => {
    const msil = await account({
      email: 'msil-bulk@example.com', customerName: 'MSIL Co', customerCategory: 'MSIL',
    });
    const plain = await account({
      email: 'plain-bulk@example.com', customerName: 'Plain Co', customerCategory: 'Customer',
    });
    const s = await sales();
    await product('SKU-MS1', 50, ProductKoken, { msilCode: 'MA-BULK-1' });

    const forMsil = await validate(s, [{ skuCode: 'SKU-MS1', quantity: 2 }], String(msil._id));
    assert.equal(forMsil.payload.data[0].msilCode, 'MA-BULK-1');

    const forPlain = await validate(s, [{ skuCode: 'SKU-MS1', quantity: 2 }], String(plain._id));
    assert.equal(forPlain.payload.data[0].msilCode, '-', 'a non-MSIL customer is told nothing about it');
  });

  test('a customer validating for somebody else is refused, exactly as the booking is', async () => {
    const abc = await customerAbc();
    const other = await account({ email: 'other-val@example.com', customerName: 'Other Co' });
    await product('SKU-B1');

    const res = await validate(abc, [{ skuCode: 'SKU-B1', quantity: 1 }], String(other._id));
    assert.equal(res.statusCode, 403);
  });

  test('with no customerId the rules are the uploader\'s, exactly as before', async () => {
    const abc = await customerAbc();
    await product('SKU-B1', 2);

    const res = await validate(abc, [{ skuCode: 'SKU-B1', quantity: 5 }]);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.data[0].status, 'warning', 'short of stock is a warning, not an error');
    assert.match(res.payload.data[0].warnings.join(' '), /move to Indent/i);
  });
});

/* ── The workflow itself is unchanged ─────────────────────────────────────── */

describe('the existing bulk workflow is preserved', () => {
  test('stock is deducted once, and the whole sheet is one transaction', async () => {
    const abc = await customerAbc();
    const s = await sales();
    const p1 = await product('SKU-T1', 50);
    const p2 = await product('SKU-T2', 50);

    const res = await upload(s, [
      { productId: String(p1._id), quantity: 10 },
      { productId: String(p2._id), quantity: 15 },
    ], String(abc._id));
    assert.equal(res.statusCode, 201, JSON.stringify(res.payload));

    assert.equal((await ProductKoken.findById(p1._id).lean()).availableForSale, 40);
    assert.equal((await ProductKoken.findById(p2._id).lean()).availableForSale, 35);
    assert.equal(await Order.countDocuments({ orderId: res.payload.data.orderId }), 2);
  });

  test('a sheet that cannot commit writes nothing at all', async () => {
    const abc = await customerAbc();
    const s = await sales();
    const p1 = await product('SKU-T1', 50);

    const res = await upload(s, [
      { productId: String(p1._id), quantity: 10 },
      { productId: String(p1._id).replace(/.$/, '0'), quantity: 5 }, // a product id that resolves to nothing
    ], String(abc._id));

    assert.ok(res.statusCode >= 400, JSON.stringify(res.payload));
    assert.equal(await Order.countDocuments({}), 0, 'the good line was not written either');
    assert.equal((await ProductKoken.findById(p1._id).lean()).availableForSale, 50, 'no stock moved');
  });
});
