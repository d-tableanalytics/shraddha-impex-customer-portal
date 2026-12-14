/**
 * STANDALONE INDENT BOOKINGS ON THE SALES DESK.
 *
 * ---------------------------------------------------------------------------
 * THE DEFECT
 * ---------------------------------------------------------------------------
 *
 * `runConfirmBooking` pushes an `Order` row only when `confirmedQty > 0`. A
 * request that stock could not cover AT ALL therefore creates NO order rows:
 * every line exists solely as a `Reservation` under its `PI-…` indent id.
 *
 * `getBookings` builds the desk from `Order.find(...)` and groups by `orderId`.
 * With no rows there is nothing to group, so the booking was absent from the
 * Sales Desk entirely - not shown as empty, not shown as pending, simply not
 * there. The customer had placed a request the desk could not see.
 *
 * The three scenarios the desk must show, and what distinguishes them:
 *
 *   FULLY BOOKED    every line confirmed from stock. Order rows, no open indent.
 *   PARTIALLY       some confirmed, the rest on indent. Order rows AND an indent.
 *   STANDALONE      nothing confirmed. An indent, and no order rows at all.
 *
 * ---------------------------------------------------------------------------
 * WHAT IS PINNED HERE
 * ---------------------------------------------------------------------------
 *
 * All three appear, exactly once each; a standalone booking carries the same
 * columns the desk already renders; search, the status tabs and the counts
 * include it; and - the thing a reporting fix must never get wrong - surfacing
 * it moves no stock.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

mock.module(new URL('../server.js', import.meta.url).href, {
  namedExports: { io: { emit: () => {}, to: () => ({ emit: () => {} }) } },
});
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: { sendEmail: async () => true },
});

const { startTestMongo, stopTestMongo, clearCollections, syncIndexes } = await import('./helpers/mongo.js');
const { default: Order } = await import('../models/Order.js');
const { default: Reservation } = await import('../models/Reservation.js');
const { default: User } = await import('../models/User.js');
const { ProductKoken } = await import('../models/Product.js');
const { getBookings, getBookingDetail, raisePo, updateBookingItems, getBookingHistory } = await import('../modules/sales/sales.controller.js');

const SALES = { _id: new mongoose.Types.ObjectId(), role: 'Sales', status: 'Active' };

let customer;
let otherCustomer;

before(async () => {
  await startTestMongo();
  await syncIndexes(Order, Reservation, User, ProductKoken);
});
after(async () => { await stopTestMongo(); });

beforeEach(async () => {
  await clearCollections();
  customer = await User.create({
    email: 'acme@example.com', password: 'x'.repeat(12), user: 'Anita Rao',
    customerName: 'Acme Tools', company: 'Acme Tools Pvt Ltd', role: 'Customer', status: 'Active',
  });
  otherCustomer = await User.create({
    email: 'zenith@example.com', password: 'x'.repeat(12), user: 'Bala N',
    customerName: 'Zenith', company: 'Zenith Traders', role: 'Customer', status: 'Active',
  });
});

/** Run a controller and capture what it answered. */
const call = async (handler, req = {}) => {
  let payload;
  let statusCode = 200;
  const res = {
    status(code) { statusCode = code; return this; },
    json(body) { payload = body; return this; },
  };
  await handler({ query: {}, params: {}, body: {}, user: SALES, ...req }, res, (err) => { throw err; });
  return { statusCode, payload };
};

let seq = 0;
const nextSeq = () => String(1000 + (seq += 1)).padStart(6, '0');

/** A booking line that stock DID cover: an Order row. */
/**
 * WHEN THESE FIXTURE BOOKINGS WERE PLACED.
 *
 * Relative to now, not a fixed calendar date. These rows stand for bookings
 * the desk is still working — awaiting a PO, listed under Pending PO — and a
 * hard-coded date stops meaning that the moment it is more than a week old.
 * Since the seven-day deadline became enforceable (utils/bookingLock.js,
 * 2026-12-08) the old fixed date of 20 Nov read as EXPIRED, so the fixtures
 * drifted into describing the opposite of what every test here asserts about
 * them. Two days ago is unambiguously inside the window and stays that way.
 */
const BOOKED_AT = () => new Date(Date.now() - 2 * 86_400_000);
const EXPIRES_AT = () => new Date(Date.now() + 28 * 86_400_000);

const orderLine = async (orderId, skuCode, { confirmedQty, pendingQty = 0, who = customer, date = BOOKED_AT() }) =>
  Order.create({
    lineSeq: 0,
    orderId,
    brand: 'Koken',
    user: who._id,
    status: 'PO Received',
    company: who.company,
    date,
    skuCode,
    requestedQty: confirmedQty,
    bookedQty: confirmedQty + pendingQty,
    confirmedQty,
    pendingQty,
    poNumber: '-',
  });

/** A line stock did NOT cover: a Reservation under the booking's PI id. */
const indentLine = async (orderId, skuCode, quantity, { who = customer, status = 'Pending' } = {}) => {
  const product = await ProductKoken.create({
    skuCode, availableForSale: 0, totalAvailableQuantity: 0, bookedQuantity: 0, description: `${skuCode} widget`,
  });
  return Reservation.create({
    reservationId: `RES-${orderId}-${skuCode}`,
    customerId: who._id,
    productId: product._id,
    skuCode,
    brand: 'Koken',
    quantity,
    status,
    reservedBy: who._id,
    reservationDate: BOOKED_AT(),
    confirmedAt: BOOKED_AT(),
    expiryDate: EXPIRES_AT(),
    indentNumber: orderId.replace(/^BO-/, 'PI-'),
    poNumber: '-',
  });
};

/** The three scenarios, as the desk must distinguish them. */
const buildAllThree = async () => {
  const full = `BO-2026-${nextSeq()}`;
  await orderLine(full, 'SKU-FULL', { confirmedQty: 10 });

  const partial = `BO-2026-${nextSeq()}`;
  await orderLine(partial, 'SKU-PART', { confirmedQty: 4, pendingQty: 6 });
  await indentLine(partial, 'SKU-PART', 6);

  const standalone = `BO-2026-${nextSeq()}`;
  await indentLine(standalone, 'SKU-ALONE', 25);

  return { full, partial, standalone };
};

const idsIn = (payload) => payload.data.map((b) => b.orderId);

describe('all three booking scenarios reach the desk', () => {
  test('fully booked, partially booked and STANDALONE are all listed, once each', async () => {
    const { full, partial, standalone } = await buildAllThree();

    const { payload } = await call(getBookings);
    const ids = idsIn(payload);

    assert.ok(ids.includes(full), 'fully booked');
    assert.ok(ids.includes(partial), 'partially booked');
    assert.ok(ids.includes(standalone), 'STANDALONE — the reported defect');
    assert.equal(new Set(ids).size, ids.length, 'no booking listed twice');
    assert.equal(ids.length, 3);
  });

  test('a standalone booking is never duplicated by its own indent', async () => {
    // Two lines on ONE standalone booking must still be ONE row on the desk.
    const id = `BO-2026-${nextSeq()}`;
    await indentLine(id, 'SKU-A', 5);
    await indentLine(id, 'SKU-B', 7);

    const { payload } = await call(getBookings);
    assert.deepEqual(idsIn(payload).filter((x) => x === id), [id]);
    const row = payload.data.find((b) => b.orderId === id);
    assert.equal(row.lineCount, 2);
  });

  test('a PARTIAL booking is not also listed as standalone', async () => {
    // Its indent carries the same PI id as its order rows, and the booking
    // exists in `orders` — so it must be shaped from the rows, once.
    const id = `BO-2026-${nextSeq()}`;
    await orderLine(id, 'SKU-P', { confirmedQty: 2, pendingQty: 3 });
    await indentLine(id, 'SKU-P', 3);

    const { payload } = await call(getBookings);
    assert.deepEqual(idsIn(payload), [id]);
    assert.equal(payload.data[0].totalQuantity, 2, 'shaped from the order rows');
  });
});

describe('what a standalone booking shows', () => {
  test('carries every column the desk renders', async () => {
    const id = `BO-2026-${nextSeq()}`;
    await indentLine(id, 'SKU-ALONE', 25);

    const { payload } = await call(getBookings);
    const row = payload.data.find((b) => b.orderId === id);

    assert.equal(row.orderId, id);
    assert.equal(String(row.user), String(customer._id));
    assert.equal(row.customer, 'Acme Tools Pvt Ltd', 'Company Name');
    // The Customer Name column reads the live profile, which
    // `attachCustomerDetails` hangs off every row on the page — standalone
    // bookings included, which is why they are merged in before it runs.
    assert.equal(row.customerProfile.customerName, 'Acme Tools', 'Customer Name');
    assert.equal(row.customerProfile.contactName, 'Anita Rao');
    assert.equal(row.status, 'Pending Indent');
    assert.equal(row.locked, false, 'no PO has been raised');
    assert.ok(row.date, 'Booking Date');
    assert.equal(row.lineCount, 1);

    const [line] = row.lines;
    assert.equal(line.skuCode, 'SKU-ALONE');
    assert.equal(line.bookedQty, 25, 'Requested Quantity');
    assert.equal(line.confirmedQty, 0, 'nothing was booked from stock');
    assert.equal(line.pendingQty, 25, 'Pending Indent Quantity');
    assert.equal(line.status, 'Pending Indent');
  });

  test('its totals report the indent, not a phantom booking', async () => {
    const id = `BO-2026-${nextSeq()}`;
    await indentLine(id, 'SKU-A', 5);
    await indentLine(id, 'SKU-B', 7);

    const { payload } = await call(getBookings);
    const row = payload.data.find((b) => b.orderId === id);

    assert.equal(row.totalQuantity, 0, 'confirmed units');
    // `booked` is the desk's name for CONFIRMED units (see bookingTotals), so
    // it is 0 here and the whole request sits in `indent`.
    assert.equal(row.totals.booked, 0);
    assert.equal(row.totals.indent, 12);
    assert.equal(row.totals.total, 12, 'what the customer asked for');
    assert.equal(row.totals.pendingIndentQty, 12);
    assert.equal(row.totals.allocatedQty, 0, 'no stock is set aside');
    assert.equal(row.totals.dispatchedQty, 0);
  });

  test('the SI Team column names the staff member who booked on their behalf', async () => {
    const desk = await User.create({
      email: 'rep@shraddha.example', password: 'x'.repeat(12), user: 'Sales Rep',
      role: 'Sales', status: 'Active',
    });
    const id = `BO-2026-${nextSeq()}`;
    const product = await ProductKoken.create({ skuCode: 'SKU-OB', availableForSale: 0, totalAvailableQuantity: 0, bookedQuantity: 0 });
    await Reservation.create({
      reservationId: `RES-${id}-SKU-OB`,
      customerId: customer._id,
      productId: product._id,
      skuCode: 'SKU-OB',
      quantity: 3,
      status: 'Pending',
      reservedBy: desk._id,
      expiryDate: new Date('2026-12-20T10:00:00Z'),
      indentNumber: id.replace(/^BO-/, 'PI-'),
    });

    const { payload } = await call(getBookings);
    const row = payload.data.find((b) => b.orderId === id);
    assert.equal(row.createdBy?.name, 'Sales Rep');
  });

  test("a customer's own standalone booking has no SI Team", async () => {
    const id = `BO-2026-${nextSeq()}`;
    await indentLine(id, 'SKU-OWN', 2);
    const { payload } = await call(getBookings);
    assert.equal(payload.data.find((b) => b.orderId === id).createdBy, null);
  });
});

describe('search, tabs and counts include standalone bookings', () => {
  test('the counts cover all three', async () => {
    await buildAllThree();
    const { payload } = await call(getBookings);
    assert.equal(payload.meta.total, 3);
    assert.equal(payload.meta.pendingPo, 3, 'none has a PO yet');
    assert.equal(payload.meta.generated, 0);
  });

  test('the Pending PO tab lists it; the PO Generated tab does not', async () => {
    const { standalone } = await buildAllThree();
    assert.ok(idsIn((await call(getBookings, { query: { status: 'pending' } })).payload).includes(standalone));
    assert.ok(!idsIn((await call(getBookings, { query: { status: 'generated' } })).payload).includes(standalone));
  });

  test('searchable by booking id, by SKU, and by customer name', async () => {
    const { standalone } = await buildAllThree();
    for (const term of [standalone, 'SKU-ALONE', 'Acme Tools', 'Acme Tools Pvt Ltd', 'Anita']) {
      const ids = idsIn((await call(getBookings, { query: { search: term } })).payload);
      assert.ok(ids.includes(standalone), `search "${term}"`);
    }
  });

  test('a search that matches nothing on it leaves it out', async () => {
    const { standalone } = await buildAllThree();
    const ids = idsIn((await call(getBookings, { query: { search: 'Zenith' } })).payload);
    assert.ok(!ids.includes(standalone));
  });

  test('newest first, alongside the order-backed bookings', async () => {
    const { payload } = await call(getBookings);
    await buildAllThree();
    const dates = (await call(getBookings)).payload.data.map((b) => new Date(b.date).getTime());
    assert.deepEqual([...dates].sort((a, b) => b - a), dates, 'sorted newest first');
    assert.equal(payload.data.length, 0);
  });
});

describe('the detail drawer opens a standalone booking', () => {
  test('it is fetchable by id rather than 404', async () => {
    const id = `BO-2026-${nextSeq()}`;
    await indentLine(id, 'SKU-ALONE', 25);

    const { statusCode, payload } = await call(getBookingDetail, { params: { orderId: id } });
    assert.equal(statusCode, 200);
    assert.equal(payload.data.orderId, id);
    assert.equal(payload.data.status, 'Pending Indent');
    assert.equal(payload.data.indent.totalQuantity, 25, 'the open indent, line by line');
    assert.equal(payload.data.indent.lines.length, 1);
  });

  test('a booking id that exists nowhere is still a 404', async () => {
    const { statusCode } = await call(getBookingDetail, { params: { orderId: 'BO-2026-999999' } });
    assert.equal(statusCode, 404);
  });
});

describe('surfacing a standalone booking moves no stock', () => {
  test('reading the desk leaves the reservation and the product untouched', async () => {
    const id = `BO-2026-${nextSeq()}`;
    await indentLine(id, 'SKU-ALONE', 25);
    await ProductKoken.updateOne(
      { skuCode: 'SKU-ALONE' },
      { $set: { availableForSale: 40, totalAvailableQuantity: 40, bookedQuantity: 0 } },
    );

    const before = await ProductKoken.findOne({ skuCode: 'SKU-ALONE' }).lean();
    const resBefore = await Reservation.findOne({ skuCode: 'SKU-ALONE' }).lean();

    await call(getBookings);
    await call(getBookingDetail, { params: { orderId: id } });

    const after = await ProductKoken.findOne({ skuCode: 'SKU-ALONE' }).lean();
    const resAfter = await Reservation.findOne({ skuCode: 'SKU-ALONE' }).lean();

    assert.equal(after.availableForSale, before.availableForSale);
    assert.equal(after.bookedQuantity, before.bookedQuantity);
    assert.equal(after.totalAvailableQuantity, before.totalAvailableQuantity);
    assert.equal(resAfter.quantity, resBefore.quantity);
    assert.equal(resAfter.status, resBefore.status);
    assert.equal(await Order.countDocuments({ orderId: id }), 0, 'no order row is invented');
  });
});

describe('View History opens on a standalone booking', () => {
  test('the timeline is served rather than 404, and names the booking', async () => {
    const id = `BO-2026-${nextSeq()}`;
    await indentLine(id, 'SKU-ALONE', 25);

    const { statusCode, payload } = await call(getBookingHistory, { params: { orderId: id } });
    assert.equal(statusCode, 200, 'the desk lists it, so the desk can open it');
    assert.equal(payload.data.booking.orderId, id);
    assert.equal(payload.data.booking.indentNumber, id.replace(/^BO-/, 'PI-'));
    assert.equal(payload.data.booking.poNumber, null, 'no PO was ever raised');
    assert.equal(payload.data.booking.locked, false);
    assert.equal(payload.data.booking.customerName, 'Acme Tools');
    assert.equal(payload.data.booking.totals.confirmedNow, 0, 'nothing is booked');
    assert.equal(payload.data.booking.totals.waitingOnIndent, 25);
  });

  test('it names the staff member who placed it', async () => {
    const desk = await User.create({
      email: 'rep2@shraddha.example', password: 'x'.repeat(12), user: 'Sales Rep Two',
      role: 'Sales', status: 'Active',
    });
    const id = `BO-2026-${nextSeq()}`;
    const product = await ProductKoken.create({ skuCode: 'SKU-H', availableForSale: 0, totalAvailableQuantity: 0, bookedQuantity: 0 });
    await Reservation.create({
      reservationId: `RES-${id}-SKU-H`,
      customerId: customer._id,
      productId: product._id,
      skuCode: 'SKU-H',
      quantity: 3,
      status: 'Pending',
      reservedBy: desk._id,
      expiryDate: new Date('2026-12-20T10:00:00Z'),
      indentNumber: id.replace(/^BO-/, 'PI-'),
    });

    const { payload } = await call(getBookingHistory, { params: { orderId: id } });
    assert.equal(payload.data.booking.siTeam?.name, 'Sales Rep Two');
  });

  test('a booking id with neither orders nor an indent is still a 404', async () => {
    const { statusCode } = await call(getBookingHistory, { params: { orderId: 'BO-2026-999998' } });
    assert.equal(statusCode, 404);
  });
});

describe('the writes refuse a standalone booking, and say why', () => {
  test('Raise PO is refused with the reason, not "Booking not found"', async () => {
    const id = `BO-2026-${nextSeq()}`;
    await indentLine(id, 'SKU-ALONE', 25);

    const { statusCode, payload } = await call(raisePo, { params: { orderId: id }, body: { poNumber: 'PO-1' } });
    assert.equal(statusCode, 409, 'nothing is missing and nothing is locked');
    assert.match(payload.message, /on indent/);
    assert.match(payload.message, /no booked items to raise a PO against/);
    assert.equal(await Order.countDocuments({ orderId: id }), 0, 'no order row is created');
  });

  test('amending items is refused the same way', async () => {
    const id = `BO-2026-${nextSeq()}`;
    await indentLine(id, 'SKU-ALONE', 25);

    const { statusCode, payload } = await call(updateBookingItems, {
      params: { orderId: id },
      body: { lines: [{ skuCode: 'SKU-ALONE', quantity: 5 }] },
    });
    assert.equal(statusCode, 409);
    assert.match(payload.message, /no booked items to amend/);
    assert.equal(await Order.countDocuments({ orderId: id }), 0);
  });

  test('a booking that DOES have rows is unaffected by the new guard', async () => {
    const id = `BO-2026-${nextSeq()}`;
    // DATED TODAY, not by the fixture's fixed 20 Nov. A booking may no longer
    // be given a PO once it is past the 7-day deadline (utils/bookingLock.js,
    // added 2026-12-08), and a hard-coded date gets older every day this suite
    // runs — so it would start refusing the PO for a reason that has nothing to
    // do with the standalone-booking guard under test here.
    await orderLine(id, 'SKU-REAL', { confirmedQty: 3, date: new Date() });
    const { statusCode } = await call(raisePo, { params: { orderId: id }, body: { poNumber: 'PO-OK' } });
    assert.notEqual(statusCode, 409, 'the ordinary path still runs');
  });
});

describe('an indent that is NOT a standalone booking stays off the desk', () => {
  /**
   * A CONFIRMED indent is not a booking; a CANCELLED one is a closed booking.
   *
   * This used to assert that all three of Confirmed, Cancelled and Expired
   * stayed off the desk, on the reasoning that none of them is work the desk
   * can do. That is still true of 'Confirmed' — the units became stock on a
   * booking, which has its own order rows and is listed through them, so
   * showing the spent indent as a second booking would double it.
   *
   * It is NOT the rule for the closed two any more (2026-12-14). A standalone
   * booking is made of nothing but its indent, so closing the indent took the
   * whole booking off the desk — the customer's request and its cancellation
   * both vanished, and there was nowhere left to answer "what happened to it".
   * A cancelled booking has to stay visible and say it is cancelled, which is
   * what it now does; `status` carries the word and the desk badges it.
   */
  test('a CONFIRMED indent is not resurrected as a booking', async () => {
    await indentLine(`BO-2026-${nextSeq()}`, 'SKU-CLOSED-0', 5, { status: 'Confirmed' });
    const { payload } = await call(getBookings);
    assert.deepEqual(payload.data, []);
  });

  test('a cancelled or expired standalone booking stays, and says so', async () => {
    const cancelledId = `BO-2026-${nextSeq()}`;
    const expiredId = `BO-2026-${nextSeq()}`;
    await indentLine(cancelledId, 'SKU-CLOSED-1', 5, { status: 'Cancelled' });
    await indentLine(expiredId, 'SKU-CLOSED-2', 5, { status: 'Expired' });

    const { payload } = await call(getBookings);
    const byId = new Map(payload.data.map((b) => [b.orderId, b]));
    assert.equal(byId.get(cancelledId)?.status, 'Cancelled');
    assert.equal(byId.get(expiredId)?.status, 'Expired');
    // Still standalone, and still not something a PO can be raised against.
    assert.equal(byId.get(cancelledId).standaloneIndent, true);
    assert.equal(byId.get(cancelledId).canRaisePo, false);
  });

  test('a closed one opens in the drawer — a listed row must not 404', async () => {
    const id = `BO-2026-${nextSeq()}`;
    await indentLine(id, 'SKU-CLOSED-3', 5, { status: 'Cancelled' });
    const { statusCode, payload } = await call(getBookingDetail, { params: { orderId: id } });
    assert.equal(statusCode, 200);
    assert.equal(payload.data.status, 'Cancelled');
  });

  test('a booking with ONE line cancelled is still a live booking, with its open lines only', async () => {
    const id = `BO-2026-${nextSeq()}`;
    await indentLine(id, 'SKU-MIX-OPEN', 4, { status: 'Pending' });
    await indentLine(id, 'SKU-MIX-GONE', 6, { status: 'Cancelled' });

    const { payload } = await call(getBookings);
    const booking = payload.data.find((b) => b.orderId === id);
    // Pending Indent, not Cancelled: part of this request is still owed.
    assert.equal(booking.status, 'Pending Indent');
    // And it reports the open line alone, exactly as it did before closed
    // lines were read at all.
    assert.deepEqual(booking.lines.map((l) => l.skuCode), ['SKU-MIX-OPEN']);
  });

  test('an indent with no indent number at all is not a booking', async () => {
    // A selection-list row that was never confirmed has no PI id, so there is
    // no booking id to derive and nothing to show on the desk.
    const product = await ProductKoken.create({ skuCode: 'SKU-NOPI', availableForSale: 0, totalAvailableQuantity: 0, bookedQuantity: 0 });
    await Reservation.create({
      reservationId: 'RES-NOPI',
      customerId: customer._id,
      productId: product._id,
      skuCode: 'SKU-NOPI',
      quantity: 4,
      status: 'Pending',
      reservedBy: customer._id,
      expiryDate: new Date('2026-12-20T10:00:00Z'),
    });
    const { payload } = await call(getBookings);
    assert.deepEqual(payload.data, []);
  });
});
