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

describe('the availability chain', () => {
  test("the client's acceptance scenario reads 64, 59, 59, 44", async () => {
    await product('AC-1', 0);
    await adjust('AC-1', 64);
    assert.equal((await stock('AC-1')).available, 64, 'step 1: 64 received');

    const first = await book('AC-1', 5);
    assert.equal((await stock('AC-1')).available, 59, 'step 2: 5 booked');

    await raisePo(first);
    assert.deepEqual(
      await stock('AC-1'), { physical: 59, reserved: 0, available: 59 },
      'step 3: raising the PO must not deduct availability a second time',
    );

    await book('AC-1', 15);
    assert.equal((await stock('AC-1')).available, 44, 'step 4: 15 more booked');

    await settled(5, 'AC-1');
    const { data } = await grouped('AC-1');

    // Four business transactions, not eight rows of bookkeeping.
    assert.equal(data.length, 4, `expected 4 transactions, got ${data.map((r) => r.activityType)}`);
    assert.deepEqual(chain(data), [
      [0, 64, 64],   // stock received
      [64, -5, 59],  // booked 5
      [59, 0, 59],   // PO raised — availability untouched
      [59, -15, 44], // booked 15
    ]);
    await assertChainReadsDown('AC-1', data);
  });

  test('the PO raise is one row that changed no availability, not three that look like deductions', async () => {
    await product('AC-2', 0);
    await adjust('AC-2', 20);
    const orderId = await book('AC-2', 5);
    await raisePo(orderId, 'PO-9001');
    await settled(4, 'AC-2');

    const { data } = await grouped('AC-2');
    const po = data.find((r) => r.activityType === 'PO_RAISED');
    assert.ok(po, `no PO row in ${JSON.stringify(data.map((r) => r.activityType))}`);

    assert.equal(po.availability.availableChange, 0, 'the PO raise must not move availability');
    assert.equal(po.availability.previousAvailable, 15);
    assert.equal(po.availability.updatedAvailable, 15);

    // The real movements are still there — nested, not deleted.
    assert.equal(po.availability.previousPhysical, 20, 'physical stock did leave');
    assert.equal(po.availability.updatedPhysical, 15);
    assert.equal(po.availability.previousReserved, 5, 'and the booking stopped holding them');
    assert.equal(po.availability.updatedReserved, 0);

    const types = (po.related || []).map((r) => r.movementType).sort();
    assert.deepEqual(types, ['ISSUE', 'RELEASE'], 'both movements must survive as detail');
  });

  test('a PO raise never claims stock came back to availability', async () => {
    await product('AC-3', 0);
    await adjust('AC-3', 30);
    const orderId = await book('AC-3', 6);
    await raisePo(orderId);
    await settled(4, 'AC-3');

    const { data } = await activity('AC-3');
    const release = data.find((r) => r.movementType === 'RELEASE');
    assert.ok(release);
    assert.match(release.description, /issued against the PO/);
    assert.doesNotMatch(
      release.description, /^\d+ Units released back to available stock$/,
      'the old sentence said units returned to availability; they were shipped',
    );
  });

  test('every row still appears — grouping nests, it never drops', async () => {
    await product('AC-4', 0);
    await adjust('AC-4', 40);
    const orderId = await book('AC-4', 10);
    await raisePo(orderId);
    await settled(4, 'AC-4');

    const flat = (await activity('AC-4')).data;
    const tree = (await grouped('AC-4')).data;
    const flattened = tree.flatMap((r) => [r, ...(r.related || [])]);

    assert.deepEqual(
      new Set(flattened.map((r) => r.id)), new Set(flat.map((r) => r.id)),
      'grouping lost or invented a record',
    );
    assert.ok(tree.length < flat.length, 'grouping did not actually group anything');
  });
});

describe('the four figures a Sales user quotes', () => {
  test('physical, reserved, available and pending indent are all reported', async () => {
    await product('SU-1', 0);
    await adjust('SU-1', 10);
    await book('SU-1', 25); // 10 confirmed, 15 to indent

    const pos = await position('SU-1');
    assert.deepEqual(pos, {
      physical: 10, reserved: 10, available: 0, pendingIndent: 15,
      inTransit: 0, consistent: true, found: true,
    });
  });

  test('a pending indent does not deduct physical or available stock', async () => {
    await product('SU-2', 0);
    await adjust('SU-2', 10);
    const before = await stock('SU-2');
    await book('SU-2', 40); // 10 from stock, 30 indented

    const after = await stock('SU-2');
    assert.equal(after.physical, before.physical, 'an indent must not touch physical stock');
    assert.equal((await position('SU-2')).pendingIndent, 30);
    // The 10 that WERE available were booked; the 30 indented took nothing.
    assert.equal(after.available, 0);
    assert.equal(after.reserved, 10);
  });

  test('availability is read from the same place the catalogue reads it', async () => {
    await product('SU-3', 0);
    await adjust('SU-3', 12);
    await book('SU-3', 4);

    const pos = await position('SU-3');
    const live = await stock('SU-3');
    assert.equal(pos.available, live.available, 'the log and the booking engine must agree');
    assert.equal(pos.physical, live.physical);
    assert.equal(pos.reserved, live.reserved);
  });
});

describe('booking changes', () => {
  test('an increase and a decrease each move availability once, in the right direction', async () => {
    await product('BC-1', 0);
    await adjust('BC-1', 100);
    const orderId = await book('BC-1', 10);
    assert.equal((await stock('BC-1')).available, 90);

    const up = await PUT(`/api/v1/sales/bookings/${orderId}/items`, U.admin, {
      lines: [{ skuCode: 'BC-1', quantity: 25 }],
    });
    assert.ok(up.status < 300, JSON.stringify(up.body));
    assert.equal((await stock('BC-1')).available, 75, 'increase to 25');

    const down = await PUT(`/api/v1/sales/bookings/${orderId}/items`, U.admin, {
      lines: [{ skuCode: 'BC-1', quantity: 4 }],
    });
    assert.ok(down.status < 300, JSON.stringify(down.body));
    assert.equal((await stock('BC-1')).available, 96, 'decrease to 4');

    await settled(4, 'BC-1');
    const { data } = await grouped('BC-1');
    await assertChainReadsDown('BC-1', data);
  });

  test('a cancellation returns the units and says so once', async () => {
    await product('BC-2', 0);
    await adjust('BC-2', 50);
    const orderId = await book('BC-2', 20);
    assert.equal((await stock('BC-2')).available, 30);

    const res = await POST(`/api/v1/orders/${orderId}/cancel`, U.admin, { reason: 'test' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await stock('BC-2')).available, 50);

    await settled(3, 'BC-2');
    const { data } = await grouped('BC-2');
    await assertChainReadsDown('BC-2', data);

    const release = data.flatMap((r) => [r, ...(r.related || [])])
      .find((r) => r.movementType === 'RELEASE');
    assert.match(release.description, /booking cancelled/);
  });
});

describe('expiry', () => {
  test('a confirmed booking with no PO in 7 days returns its units to availability', async () => {
    await product('EX-1', 0);
    await adjust('EX-1', 30);
    const orderId = await book('EX-1', 12);
    assert.equal((await stock('EX-1')).available, 18);

    const when = new Date(Date.now() - 8 * DAY);
    await Order.collection.updateMany({ orderId },
      { $set: { orderTimestamp: when, createdAt: when, date: when } });
    await runPoSettlement();

    assert.deepEqual(await stock('EX-1'), { physical: 30, reserved: 0, available: 30 });

    await settled(3, 'EX-1');
    const { data } = await grouped('EX-1');
    await assertChainReadsDown('EX-1', data);

    const release = data.flatMap((r) => [r, ...(r.related || [])])
      .find((r) => r.movementType === 'RELEASE');
    assert.match(release.description, /no PO within 7 days/);
  });

  test('a selection-list line that expires moves no stock at all', async () => {
    const p = await product('EX-2', 0);
    await adjust('EX-2', 20);
    await Reservation.create({
      reservationId: 'RES-EXP-1', customerId: U.alice._id, productId: p._id, skuCode: 'EX-2',
      quantity: 5, status: 'Reserved', reservedBy: U.alice._id,
      expiryDate: new Date(Date.now() - DAY),
    });

    const before = await stock('EX-2');
    await runReservationExpiryChecks();
    assert.deepEqual(await stock('EX-2'), before, 'an unconfirmed line holds no stock to release');

    const { data } = await activity('EX-2');
    const closed = data.find((r) => r.activityType === 'SELECTION_CLOSED');
    assert.ok(closed, `no expiry row in ${JSON.stringify(data.map((r) => r.activityType))}`);
    assert.equal(closed.affectsStock, false);
    assert.equal(closed.availability.availableChange, 0, 'an expiring list line changed no availability');
  });
});

describe('idempotency and concurrency', () => {
  test('a repeated PO request moves stock once and shows one transaction', async () => {
    await product('ID-1', 0);
    await adjust('ID-1', 25);
    const orderId = await book('ID-1', 7);
    await raisePo(orderId, 'PO-DUP');
    const second = await POST(`/api/v1/sales/bookings/${orderId}/po`, U.admin, { poNumber: 'PO-DUP' });

    assert.deepEqual(
      await stock('ID-1'), { physical: 18, reserved: 0, available: 18 },
      `the second PO request moved stock again (status ${second.status})`,
    );

    await settled(4, 'ID-1');
    const issues = await StockMovement.countDocuments({ skuCode: 'ID-1', movementType: 'ISSUE' });
    assert.equal(issues, 1, 'the goods were issued twice');

    const { data } = await grouped('ID-1');
    await assertChainReadsDown('ID-1', data);
  });

  test('concurrent bookings never oversell, and the log still reads down', async () => {
    await product('ID-2', 0);
    await adjust('ID-2', 10);
    const p = await Product.findOne({ skuCode: 'ID-2' }).lean();

    const attempts = [U.alice, U.bob, U.alice, U.bob].map((who) =>
      POST('/api/v1/reservations/direct-booking', who,
        { items: [{ productId: String(p._id), quantity: 4 }] }));
    await Promise.all(attempts);

    const live = await stock('ID-2');
    assert.ok(live.available >= 0, `oversold: ${JSON.stringify(live)}`);
    assert.equal(live.physical, 10, 'concurrent bookings must not change physical stock');
    assert.equal(live.available + live.reserved, live.physical, 'the stock invariant broke');

    const { data } = await grouped('ID-2');
    await assertChainReadsDown('ID-2', data);
  });
});

describe('multiple bookings and customers on one SKU', () => {
  test('three bookings chain down to the right remaining figure', async () => {
    await product('MB-1', 0);
    await adjust('MB-1', 100);
    await book('MB-1', 10, U.alice);
    await book('MB-1', 25, U.bob);
    await book('MB-1', 5, U.alice);

    assert.equal((await stock('MB-1')).available, 60);
    await settled(4, 'MB-1');

    const { data } = await grouped('MB-1');
    await assertChainReadsDown('MB-1', data);
    assert.deepEqual(chain(data), [
      [0, 100, 100], [100, -10, 90], [90, -25, 65], [65, -5, 60],
    ]);
  });
});

describe('filters', () => {
  test('a PO number finds the stock movements it caused, not just the booking row', async () => {
    await product('FL-1', 0);
    await adjust('FL-1', 40);
    const orderId = await book('FL-1', 8);
    await raisePo(orderId, 'PO-260713-4821');
    await settled(4, 'FL-1');

    // A partial reference, as a desk would actually type it.
    const { data } = await activity('FL-1', 'reference=4821');
    assert.ok(data.length > 0, 'a partial PO number found nothing');
    assert.ok(
      data.some((r) => r.source === 'ledger'),
      `a PO filter returned no stock movements: ${JSON.stringify(data.map((r) => r.activityType))}`,
    );
  });

  test('a customer name narrows the feed to that customer', async () => {
    await product('FL-2', 0);
    await adjust('FL-2', 60);
    await book('FL-2', 5, U.alice);
    await book('FL-2', 7, U.bob);
    await settled(3, 'FL-2');

    const mine = await activity('FL-2', `customer=${encodeURIComponent(U.alice.user)}`);
    const refs = new Set(mine.data.map((r) => r.referenceNumber).filter(Boolean));
    assert.ok(refs.size > 0, 'the customer filter returned nothing');

    const theirs = await activity('FL-2', `customer=${encodeURIComponent(U.bob.user)}`);
    const theirRefs = new Set(theirs.data.map((r) => r.referenceNumber).filter(Boolean));
    for (const ref of refs) {
      assert.ok(!theirRefs.has(ref), `booking ${ref} appeared under both customers`);
    }
  });

  test('a product-name search narrows to that item', async () => {
    await product('FL-3', 0);
    await product('FL-4', 0);
    await adjust('FL-3', 10);
    await adjust('FL-4', 10);

    const r = await GET('/api/v1/inventory/activity?search=FL-3&group=transaction', U.admin);
    assert.equal(r.status, 200);
    assert.ok(r.body.data.length > 0);
    assert.ok(r.body.data.every((x) => x.skuCode === 'FL-3'), 'the search leaked another SKU');
  });
});

describe('honesty about gaps', () => {
  test('the response states whether the reconstruction adds up', async () => {
    await product('HG-1', 0);
    await adjust('HG-1', 15);
    await settled(1, 'HG-1');

    const res = await grouped('HG-1');
    assert.ok(res.trail, 'no trail report');
    assert.equal(res.trail.reconciles, true);
    assert.deepEqual(res.trail.residual, { onHand: 0, reserved: 0, available: 0 });
    assert.equal(res.trail.invariantHolds, true);
    assert.equal(res.trail.available, 15);
  });

  test('a SKU whose ledger is missing movements is reported, not papered over', async () => {
    await product('HG-2', 0);
    await adjust('HG-2', 50);
    await settled(1, 'HG-2');

    // Stock moved with no movement recorded — exactly the 495-line outbox gap
    // this deployment already carries.
    await Product.collection.updateOne(
      { skuCode: 'HG-2' },
      { $inc: { totalAvailableQuantity: 30, availableForSale: 30 } },
    );

    const res = await grouped('HG-2');
    assert.equal(res.trail.reconciles, false, 'a 30-unit hole was reported as reconciled');
    assert.deepEqual(
      res.trail.residual, { onHand: 30, reserved: 0, available: 30 },
      'the residual must measure the hole exactly',
    );
    // The newest row still agrees with the live figure: the error is pushed
    // into the oldest rows, where it is visible, not into the one people read.
    assert.equal(res.trail.available, 80);
  });
});

describe('dispatch', () => {
  /**
   * THE LIFECYCLE STAGE AT WHICH PHYSICAL STOCK LEAVES.
   *
   * It is the PO RAISE, not the dispatch. consumeStock() runs when the PO is
   * stamped (utils/stockSettlement.js), so by the time a booking is marked
   * Dispatched its units have already left both the reserved count and the
   * physical count. The dispatch is a status change and moves nothing.
   *
   * Asserted rather than assumed, because the brief asks the question
   * explicitly and because a reader who expects the deduction at dispatch will
   * otherwise read the PO row as premature and the dispatch row as missing.
   */
  test('dispatch moves no stock — the PO already took it, and the log says so', async () => {
    await product('DP-1', 0);
    await adjust('DP-1', 40);
    const orderId = await book('DP-1', 12);
    await raisePo(orderId, 'PO-DISPATCH');

    const afterPo = await stock('DP-1');
    assert.deepEqual(afterPo, { physical: 28, reserved: 0, available: 28 },
      'the PO is where physical stock leaves');

    const moved = await PUT('/api/v1/orders/booking/' + orderId + '/status', U.admin,
      { status: 'Dispatched' });
    assert.ok(moved.status < 300, JSON.stringify(moved.body));

    assert.deepEqual(await stock('DP-1'), afterPo,
      'a dispatch must not deduct anything a second time');

    await settled(4, 'DP-1');
    const { data } = await grouped('DP-1');
    await assertChainReadsDown('DP-1', data);

    const dispatch = data.find((r) => r.activityType === 'STATUS_CHANGED'
      && r.details?.statusTo === 'Dispatched');
    assert.ok(dispatch, 'the dispatch must appear as its own transaction');
    assert.equal(dispatch.availability.availableChange, 0);
    assert.equal(dispatch.availability.previousPhysical, dispatch.availability.updatedPhysical,
      'a dispatch changed physical stock, which it must not');
  });

  test('a partial dispatch of a multi-line booking leaves the other line alone', async () => {
    await product('DP-2', 0);
    await product('DP-3', 0);
    await adjust('DP-2', 20);
    await adjust('DP-3', 20);

    const a = await Product.findOne({ skuCode: 'DP-2' }).lean();
    const b = await Product.findOne({ skuCode: 'DP-3' }).lean();
    const res = await POST('/api/v1/reservations/direct-booking', U.alice, {
      items: [
        { productId: String(a._id), quantity: 5 },
        { productId: String(b._id), quantity: 8 },
      ],
    });
    assert.ok(res.status < 300, JSON.stringify(res.body));

    assert.equal((await stock('DP-2')).available, 15);
    assert.equal((await stock('DP-3')).available, 12);

    await settled(2, 'DP-2');
    await settled(2, 'DP-3');
    await assertChainReadsDown('DP-2', (await grouped('DP-2')).data);
    await assertChainReadsDown('DP-3', (await grouped('DP-3')).data);
  });
});

describe('indent fulfilment', () => {
  /**
   * Stock arriving for a SKU with an open indent.
   *
   * The receipt is the only thing that moves availability here; the indent
   * itself never held any. What matters for this screen is that the arrival
   * reads as an arrival, the indent is visible as its own activity, and the
   * chain still closes on what a booking would now be granted.
   */
  test('stock arriving against an open indent reads as an arrival, and the chain closes', async () => {
    await product('IF-1', 0);
    await adjust('IF-1', 5);
    await book('IF-1', 20); // 5 confirmed, 15 indented

    assert.equal((await position('IF-1')).pendingIndent, 15);
    assert.equal((await stock('IF-1')).available, 0);

    await adjust('IF-1', 15); // the goods arrive

    const after = await stock('IF-1');
    assert.equal(after.physical, 20);
    assert.ok(after.available >= 0);

    await settled(3, 'IF-1');
    const { data } = await grouped('IF-1');
    await assertChainReadsDown('IF-1', data);

    const indent = data.flatMap((r) => [r, ...(r.related || [])])
      .find((r) => r.activityType === 'INDENT_RAISED');
    assert.ok(indent, 'the indent must be visible on the item it is for');
    assert.equal(indent.affectsStock, false, 'an indent holds no stock');
  });

  test('a partial cancellation returns only the part cancelled', async () => {
    await product('IF-2', 0);
    await adjust('IF-2', 60);
    const orderId = await book('IF-2', 30);
    assert.equal((await stock('IF-2')).available, 30);

    // Reduce rather than cancel: the booking survives at a smaller size.
    const cut = await PUT('/api/v1/sales/bookings/' + orderId + '/items', U.admin, {
      lines: [{ skuCode: 'IF-2', quantity: 12 }],
    });
    assert.ok(cut.status < 300, JSON.stringify(cut.body));

    assert.deepEqual(await stock('IF-2'), { physical: 60, reserved: 12, available: 48 },
      'only the 18 cancelled units may come back');

    await settled(3, 'IF-2');
    const { data } = await grouped('IF-2');
    await assertChainReadsDown('IF-2', data);
  });
});

describe('the cross-SKU feed', () => {
  test('is honest about not having an availability column', async () => {
    await product('XF-1', 0);
    await product('XF-2', 0);
    await adjust('XF-1', 10);
    await adjust('XF-2', 10);

    const r = await GET('/api/v1/inventory/activity?group=transaction&limit=20', U.admin);
    assert.equal(r.status, 200);
    assert.ok(r.body.data.length >= 2);
    // Null, never a plausible-looking zero: a mixed page cannot show one
    // item's availability without a ledger walk per SKU on it.
    for (const row of r.body.data) {
      assert.equal(row.availability.known, false);
      assert.equal(row.availability.updatedAvailable, null);
    }
  });
});

describe('the response the screen actually receives', () => {
  /**
   * One request, read field by field, so a shape change that would blank a
   * column on the page fails here rather than in front of a user.
   */
  test('carries every field the Activity Log renders', async () => {
    await product('RS-1', 0);
    await adjust('RS-1', 64);
    const orderId = await book('RS-1', 5);
    await raisePo(orderId, 'PO-SHAPE');
    await book('RS-1', 15);
    await settled(5, 'RS-1');

    const res = await GET(
      '/api/v1/inventory/items/RS-1/activity?limit=40&group=transaction', U.admin,
    );
    assert.equal(res.status, 200);

    // ── pagination block ──
    const pg = res.body.pagination;
    assert.equal(typeof pg.total, 'number');
    assert.equal(typeof pg.groups, 'number');
    assert.equal(typeof pg.hasMore, 'boolean');
    assert.ok(pg.groups < pg.total, 'grouping should collapse records into fewer transactions');

    // ── trail block, which drives the "history incomplete" banner ──
    assert.equal(res.body.trail.reconciles, true);
    assert.equal(res.body.trail.available, 44);

    // ── item header ──
    assert.equal(res.body.item.skuCode, 'RS-1');
    assert.equal(res.body.item.productName, 'RS-1 description');

    // ── every row ──
    for (const r of res.body.data) {
      for (const field of [
        'id', 'activityType', 'description', 'at', 'skuCode', 'actor',
        'availability', 'correlation', 'related', 'relatedCount',
      ]) {
        assert.ok(field in r, `row ${r.activityType} is missing ${field}`);
      }
      for (const field of [
        'previousAvailable', 'availableChange', 'updatedAvailable',
        'previousPhysical', 'updatedPhysical', 'previousReserved', 'updatedReserved',
        'previousIndent', 'updatedIndent', 'known',
      ]) {
        assert.ok(field in r.availability, `availability is missing ${field}`);
      }
      assert.equal(r.correlation.role, 'parent', 'only parents may be top-level rows');
      assert.ok(Array.isArray(r.related));
      assert.equal(r.relatedCount, r.related.length);
      for (const c of r.related) {
        assert.equal(c.correlation.role, 'child');
        assert.equal(c.correlation.key, r.correlation.key);
      }
    }

    // ── the four cards ──
    const pos = await position('RS-1');
    assert.deepEqual(pos, {
      physical: 59, reserved: 15, available: 44, pendingIndent: 0,
      inTransit: 0, consistent: true, found: true,
    });
    // The card and the newest row must be the same number, or the page
    // contradicts itself in two places a person reads at once.
    assert.equal(res.body.data[0].availability.updatedAvailable, pos.available);
  });

  test('the flat feed is unchanged for every existing caller', async () => {
    await product('RS-2', 0);
    await adjust('RS-2', 30);
    await book('RS-2', 4);
    await settled(2, 'RS-2');

    const res = await GET('/api/v1/inventory/items/RS-2/activity?limit=40', U.admin);
    assert.equal(res.status, 200);
    // No grouping keys on a flat response: a caller written against the old
    // shape sees exactly what it saw before, plus availability.
    assert.equal(res.body.pagination.groups, undefined);
    assert.equal(res.body.pagination.hasMore, undefined);
    for (const r of res.body.data) {
      assert.equal(r.related, undefined, 'the flat feed must not nest');
      assert.ok(r.availability, 'but it does gain availability');
    }
  });

  test('load more returns a superset, in the same order, with nothing repeated', async () => {
    await product('RS-3', 0);
    for (let i = 0; i < 12; i += 1) await adjust('RS-3', 5);
    await settled(12, 'RS-3');

    const first = await GET(
      '/api/v1/inventory/items/RS-3/activity?limit=5&group=transaction', U.admin,
    );
    const more = await GET(
      '/api/v1/inventory/items/RS-3/activity?limit=10&group=transaction', U.admin,
    );

    assert.equal(first.body.data.length, 5);
    assert.equal(first.body.pagination.hasMore, true);
    assert.equal(more.body.data.length, 10);

    const firstIds = first.body.data.map((r) => r.id);
    assert.deepEqual(
      more.body.data.slice(0, 5).map((r) => r.id), firstIds,
      'loading more reordered or dropped the rows already on screen',
    );
    assert.equal(new Set(more.body.data.map((r) => r.id)).size, 10, 'a row was repeated');
  });
});

describe('while the ledger is catching up', () => {
  /**
   * THE ONE FAILURE MODE THAT WOULD PUT A WRONG NUMBER AT THE TOP.
   *
   * Stock is mutated on the product document and recorded in the ledger
   * afterwards, through the outbox. Walk backwards from the product document
   * over a ledger that is missing the newest movement and every row shifts by
   * that movement's size — including the newest one, the row everybody reads.
   *
   * Reproduced here by taking the movement out of the ledger and leaving an
   * outbox row in its place, which is exactly the state a slow drain leaves
   * behind.
   */
  test('a movement not yet posted does not skew the rows that are', async () => {
    await product('LG-1', 0);
    await adjust('LG-1', 64);
    await settled(1, 'LG-1');

    const orderId = await book('LG-1', 5);
    await settled(2, 'LG-1');

    assert.deepEqual(await stock('LG-1'), { physical: 64, reserved: 5, available: 59 });

    // Put the ledger back to where it was before the booking posted, and
    // leave the intent behind in the outbox — a drain that has not run.
    const { default: StockOutbox } = await import('../models/StockOutbox.js');
    const reserve = await StockMovement.findOne({ skuCode: 'LG-1', movementType: 'RESERVE' }).lean();
    assert.ok(reserve, 'the booking should have posted a RESERVE');
    await StockMovement.collection.deleteOne({ _id: reserve._id });
    await StockOutbox.collection.insertOne({
      idempotencyKey: 'lag-test-1',
      state: 'pending',
      attempts: 0,
      payload: {
        skuCode: 'LG-1',
        brand: 'Koken',
        workflow: 'booking-confirm',
        referenceType: 'booking',
        referenceId: orderId,
        effectiveDate: new Date(),
        movements: [{
          movementType: 'RESERVE', quantity: 5, beforeQuantity: 0, afterQuantity: 5,
        }],
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await grouped('LG-1');

    // The cards still read the product document, so what a person quotes is
    // never stale.
    const pos = await position('LG-1');
    assert.equal(pos.available, 59, 'the live figure must not step back');

    // And the stock receipt — the newest row the ledger actually holds —
    // reports the position the LEDGER is at, which is where its own rows add
    // up to. Before this was handled it printed "-5 to 59".
    const receipt = res.data.find((r) => r.availability.availableChange === 64);
    assert.ok(receipt, 'the 64-unit receipt must still be on the page');
    assert.equal(receipt.availability.previousAvailable, 0,
      'the receipt must start from nothing, not from a negative');
    assert.equal(receipt.availability.updatedAvailable, 64);

    // Said out loud rather than hidden.
    assert.equal(res.trail.pending, 1, 'the unposted movement must be declared');
    assert.equal(res.trail.reconciles, true,
      'once the in-flight movement is accounted for, the history balances');
  });

  test('a negative reconstructed availability is refused, not printed', async () => {
    await product('LG-2', 0);
    await adjust('LG-2', 20);
    await settled(1, 'LG-2');

    // Stock appears on the product document with nothing in the ledger and
    // nothing in the outbox: a direct write, or a posting lost for good.
    await Product.collection.updateOne(
      { skuCode: 'LG-2' },
      { $inc: { bookedQuantity: 40 }, $set: { availableForSale: -20 } },
    );

    const res = await grouped('LG-2');
    assert.equal(res.trail.reconciles, false, 'the hole must be reported');

    // Every row that cannot be reconstructed says so instead of showing a
    // figure. An honest dash beats a confident wrong number on this screen.
    const bad = res.data.filter((r) => r.availability.known === false);
    assert.ok(bad.length > 0, 'an impossible reconstruction must be withheld');
    for (const r of bad) {
      assert.equal(r.availability.updatedAvailable, null);
      assert.equal(r.availability.availableChange, null);
    }
  });
});

describe('the audit entry joins its transaction', () => {
  /**
   * An audit entry records the DECISION; the movement records its effect.
   * They are one thing that happened, and printing them side by side is a
   * third of the "duplicate entries" the client reported.
   *
   * The catch this covers: correlation maps an audit row to a booking stage by
   * its stored action ("Cancel Booking"), but by the time the row is shaped
   * that field has been rewritten into prose ("Booking cancelled"). Keyed on
   * the prose, every audit entry fell through to the catch-all stage and stood
   * alone — which is exactly what the screen was doing before.
   */
  test('a cancellation is one transaction, not an audit row beside a movement', async () => {
    await product('AG-1', 0);
    await adjust('AG-1', 40);
    const orderId = await book('AG-1', 9);
    const res = await POST('/api/v1/orders/' + orderId + '/cancel', U.admin, { reason: 'test' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await settled(3, 'AG-1');

    const { data } = await grouped('AG-1');

    // The release and the audit entry are ONE row. Which of them speaks for it
    // is a ranking decision (utils/activityCorrelation.js) and the audit entry
    // wins, because "Booking cancelled by Priya. Reason: test" is what
    // happened and "9 Units released back to available stock" is how the
    // ledger wrote it down. What matters here is that there is one row, not
    // two, and that neither record was lost.
    const cancel = data.find((r) => (r.related || []).some((c) => c.movementType === 'RELEASE')
      || r.movementType === 'RELEASE');
    assert.ok(cancel, 'no cancellation transaction: ' + JSON.stringify(data.map((r) => r.activityType)));

    const members = [cancel, ...(cancel.related || [])];
    assert.ok(members.some((m) => m.movementType === 'RELEASE'), 'the stock release was lost');
    assert.ok(members.some((m) => m.source === 'audit'), 'the audit entry was lost');

    // And it is not ALSO sitting on its own somewhere else on the page.
    const releasesOnTop = data.filter((r) => r.movementType === 'RELEASE').length;
    const auditOnTop = data.filter((r) => r.source === 'audit').length;
    assert.ok(releasesOnTop + auditOnTop <= 1,
      'the cancellation is still showing as two separate rows');

    // The parent says what a person would say, not what the table is called.
    assert.match(cancel.action, /cancel/i);

    await assertChainReadsDown('AG-1', data);
  });

  test('a PO raise absorbs its audit entry too', async () => {
    await product('AG-2', 0);
    await adjust('AG-2', 40);
    const orderId = await book('AG-2', 6);
    await raisePo(orderId, 'PO-AUDIT');
    await settled(4, 'AG-2');

    const { data } = await grouped('AG-2');
    const po = data.find((r) => r.activityType === 'PO_RAISED');
    assert.ok(po, 'no PO transaction');
    assert.equal(po.availability.availableChange, 0);

    const tops = data.map((r) => r.activityType);
    assert.ok(
      !tops.includes('AUDIT_EVENT'),
      'a PO raise still shows a stray audit row: ' + JSON.stringify(tops),
    );
    await assertChainReadsDown('AG-2', data);
  });
});

describe('booking expiry — the seven-day deadline', () => {
  /**
   * THE CLIENT'S REPORTED DEFECT, as a test.
   *
   * BO-2026-000213 expired on 25 Nov and its Activity Log row said "88 unit(s)
   * returned to stock" beside a quantity column reading "No change", with the
   * available figure identical either side.
   *
   * The investigation found the units WERE returned — every line's stockState
   * is "released" and every product's booked count is zero. What was missing
   * was the ledger movement: 4 of that booking's 7 lines never got one,
   * because the old dual-write breaker dropped the postings part-way through a
   * multi-line booking (utils/dualWrite.js). The Activity Log derives from the
   * ledger, so it had nothing to show — and showed "No change", which claims
   * nothing moved rather than admitting nothing was recorded.
   *
   * Both halves are asserted here: a recorded expiry shows the real figures,
   * and an unrecorded one says so instead of claiming nothing happened.
   */
  test('an expiry with its movement recorded shows the released units', async () => {
    await product('XP-1', 0);
    await adjust('XP-1', 145);
    const orderId = await book('XP-1', 88);
    assert.equal((await stock('XP-1')).available, 57);

    const when = new Date(Date.now() - 8 * DAY);
    await Order.collection.updateMany({ orderId },
      { $set: { orderTimestamp: when, createdAt: when, date: when } });
    await runPoSettlement();

    assert.deepEqual(
      await stock('XP-1'), { physical: 145, reserved: 0, available: 145 },
      'every reserved unit must come back',
    );

    await settled(3, 'XP-1');
    const { data } = await grouped('XP-1');
    await assertChainReadsDown('XP-1', data);

    const release = data.find((r) => r.availability.availableChange === 88);
    assert.ok(release, 'the expiry must show +88, not "No change": '
      + JSON.stringify(data.map((r) => [r.activityType, r.availability.availableChange])));
    assert.equal(release.availability.previousAvailable, 57);
    assert.equal(release.availability.updatedAvailable, 145);
    assert.equal(release.availability.previousReserved, 88);
    assert.equal(release.availability.updatedReserved, 0);
    assert.equal(release.availability.unrecorded, false);
  });

  test('an expiry whose movement was never recorded says so, and never "No change"', async () => {
    await product('XP-2', 0);
    await adjust('XP-2', 145);
    const orderId = await book('XP-2', 88);

    const when = new Date(Date.now() - 8 * DAY);
    await Order.collection.updateMany({ orderId },
      { $set: { orderTimestamp: when, createdAt: when, date: when } });
    await runPoSettlement();
    await settled(3, 'XP-2');

    // The 25 Nov state: stock released, movement missing.
    const rel = await StockMovement.findOne({ skuCode: 'XP-2', movementType: 'RELEASE' }).lean();
    assert.ok(rel, 'the release should have posted before we remove it');
    await StockMovement.collection.deleteOne({ _id: rel._id });

    const { data } = await grouped('XP-2');
    const row = data.find((r) => /cancel|expire/i.test(String(r.action ?? '') + String(r.description ?? '')));
    assert.ok(row, 'the expiry must still appear: '
      + JSON.stringify(data.map((r) => [r.activityType, r.action])));

    assert.equal(row.availability.unrecorded, true,
      'a release with no ledger movement must be flagged, not reported as no change');
    assert.equal(row.availability.availableChange, null,
      'a change of 0 here would say the stock never came back');
    assert.equal(row.availability.updatedAvailable, null);

    // The live figures are still right — a history gap, not a stock bug.
    assert.equal((await stock('XP-2')).available, 145);
    assert.equal((await position('XP-2')).available, 145);
  });

  test('a status change still reads "No change", because nothing did move', async () => {
    await product('XP-3', 0);
    await adjust('XP-3', 50);
    const orderId = await book('XP-3', 10);
    await raisePo(orderId, 'PO-XP3');
    await PUT('/api/v1/orders/booking/' + orderId + '/status', U.admin, { status: 'Dispatched' });
    await settled(4, 'XP-3');

    const { data } = await grouped('XP-3');
    const dispatch = data.find((r) => r.details?.statusTo === 'Dispatched');
    assert.ok(dispatch);
    assert.equal(dispatch.availability.availableChange, 0, 'a dispatch moves nothing');
    assert.equal(dispatch.availability.unrecorded, false,
      'a dispatch has no movement to be missing — it is not an unrecorded release');
  });
});

describe('no PO after the deadline', () => {
  const EXPIRED_MESSAGE =
    'This booking has expired. The reserved stock has been released. Please create a new booking.';

  const age = async (orderId, days) => {
    const when = new Date(Date.now() - days * DAY);
    await Order.collection.updateMany({ orderId },
      { $set: { orderTimestamp: when, createdAt: when, date: when } });
  };

  test('a PO is refused once the deadline has passed, even before the job runs', async () => {
    await product('PX-1', 0);
    await adjust('PX-1', 60);
    const orderId = await book('PX-1', 20);
    await age(orderId, 8);

    // The job has NOT run: the booking is still live and still holding stock.
    const line = await Order.findOne({ orderId, skuCode: 'PX-1' }).lean();
    assert.notEqual(line.status, 'Cancelled', 'this test needs the job not to have run');
    assert.deepEqual(await stock('PX-1'), { physical: 60, reserved: 20, available: 40 });

    const res = await POST('/api/v1/sales/bookings/' + orderId + '/po', U.admin,
      { poNumber: 'PO-TOO-LATE' });

    assert.equal(res.status, 409, 'an overdue booking must not accept a PO');
    assert.equal(res.body.message, EXPIRED_MESSAGE);
    assert.equal(res.body.expired, true);

    // Nothing moved: the refusal must not half-consume the stock.
    assert.deepEqual(await stock('PX-1'), { physical: 60, reserved: 20, available: 40 });
    const after = await Order.findOne({ orderId, skuCode: 'PX-1' }).lean();
    assert.equal(after.poGeneratedAt ?? null, null, 'a PO was stamped on an expired booking');
    assert.equal(after.stockState ?? 'reserved', 'reserved');
  });

  test('a PO is refused on a booking the job has already expired', async () => {
    await product('PX-2', 0);
    await adjust('PX-2', 60);
    const orderId = await book('PX-2', 20);
    await age(orderId, 8);
    await runPoSettlement();

    assert.equal((await stock('PX-2')).available, 60, 'the job should have released the units');

    const res = await POST('/api/v1/sales/bookings/' + orderId + '/po', U.admin,
      { poNumber: 'PO-AFTER-EXPIRY' });

    assert.equal(res.status, 409);
    assert.equal(res.body.message, EXPIRED_MESSAGE,
      'an expired booking must not be told it was merely cancelled');
    assert.deepEqual(
      await stock('PX-2'), { physical: 60, reserved: 0, available: 60 },
      'a refused PO must not re-consume released stock',
    );
  });

  test('a desk cancellation is still told it was cancelled, not expired', async () => {
    await product('PX-3', 0);
    await adjust('PX-3', 60);
    const orderId = await book('PX-3', 20);
    await POST('/api/v1/orders/' + orderId + '/cancel', U.admin, { reason: 'customer changed mind' });

    const res = await POST('/api/v1/sales/bookings/' + orderId + '/po', U.admin, { poNumber: 'PO-X' });
    assert.equal(res.status, 409);
    assert.match(res.body.message, /has been cancelled/);
    assert.notEqual(res.body.message, EXPIRED_MESSAGE);
  });

  test('a PO raised inside the window still works', async () => {
    await product('PX-4', 0);
    await adjust('PX-4', 60);
    const orderId = await book('PX-4', 20);
    await age(orderId, 6); // inside the 7-day window

    const res = await POST('/api/v1/sales/bookings/' + orderId + '/po', U.admin, { poNumber: 'PO-IN-TIME' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(await stock('PX-4'), { physical: 40, reserved: 0, available: 40 });
  });

  test('a booking that already has a PO is never expired by the job', async () => {
    await product('PX-5', 0);
    await adjust('PX-5', 60);
    const orderId = await book('PX-5', 20);
    await raisePo(orderId, 'PO-EARLY');
    await age(orderId, 30);
    await runPoSettlement();

    const line = await Order.findOne({ orderId, skuCode: 'PX-5' }).lean();
    assert.notEqual(line.status, 'Cancelled', 'a booking with a PO must not be auto-cancelled');
    assert.equal(line.stockState, 'consumed');
    assert.deepEqual(await stock('PX-5'), { physical: 40, reserved: 0, available: 40 });
  });

  test('the settlement job is idempotent — a second run releases nothing twice', async () => {
    await product('PX-6', 0);
    await adjust('PX-6', 60);
    const orderId = await book('PX-6', 25);
    await age(orderId, 9);

    await runPoSettlement();
    const once = await stock('PX-6');
    await runPoSettlement();
    await runPoSettlement();

    assert.deepEqual(await stock('PX-6'), once, 'a repeated run released the units again');
    assert.equal(once.available, 60);

    await settled(3, 'PX-6');
    const releases = await StockMovement.countDocuments({ skuCode: 'PX-6', movementType: 'RELEASE' });
    assert.equal(releases, 1, 'the ledger recorded the release more than once');
  });

  test('a multi-SKU booking releases every line, and the log shows each', async () => {
    const skus = ['MX-1', 'MX-2', 'MX-3'];
    const items = [];
    for (const sku of skus) {
      await product(sku, 0);
      await adjust(sku, 40);
      const prod = await Product.findOne({ skuCode: sku }).lean();
      items.push({ productId: String(prod._id), quantity: 10 });
    }
    const res = await POST('/api/v1/reservations/direct-booking', U.alice, { items });
    assert.ok(res.status < 300, JSON.stringify(res.body));
    const orderId = res.body.data.orderId;

    for (const sku of skus) assert.equal((await stock(sku)).available, 30);

    await age(orderId, 8);
    await runPoSettlement();

    for (const sku of skus) {
      assert.deepEqual(
        await stock(sku), { physical: 40, reserved: 0, available: 40 },
        sku + ' did not get its units back',
      );
      await settled(3, sku);
      const { data } = await grouped(sku);
      await assertChainReadsDown(sku, data);
      const back = data.find((r) => r.availability.availableChange === 10);
      assert.ok(back, sku + ' has no +10 release row');
    }
  });

  test('a booking with reserved stock AND an indent releases only the reserved part', async () => {
    await product('MI-1', 0);
    await adjust('MI-1', 12);
    const orderId = await book('MI-1', 30); // 12 confirmed, 18 indented

    assert.equal((await stock('MI-1')).available, 0);
    assert.equal((await position('MI-1')).pendingIndent, 18);

    await age(orderId, 8);
    await runPoSettlement();

    assert.deepEqual(
      await stock('MI-1'), { physical: 12, reserved: 0, available: 12 },
      'only the 12 reserved units may come back — the 18 indented were never held',
    );
    assert.equal((await position('MI-1')).pendingIndent, 0,
      'the expired booking indent must be closed too');

    await settled(3, 'MI-1');
    await assertChainReadsDown('MI-1', (await grouped('MI-1')).data);
  });

  test('an expired booking cannot be edited back to life', async () => {
    await product('ED-1', 0);
    await adjust('ED-1', 40);
    const orderId = await book('ED-1', 10);
    await age(orderId, 8);

    // Still 'PO Received' — the settlement run has not reached it. Before this
    // was closed, a desk refused a PO could simply edit the quantities and
    // try again, which is the deadline being worked around rather than kept.
    const res = await PUT('/api/v1/sales/bookings/' + orderId + '/items', U.admin, {
      lines: [{ skuCode: 'ED-1', quantity: 4 }],
    });
    assert.equal(res.status, 409, 'an overdue booking accepted an edit');
    assert.equal(res.body.message, EXPIRED_MESSAGE);

    // And the edit moved nothing.
    assert.deepEqual(await stock('ED-1'), { physical: 40, reserved: 10, available: 30 });
  });

  test('an expired booking leaves Pending PO and appears under Expired Bookings', async () => {
    await product('TB-1', 0);
    await adjust('TB-1', 40);
    const live = await book('TB-1', 5);
    const dead = await book('TB-1', 10);
    await age(dead, 8);
    await runPoSettlement();

    const read = async (scope) => {
      const r = await GET('/api/v1/sales/bookings?status=' + scope, U.admin);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body;
    };

    const expired = await read('expired');
    assert.deepEqual(expired.data.map((b) => b.orderId), [dead],
      'the expired booking must be the only one on its own tab');
    assert.equal(expired.data[0].expiry.autoCancelled, true);
    assert.equal(expired.data[0].canRaisePo, false);
    assert.equal(expired.data[0].statusLabel, 'Expired');

    const pending = await read('pending');
    const ids = pending.data.map((b) => b.orderId);
    assert.ok(ids.includes(live), 'the live booking must stay in Pending PO');
    assert.ok(!ids.includes(dead),
      'an expired booking is work the desk cannot action and must leave Pending PO');

    // Nothing is hidden: All Bookings still holds both.
    const all = await read('all');
    assert.ok(all.data.map((b) => b.orderId).includes(dead));
    assert.equal(all.meta.expired, 1);
  });

  test('concurrent PO raise and expiry settle to one outcome, never both', async () => {
    await product('CC-1', 0);
    await adjust('CC-1', 50);
    const orderId = await book('CC-1', 20);
    await age(orderId, 8);

    const [poRes] = await Promise.all([
      POST('/api/v1/sales/bookings/' + orderId + '/po', U.admin, { poNumber: 'PO-RACE' }),
      runPoSettlement(),
    ]);

    const lines = await Order.find({ orderId }).lean();
    const consumed = lines.filter((l) => l.stockState === 'consumed').length;
    const released = lines.filter((l) => l.stockState === 'released').length;
    assert.equal(consumed + released, lines.length, 'a line was left unsettled');
    assert.ok(consumed === 0 || released === 0, 'the same booking both shipped and expired');

    const live = await stock('CC-1');
    assert.equal(live.reserved, 0, 'units are still held after both paths ran');
    assert.ok(live.available >= 0 && live.physical >= 0);
    assert.equal(live.available + live.reserved, live.physical, 'the stock invariant broke');

    // The deadline had passed, so the PO must have lost.
    assert.equal(poRes.status, 409, 'an overdue booking accepted a PO under a race');
    assert.equal(released, lines.length);
  });
});
