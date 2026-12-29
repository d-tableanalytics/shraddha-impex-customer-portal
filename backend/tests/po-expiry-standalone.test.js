/**
 * THE SEVEN-DAY PO DEADLINE, FOR EVERY KIND OF BOOKING.
 *
 * ---------------------------------------------------------------------------
 * THE DEFECT
 * ---------------------------------------------------------------------------
 *
 * Bookings sat on the Sales Desk reading "PO Pending" with the deadline column
 * stuck on "Overdue" — for weeks, on a rule that is supposed to close a
 * booking within the hour after it lapses.
 *
 * They were the bookings stock covered NOTHING of. `runConfirmBooking` writes
 * an `Order` row only for a line stock could cover, so such a request has no
 * order rows at all: it exists purely as `Reservation` lines under its `PI-…`
 * indent. `runPoSettlement` reads `orders`. It had therefore never seen one of
 * these bookings, and nothing else expires a confirmed booking — so they could
 * not expire, ever.
 *
 * The display made it worse rather than revealing it. `shapeStandaloneBookings`
 * knew the job could not reach them and zeroed the `expiry` object to say the
 * deadline did not apply — but left `poDueAt` as `shapeBooking` had computed
 * it. The PO Deadline column reads `poDueAt`. So the desk counted these
 * bookings down to a deadline that was never enforced and then sat on
 * "Overdue" indefinitely, beside a PO Status of "PO Pending".
 *
 * ---------------------------------------------------------------------------
 * WHAT IS PINNED HERE
 * ---------------------------------------------------------------------------
 *
 * The deadline behaves the same for all three kinds of booking, and expiry
 * means the right thing for each:
 *
 *   ORDER-BACKED  stock is released, exactly once however often the job runs.
 *   MIXED         stock released AND the open indent closed.
 *   INDENT-ONLY   the indent closed; NO stock moves, because none was ever
 *                 held — that is what makes the booking indent-only.
 *
 * And that the API says so: `poStatus` reads 'PO Expired', not 'PO Pending';
 * the booking leaves the Pending PO queue; and no write is accepted against it
 * afterwards.
 *
 * Everything runs against an in-memory mongod with synthetic rows
 * (tests/helpers/mongo.js). Nothing here touches a configured database.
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
const { default: AuditLog } = await import('../models/AuditLog.js');
const { ProductKoken } = await import('../models/Product.js');
const { runPoSettlement } = await import('../modules/orders/poExpiryJob.js');
const { getBookings, raisePo, updateBookingItems } = await import('../modules/sales/sales.controller.js');

const SALES = {
  _id: new mongoose.Types.ObjectId(),
  role: 'Super Admin',
  status: 'Active',
  permissions: ['*'],
};

const DAY = 86_400_000;
/** Comfortably past the seven-day deadline. */
const LONG_AGO = () => new Date(Date.now() - 10 * DAY);
/** Comfortably inside it. */
const RECENTLY = () => new Date(Date.now() - 2 * DAY);
const EXPIRES_AT = () => new Date(Date.now() + 28 * DAY);

let customer;
let seq = 0;
const nextId = () => `BO-2026-${String(1000 + (seq += 1)).padStart(6, '0')}`;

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
});

/** A SKU with `booked` units held against it and `free` on the shelf. */
const product = async (skuCode, { free = 0, booked = 0 } = {}) => ProductKoken.create({
  skuCode,
  description: `${skuCode} widget`,
  availableForSale: free,
  totalAvailableQuantity: free + booked,
  bookedQuantity: booked,
});

/** A line stock DID cover. */
const orderLine = async (orderId, skuCode, { confirmedQty, date, poNumber = '-' }) => Order.create({
  lineSeq: 0,
  orderId,
  brand: 'Koken',
  user: customer._id,
  status: 'PO Received',
  company: customer.company,
  date,
  skuCode,
  requestedQty: confirmedQty,
  bookedQty: confirmedQty,
  confirmedQty,
  pendingQty: 0,
  poNumber,
});

/** A line stock did NOT cover: a Reservation under the booking's PI id. */
const indentLine = async (orderId, skuCode, quantity, { date, status = 'Pending' } = {}) => {
  const p = await ProductKoken.findOne({ skuCode }) || await product(skuCode);
  return Reservation.create({
    reservationId: `RES-${orderId}-${skuCode}`,
    customerId: customer._id,
    productId: p._id,
    skuCode,
    brand: 'Koken',
    quantity,
    status,
    reservedBy: customer._id,
    reservationDate: date,
    confirmedAt: date,
    expiryDate: EXPIRES_AT(),
    indentNumber: orderId.replace(/^BO-/, 'PI-'),
    poNumber: '-',
  });
};

/** Run a controller and capture what it answered. */
const call = async (handler, req = {}) => {
  let payload;
  let statusCode = 200;
  const res = {
    status(code) { statusCode = code; return this; },
    json(body) { payload = body; return this; },
  };
  await handler(
    { query: {}, params: {}, body: {}, user: SALES, ...req },
    res,
    (err) => { payload = { error: err.message, status: err.status }; statusCode = err.status || 500; },
  );
  return { statusCode, payload };
};

const deskRow = async (orderId) => {
  const { payload } = await call(getBookings, { query: { status: 'all' } });
  return payload.data.find((b) => b.orderId === orderId) || null;
};

const stockOf = async (skuCode) => {
  const p = await ProductKoken.findOne({ skuCode }).lean();
  return { free: p.availableForSale, booked: p.bookedQuantity };
};

const indentStatuses = async (orderId) => {
  const rows = await Reservation.find({ indentNumber: orderId.replace(/^BO-/, 'PI-') }).lean();
  return rows.map((r) => r.status);
};

// ───────────────────────────────────────────────────────────────────────────

describe('inside the window, nothing happens', () => {
  test('an order-backed booking two days old keeps its stock and its status', async () => {
    const id = nextId();
    await product('SKU-A', { booked: 10 });
    await orderLine(id, 'SKU-A', { confirmedQty: 10, date: RECENTLY() });

    await runPoSettlement();

    const [line] = await Order.find({ orderId: id }).lean();
    assert.equal(line.status, 'PO Received');
    assert.equal(line.stockState ?? 'reserved', 'reserved');
    assert.deepEqual(await stockOf('SKU-A'), { free: 0, booked: 10 });
  });

  test('an indent-only booking two days old keeps its open indent', async () => {
    const id = nextId();
    await indentLine(id, 'SKU-B', 25, { date: RECENTLY() });

    await runPoSettlement();

    assert.deepEqual(await indentStatuses(id), ['Pending']);
    const row = await deskRow(id);
    assert.equal(row.poStatus, 'PO Pending');
    assert.equal(row.status, 'Pending Indent');
    assert.equal(row.expiry.expired, false);
    assert.ok(row.poDueAt, 'it has a deadline, and it has not passed');
  });
});

describe('past the deadline', () => {
  test('an order-backed booking is cancelled and its stock released', async () => {
    const id = nextId();
    await product('SKU-C', { free: 5, booked: 10 });
    await orderLine(id, 'SKU-C', { confirmedQty: 10, date: LONG_AGO() });

    await runPoSettlement();

    const [line] = await Order.find({ orderId: id }).lean();
    assert.equal(line.status, 'Cancelled');
    assert.ok(line.autoCancelledAt, 'stamped by the job, and by nothing else');
    assert.equal(line.stockState, 'released');
    assert.deepEqual(await stockOf('SKU-C'), { free: 15, booked: 0 });
  });

  /**
   * The reported defect. Before the fix the job never saw this booking at all,
   * so the indent stayed Pending for ever and the desk kept the row in its
   * Pending PO queue.
   */
  test('an INDENT-ONLY booking expires, and moves no stock', async () => {
    const id = nextId();
    await product('SKU-D', { free: 3, booked: 0 });
    await indentLine(id, 'SKU-D', 25, { date: LONG_AGO() });

    const result = await runPoSettlement();

    assert.deepEqual(result.standaloneExpired.map((b) => b.orderId), [id]);
    assert.deepEqual(await indentStatuses(id), ['Expired']);
    // No units were ever held against it, so none come back.
    assert.deepEqual(await stockOf('SKU-D'), { free: 3, booked: 0 });
    // And it created no order rows on its way out.
    assert.equal(await Order.countDocuments({ orderId: id }), 0);
  });

  test('a MIXED booking releases its stock and closes its indent', async () => {
    const id = nextId();
    await product('SKU-E', { free: 0, booked: 4 });
    await orderLine(id, 'SKU-E', { confirmedQty: 4, date: LONG_AGO() });
    await indentLine(id, 'SKU-E', 6, { date: LONG_AGO() });

    await runPoSettlement();

    const [line] = await Order.find({ orderId: id }).lean();
    assert.equal(line.status, 'Cancelled');
    assert.deepEqual(await stockOf('SKU-E'), { free: 4, booked: 0 });
    // 'Expired', not 'Cancelled': the deadline closed it, not a person.
    assert.deepEqual(await indentStatuses(id), ['Expired']);
  });

  test('a booking with a real PO is consumed, never expired', async () => {
    const id = nextId();
    await product('SKU-F', { free: 0, booked: 8 });
    await orderLine(id, 'SKU-F', { confirmedQty: 8, date: LONG_AGO(), poNumber: 'PO/2026/0001' });

    await runPoSettlement();

    const [line] = await Order.find({ orderId: id }).lean();
    assert.equal(line.status, 'PO Received', 'not cancelled');
    assert.equal(line.stockState, 'consumed');
    assert.equal(line.autoCancelledAt ?? null, null);
    // Consumed: the units leave inventory entirely rather than coming back.
    assert.deepEqual(await stockOf('SKU-F'), { free: 0, booked: 0 });
  });
});

describe('running it again changes nothing', () => {
  test('stock is released exactly once, however many runs', async () => {
    const id = nextId();
    await product('SKU-G', { free: 0, booked: 12 });
    await orderLine(id, 'SKU-G', { confirmedQty: 12, date: LONG_AGO() });

    await runPoSettlement();
    const afterFirst = await stockOf('SKU-G');
    await runPoSettlement();
    await runPoSettlement();

    assert.deepEqual(afterFirst, { free: 12, booked: 0 });
    assert.deepEqual(await stockOf('SKU-G'), afterFirst, 'no second credit');
  });

  test('an indent-only booking is closed and announced once', async () => {
    const id = nextId();
    await indentLine(id, 'SKU-H', 25, { date: LONG_AGO() });

    await runPoSettlement();
    const closedAt = (await Reservation.findOne({ indentNumber: id.replace(/^BO-/, 'PI-') }).lean()).cancelledAt;

    const second = await runPoSettlement();
    assert.deepEqual(second.standaloneExpired, [], 'nothing left to expire');

    const after = await Reservation.findOne({ indentNumber: id.replace(/^BO-/, 'PI-') }).lean();
    assert.equal(after.status, 'Expired');
    assert.equal(+after.cancelledAt, +closedAt, 'the closing time is not rewritten');

    const logs = await AuditLog.find({ 'meta.orderId': id }).lean();
    assert.equal(logs.length, 1, 'logged once, not once per run');
    assert.equal(logs[0].meta.stockReleased, 0, 'and it says no stock moved');
  });
});

describe('what the API reports', () => {
  test('an expired indent-only booking reads PO Expired, not PO Pending', async () => {
    const id = nextId();
    await indentLine(id, 'SKU-I', 25, { date: LONG_AGO() });
    await runPoSettlement();

    const row = await deskRow(id);
    assert.equal(row.poStatus, 'PO Expired');
    assert.equal(row.status, 'Expired');
    assert.equal(row.expiry.expired, true);
    assert.equal(row.expiry.autoCancelled, true);
    // No countdown on a finished booking.
    assert.equal(row.poDueAt, null);
    assert.equal(row.canRaisePo, false);
  });

  /**
   * The gap between the deadline passing and the job reaching it. The desk
   * must stop inviting a PO at once — but must not claim stock has come back
   * when it has not.
   */
  test('past the deadline but not yet settled, it already reads PO Expired', async () => {
    const id = nextId();
    await indentLine(id, 'SKU-J', 25, { date: LONG_AGO() });

    const row = await deskRow(id);
    assert.equal(row.poStatus, 'PO Expired');
    assert.equal(row.expiry.overdue, true);
    assert.equal(row.expiry.autoCancelled, false, 'nothing has been cancelled yet');
    assert.equal(row.status, 'Pending Indent', 'and it does not pretend otherwise');
  });

  test('an expired booking has left the Pending PO queue', async () => {
    const live = nextId();
    const dead = nextId();
    await indentLine(live, 'SKU-K', 5, { date: RECENTLY() });
    await indentLine(dead, 'SKU-L', 5, { date: LONG_AGO() });
    await runPoSettlement();

    const { payload } = await call(getBookings, { query: { status: 'pending' } });
    const ids = payload.data.map((b) => b.orderId);
    assert.ok(ids.includes(live));
    assert.ok(!ids.includes(dead), 'work the desk cannot action is not pending work');

    // Still there to be looked at, though — in All Bookings and the Expired tab.
    assert.ok((await deskRow(dead)), 'kept in Booking History');
    assert.equal(payload.meta.standaloneIndents, 1, 'and no longer counted as waiting');
  });
});

describe('an expired booking is read-only', () => {
  test('a PO cannot be raised against an expired order-backed booking', async () => {
    const id = nextId();
    await product('SKU-M', { booked: 6 });
    await orderLine(id, 'SKU-M', { confirmedQty: 6, date: LONG_AGO() });
    await runPoSettlement();

    const { statusCode, payload } = await call(raisePo, {
      params: { orderId: id },
      body: { poNumber: 'PO/2026/0099' },
    });
    assert.ok(statusCode >= 400, `expected a refusal, got ${statusCode}`);
    assert.match(JSON.stringify(payload), /expired|cancelled/i);
  });

  test('its items cannot be amended', async () => {
    const id = nextId();
    await product('SKU-N', { booked: 6 });
    await orderLine(id, 'SKU-N', { confirmedQty: 6, date: LONG_AGO() });
    await runPoSettlement();

    const { statusCode } = await call(updateBookingItems, {
      params: { orderId: id },
      body: { lines: [{ skuCode: 'SKU-N', confirmedQty: 99 }] },
    });
    assert.ok(statusCode >= 400, `expected a refusal, got ${statusCode}`);
  });

  test('an expired indent line cannot be reopened by the assignment path', async () => {
    const id = nextId();
    await indentLine(id, 'SKU-O', 25, { date: LONG_AGO() });
    await runPoSettlement();

    // The open-indent queries every assignment path uses find nothing.
    const open = await Reservation.countDocuments({
      indentNumber: id.replace(/^BO-/, 'PI-'),
      status: { $in: ['Pending', 'Partially Confirmed'] },
    });
    assert.equal(open, 0);
  });
});
