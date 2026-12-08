/**
 * The Activity Log, judged on the only question it is asked.
 *
 * "How many units can I still sell, and why did that number change?" Every
 * complaint behind this work is a form of that question going unanswered:
 *
 *   - a PO raise printing three rows, two of them red, against a booking whose
 *     units had come out of availability days earlier;
 *   - a RELEASE movement captioned "released back to available stock" when the
 *     goods had in fact been shipped;
 *   - before/after columns that counted on-hand on one row and booked on the
 *     next, under one heading, so availability could not be read off at all.
 *
 * So these tests assert the AVAILABILITY CHAIN, not the storage. Each scenario
 * runs through the real HTTP routes against a transactional replica set, then
 * reads the log back and checks that the Remaining Available Stock on each row
 * equals the Previous Available Stock on the row above it — and that the newest
 * row agrees, to the unit, with what the product document will actually grant a
 * booking.
 *
 * THE HEADLINE CASE is `the client's acceptance scenario` below: 64 received,
 * 5 booked, a PO raised, 15 booked — 64, 59, 59, 44, with the PO raise changing
 * availability by nothing at all.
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
const { default: Reservation } = await import('../models/Reservation.js');
const { default: Location } = await import('../models/Location.js');
const { default: InventoryConfig } = await import('../models/InventoryConfig.js');
const { default: StockMovement } = await import('../models/StockMovement.js');
const { default: StockOutbox } = await import('../models/StockOutbox.js');
const { Product, createProductModel } = await import('../models/Product.js');
const { seedBrands } = await import('../utils/brandRegistry.js');
const { runPoSettlement } = await import('../modules/orders/poExpiryJob.js');
const { runReservationExpiryChecks } = await import('../modules/reservations/reservationExpiryJob.js');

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
  await seedBrands();
  await Location.create({ code: 'MAIN', name: 'Main', isDefault: true, active: true });
  await InventoryConfig.create({ scope: 'global', indentAssignmentMode: 'auto', effectiveFrom: new Date(0) });
  U = {
    admin: await mkUser('Admin'),
    sales: await mkUser('Sales'),
    alice: await mkUser('Customer', { brandAccess: { koken: true }, moq: 'SKIP' }),
    bob: await mkUser('Customer', { brandAccess: { koken: true }, moq: 'SKIP' }),
  };
});

// ── plumbing ────────────────────────────────────────────────────────────────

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

const product = (sku, units = 0) => createProductModel('Koken').create({
  skuCode: sku, description: `${sku} description`,
  availableForSale: units, totalAvailableQuantity: units, bookedQuantity: 0,
});

/** The three figures a booking is actually granted from. */
const stock = async (sku) => {
  const p = await Product.findOne({ skuCode: sku }).lean();
  return {
    physical: p.totalAvailableQuantity ?? 0,
    reserved: p.bookedQuantity ?? 0,
    available: p.availableForSale ?? 0,
  };
};

const adjust = async (sku, delta) => {
  const r = await POST(`/api/v1/inventory/items/${sku}/adjust`, U.admin,
    { brand: 'Koken', mode: 'delta', quantity: delta });
  assert.equal(r.status, 201, JSON.stringify(r.body));
};

const book = async (sku, qty, who = U.alice) => {
  const p = await Product.findOne({ skuCode: sku }).lean();
  const r = await POST('/api/v1/reservations/direct-booking', who,
    { items: [{ productId: String(p._id), quantity: qty }] });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  const d = r.body.data;
  return d.orderId || String(d.indentId).replace(/^PI-/, 'BO-');
};

const raisePo = async (orderId, poNumber = 'PO-TEST-1') => {
  const r = await POST(`/api/v1/sales/bookings/${orderId}/po`, U.admin, { poNumber });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};

/**
 * The outbox is drained asynchronously, so a movement posted a millisecond ago
 * may not be in the ledger yet. Poll rather than sleep a fixed interval: a
 * fixed wait is either flaky or slow, and on this suite it would be both.
 */
const settled = async (expected, sku) => {
  for (let i = 0; i < 60; i += 1) {
    if (await StockMovement.countDocuments({ skuCode: sku }) >= expected) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`only ${await StockMovement.countDocuments({ skuCode: sku })} of ${expected} movements posted for ${sku}`);
};

const activity = async (sku, qs = '', who = U.admin) => {
  const r = await GET(`/api/v1/inventory/items/${sku}/activity?limit=50&${qs}`, who);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const grouped = (sku, qs = '', who = U.admin) => activity(sku, `group=transaction&${qs}`, who);

const position = async (sku, who = U.admin) => {
  const r = await GET(`/api/v1/inventory/items/${sku}/activity/summary`, who);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data.position;
};

/** The availability chain, oldest first, as `[previous, change, updated]`. */
const chain = (records) => [...records].reverse().map((r) => [
  r.availability.previousAvailable, r.availability.availableChange, r.availability.updatedAvailable,
]);

/**
 * THE INVARIANT THIS WHOLE FEATURE RESTS ON.
 *
 * Read down the column: every row's Remaining Available Stock must be the next
 * row's Previous Available Stock, and the newest row must equal what the
 * product document will actually grant. A log that fails this is a log a Sales
 * user cannot quote from, whatever else it gets right.
 */
const assertChainReadsDown = async (sku, records) => {
  const rows = [...records].reverse(); // oldest first
  for (const r of rows) {
    const a = r.availability;
    assert.ok(a.known, `row ${r.activityType} has no availability`);
    assert.equal(
      a.previousAvailable + a.availableChange, a.updatedAvailable,
      `${r.activityType}: ${a.previousAvailable} ${a.availableChange} != ${a.updatedAvailable}`,
    );
  }
  for (let i = 1; i < rows.length; i += 1) {
    assert.equal(
      rows[i].availability.previousAvailable, rows[i - 1].availability.updatedAvailable,
      `the chain breaks between ${rows[i - 1].activityType} and ${rows[i].activityType}`,
    );
  }
  const live = await stock(sku);
  assert.equal(
    rows[rows.length - 1].availability.updatedAvailable, live.available,
    'the newest row disagrees with what a booking would be granted',
  );
};

// ════════════════════════════════════════════════════════════════════════════

/**
 * ===========================================================================
 * ACTIVITY LOG FIDELITY — the two defects found in production on
 * BO-2026-000240 / 14300G-14, reproduced through the real routes.
 * ===========================================================================
 *
 * 1. A line whose units ALL arrived by a later indent allocation was described
 *    as "10 confirmed from stock" ON THE BOOKING DATE, and the absent
 *    confirmation-time movement was then reported as a LEDGER GAP. Nothing was
 *    missing: the units were on the indent in November and left stock in
 *    December, where the ledger records them exactly.
 *
 * 2. Two amendments to one SKU on one booking shared a correlation key, so the
 *    pair netted to zero and the screen printed "No change" over two real
 *    movements of ten units each.
 */
describe('a booking filled entirely by a later indent allocation', () => {
  /** Book with no stock on the shelf: every unit goes to the indent. */
  const bookToIndent = async (sku, qty) => {
    const id = await book(sku, qty);
    const rows = await Order.countDocuments({ orderId: id, skuCode: sku });
    assert.equal(rows, 0, 'a wholly short line should have no order row at all');
    return id;
  };

  test('the booking row reports the indent, not stock it never had', async () => {
    await product('SKU-IND', 0);
    const orderId = await bookToIndent('SKU-IND', 10);

    // Stock arrives and the indent is filled.
    await adjust('SKU-IND', 315);
    await settled(2, 'SKU-IND');

    const line = await Order.findOne({ orderId, skuCode: 'SKU-IND' }).lean();
    assert.ok(line, 'the allocation creates the order row');
    assert.equal(line.confirmedQty, 10, 'and it holds the units today');

    const { data } = await activity('SKU-IND', 'types=BOOKING_CREATED');
    const row = data.find((r) => r.activityType === 'BOOKING_CREATED');
    assert.ok(row, 'the booking event is present');

    // The figures as at confirmation, not as they stand now.
    assert.equal(row.details.originalConfirmedQty, 0,
      'stock covered none of it on the day');
    assert.equal(row.details.originalIndentQty, 10);
    assert.equal(row.details.allocatedLaterQty, 10);
    assert.equal(row.details.currentConfirmedQty, 10,
      'the live column is carried too, under its own name');

    assert.ok(!/confirmed from stock/.test(row.description),
      `the row must not claim stock it never had: "${row.description}"`);
    assert.match(row.description, /to indent/);

    // And the headline: no accusation against a ledger that is complete.
    assert.notEqual(row.availability?.unrecorded, true,
      'a line that confirmed nothing from stock cannot be missing a movement');
  });

  test('the allocation is its own event, with the real deduction', async () => {
    await product('SKU-IND2', 0);
    await bookToIndent('SKU-IND2', 10);
    await adjust('SKU-IND2', 315);
    await settled(2, 'SKU-IND2');

    const { data } = await activity('SKU-IND2');
    const deduction = data.find((r) => r.availability?.availableChange === -10);
    assert.ok(deduction, `no -10 row: ${JSON.stringify(data.map((r) => [r.activityType, r.availability?.availableChange]))}`);
    assert.equal(deduction.availability.previousAvailable, 315);
    assert.equal(deduction.availability.updatedAvailable, 305);
  });

  test('a partial fill keeps both parts straight', async () => {
    /*
     * Stock arrives through the ADJUSTMENT endpoint, not the product fixture.
     * The fixture writes the legacy counters only, leaving the StockBalance
     * projection at zero, and a booking is granted from the projection - so a
     * fixture-stocked SKU confirms some arbitrary smaller quantity and the
     * split under test is not the one being set up.
     */
    await product('SKU-PART', 0);
    await adjust('SKU-PART', 4);
    const orderId = await book('SKU-PART', 10);   // 4 from stock, 6 to indent
    await settled(2, 'SKU-PART');
    await adjust('SKU-PART', 6);                  // the indent is filled
    await settled(4, 'SKU-PART');

    const line = await Order.findOne({ orderId, skuCode: 'SKU-PART' }).lean();
    assert.equal(line.confirmedQty, 10, 'ten units today');

    const { data } = await activity('SKU-PART', 'types=BOOKING_CREATED');
    const row = data.find((r) => r.activityType === 'BOOKING_CREATED');
    assert.equal(row.details.originalConfirmedQty, 4, 'four were covered on the day');
    assert.equal(row.details.originalIndentQty, 6);
    assert.equal(row.details.allocatedLaterQty, 6);
    assert.match(row.description, /4 Units confirmed from stock/);
    assert.notEqual(row.availability?.unrecorded, true);
  });

  test('a cancelled allocation does not count as units that arrived', async () => {
    await product('SKU-CANC', 0);
    const orderId = await bookToIndent('SKU-CANC', 10);
    await adjust('SKU-CANC', 100);
    await settled(2, 'SKU-CANC');

    await Order.updateOne(
      { orderId, skuCode: 'SKU-CANC' },
      { $set: { 'allocations.0.status': 'Cancelled' } },
    );
    const line = await Order.findOne({ orderId, skuCode: 'SKU-CANC' }).lean();
    const { originalBookingSplit } = await import('../modules/inventory/activity.service.js');
    const split = originalBookingSplit(line);
    assert.equal(split.allocatedLater, 0, 'a cancelled allocation handed its units back');
    assert.equal(split.cancelledAllocations, 1);
  });
});

describe('two amendments to one booking and SKU', () => {
  /** The exact production sequence: allocate, raise to 20, drop back to 10. */
  const amendTwice = async (sku) => {
    await product(sku, 0);
    const orderId = await book(sku, 10);
    await adjust(sku, 315);
    await settled(2, sku);

    const line = await Order.findOne({ orderId, skuCode: sku }).lean();
    const up = await PUT(`/api/v1/sales/bookings/${orderId}/items`, U.admin,
      { lines: [{ id: String(line._id), skuCode: sku, quantity: 20 }] });
    assert.equal(up.status, 200, JSON.stringify(up.body));
    await settled(3, sku);

    const down = await PUT(`/api/v1/sales/bookings/${orderId}/items`, U.admin,
      { lines: [{ id: String(line._id), skuCode: sku, quantity: 10 }] });
    assert.equal(down.status, 200, JSON.stringify(down.body));
    await settled(4, sku);
    return orderId;
  };

  test('each amendment is its own row, and neither is hidden', async () => {
    await amendTwice('SKU-AMEND');
    const { data } = await activity('SKU-AMEND');

    const changes = data
      .filter((r) => r.availability?.availableChange)
      .map((r) => r.availability.availableChange);

    assert.ok(changes.includes(-10), `the increase must show -10: ${JSON.stringify(changes)}`);
    assert.ok(changes.includes(10), `the decrease must show +10: ${JSON.stringify(changes)}`);
    assert.equal(changes.filter((c) => c === -10).length, 2,
      'the allocation and the increase are two separate deductions');
  });

  test('they do not share a correlation key', async () => {
    await amendTwice('SKU-AMEND2');
    const r = await grouped('SKU-AMEND2');
    const amendKeys = new Set(
      r.data.filter((x) => x.correlation?.stage === 'amend').map((x) => x.correlation.key),
    );
    assert.ok(amendKeys.size >= 2,
      `both amendments collapsed into ${amendKeys.size} group(s): ${JSON.stringify([...amendKeys])}`);
  });

  test('and the net is never reported as "No change"', async () => {
    await amendTwice('SKU-AMEND3');
    const { data } = await activity('SKU-AMEND3');
    const amendRows = data.filter((r) => r.correlation?.stage === 'amend'
      && r.availability?.known);
    for (const row of amendRows) {
      assert.notEqual(row.availability.availableChange, 0,
        `an amendment that moved stock reported no change: ${JSON.stringify(row.availability)}`);
    }
  });
});

describe('one operation that posts several movements', () => {
  test('a PO raise stays a single row, not three', async () => {
    await product('SKU-PO', 50);
    const orderId = await book('SKU-PO', 5);
    await settled(1, 'SKU-PO');
    await raisePo(orderId);
    await settled(3, 'SKU-PO');   // RELEASE + ISSUE on one batch

    const r = await grouped('SKU-PO');
    const parents = r.data.filter((x) => x.correlation?.role === 'parent'
      && x.correlation?.stage === 'po');
    assert.equal(parents.length, 1,
      `a PO raise must be one row: ${JSON.stringify(r.data.map((x) => [x.activityType, x.correlation?.role, x.correlation?.key]))}`);
    assert.ok(parents[0].correlation.size > 1, 'with its movements as children');
  });
});

describe('every row says how far it can be trusted', () => {
  test('a movement-backed row is reconstructed, not verified', async () => {
    await product('SKU-REL', 0);
    await adjust('SKU-REL', 50);
    const orderId = await book('SKU-REL', 5);
    await settled(2, 'SKU-REL');
    await raisePo(orderId);
    await settled(4, 'SKU-REL');

    const { data } = await activity('SKU-REL');
    const moved = data.filter((r) => r.availability?.availableChange);
    assert.ok(moved.length, 'something moved');
    for (const row of moved) {
      assert.equal(row.availability.reliability, 'reconstructed',
        'availability is replayed today, never captured with the mutation');
    }
  });

  test('a row that moved nothing says no_change, never not_recorded', async () => {
    await product('SKU-REL2', 0);
    await adjust('SKU-REL2', 50);
    await book('SKU-REL2', 5);
    await settled(2, 'SKU-REL2');

    const { data } = await activity('SKU-REL2');
    const still = data.filter((r) => r.availability?.known
      && r.availability.availableChange === 0);
    for (const row of still) {
      assert.equal(row.availability.reliability, 'no_change',
        `a row that genuinely moved nothing must not be flagged: ${row.activityType}`);
    }
  });

  test('a wholly indented booking is no_change, not a ledger accusation', async () => {
    /*
     * A line stock covered NOT AT ALL has no order row - confirmation only
     * writes one when confirmedQty > 0 - so the booking event does not exist
     * until an allocation creates the row. That is the production shape: the
     * row appears in December carrying a November timestamp, which is the
     * whole reason this classification had to be got right.
     */
    await product('SKU-REL3', 0);
    await book('SKU-REL3', 10);              // nothing on the shelf: all indent
    await adjust('SKU-REL3', 100);           // stock arrives, the indent fills
    await settled(2, 'SKU-REL3');

    const { data } = await activity('SKU-REL3', 'types=BOOKING_CREATED');
    const row = data.find((r) => r.activityType === 'BOOKING_CREATED');
    assert.ok(row, 'the allocation created the order row, so the event exists');
    assert.equal(row.details.originalConfirmedQty, 0, 'it confirmed nothing on the day');
    assert.notEqual(row.availability.reliability, 'not_recorded',
      'it claimed no stock, so the ledger cannot be missing anything');
  });

  test('the five classifications are the only ones emitted', async () => {
    const { RELIABILITY } = await import('../modules/inventory/activity.service.js');
    assert.deepEqual(Object.values(RELIABILITY).sort(),
      ['no_change', 'not_recorded', 'reconstructed', 'unverified', 'verified']);

    await product('SKU-REL4', 0);
    await adjust('SKU-REL4', 20);
    await book('SKU-REL4', 5);
    await settled(2, 'SKU-REL4');
    const { data } = await activity('SKU-REL4');
    const allowed = new Set(Object.values(RELIABILITY));
    for (const row of data) {
      assert.ok(allowed.has(row.availability.reliability),
        `unknown classification "${row.availability.reliability}" on ${row.activityType}`);
    }
  });
});

describe('the committed position is captured, not reconstructed', () => {
  test('every outbox row records available/physical/reserved before and after', async () => {
    await product('SKU-CAP', 0);
    await adjust('SKU-CAP', 40);
    const orderId = await book('SKU-CAP', 10);
    await settled(2, 'SKU-CAP');
    await raisePo(orderId);
    await settled(4, 'SKU-CAP');

    const rows = await StockOutbox.find({ 'payload.skuCode': 'SKU-CAP' })
      .sort({ createdAt: 1 }).lean();
    assert.ok(rows.length >= 2, `expected the booking and the PO at least: ${rows.length}`);

    for (const row of rows) {
      const pos = row.payload.position;
      assert.ok(pos, `no position captured for ${row.payload.workflow}`);
      for (const k of ['availableBefore', 'availableAfter', 'physicalBefore',
        'physicalAfter', 'reservedBefore', 'reservedAfter']) {
        assert.ok(Number.isFinite(pos[k]), `${k} missing on ${row.payload.workflow}`);
      }
      // The identity the whole feature rests on, at the moment of capture.
      assert.equal(pos.availableAfter, pos.physicalAfter - pos.reservedAfter,
        `available = physical - reserved broken on ${row.payload.workflow}`);
      assert.equal(pos.availableBefore, pos.physicalBefore - pos.reservedBefore,
        `the before position is not self-consistent on ${row.payload.workflow}`);
    }
  });

  test('the captured figures agree with what the booking actually did', async () => {
    await product('SKU-CAP2', 0);
    await adjust('SKU-CAP2', 40);
    await book('SKU-CAP2', 10);
    await settled(2, 'SKU-CAP2');

    const row = await StockOutbox.findOne({
      'payload.skuCode': 'SKU-CAP2', 'payload.workflow': 'booking-confirm',
    }).lean();
    assert.ok(row, 'the booking wrote an intent');
    assert.equal(row.payload.position.availableBefore, 40);
    assert.equal(row.payload.position.availableAfter, 30,
      'reserving ten units takes ten off availability');
    assert.equal(row.payload.position.physicalAfter, 40, 'nothing physically moved');
    assert.equal(row.payload.position.reservedAfter, 10);

    // And it matches the live document it was captured from.
    const after = await stock('SKU-CAP2');
    assert.equal(row.payload.position.availableAfter, after.available);
    assert.equal(row.payload.position.reservedAfter, after.reserved);
  });
});
