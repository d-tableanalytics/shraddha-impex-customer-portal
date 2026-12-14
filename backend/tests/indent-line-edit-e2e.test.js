/**
 * EDITING AND DELETING PENDING INDENT LINES, END TO END, THROUGH THE REAL APP.
 *
 * The client asked for the Sales Desk's booked-SKU controls — change the SKU,
 * change the quantity, delete the line — on Pending Indent lines too. The risk
 * in that request is entirely about inventory: a booked line HOLDS stock, an
 * indent line does not, and code that treats the second like the first mints
 * units out of nothing.
 *
 * So the assertion repeated after every single operation here is not that the
 * reservation changed. It is that NOTHING in inventory did:
 *
 *     availableForSale, bookedQuantity, totalAvailableQuantity  unchanged
 *     the Stock Ledger                                          no new rows
 *
 * alongside the booking identity the bifurcation module exists to keep:
 *
 *     Total Bookings = Allocated Against Bookings + Pending Indents
 *
 * read from the Sales Desk AND the customer's own portal, because the two
 * disagreeing is the defect that made this area worth testing.
 *
 * Nothing is stubbed but Socket.IO, email and the JWT check. Every booking is
 * made through `/reservations/direct-booking` and every edit through the new
 * routes.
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
      if (!user) return res.status(401).json({ success: false, message: 'Not authorized.' });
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
const { default: AuditLog } = await import('../models/AuditLog.js');
const { default: StockMovement } = await import('../models/StockMovement.js');
const { default: Location } = await import('../models/Location.js');
const { default: InventoryConfig } = await import('../models/InventoryConfig.js');
const { createProductModel } = await import('../models/Product.js');
const { seedBrands } = await import('../utils/brandRegistry.js');
const { INDENT_EDIT_ACTIONS } = await import('../modules/sales/indentEdit.service.js');

let server;
let U;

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
  email: `${role.replace(/\s/g, '').toLowerCase()}${++seq}@example.com`,
  password: 'x'.repeat(12),
  user: `${role} ${seq}`, company: `${role} Co ${seq}`, role, ...extra,
})).toObject();

const http = async (method, url, who, body) => {
  const headers = who ? { 'x-test-user': String(who._id) } : {};
  let payload;
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(`${server.url}${url}`, { method, headers, body: payload });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const GET = (url, who) => http('GET', url, who);
const POST = (url, who, body) => http('POST', url, who, body);
const PUT = (url, who, body) => http('PUT', url, who, body);
const PATCH = (url, who, body) => http('PATCH', url, who, body);
const DELETE = (url, who, body) => http('DELETE', url, who, body);

beforeEach(async () => {
  await clearCollections();
  await seedBrands();
  await Location.create({ code: 'MAIN', name: 'Main', isDefault: true, active: true });
  await InventoryConfig.create({
    /*
     * MANUAL assignment. The auto FIFO pass converts an indent the moment
     * stock can cover it, which is the opposite of what these tests need: an
     * OPEN indent line, with stock sitting available, to prove that editing it
     * still takes none of that stock.
     */
    scope: 'global', indentAssignmentMode: 'manual', effectiveFrom: new Date(0),
  });
  U = {
    admin: await mkUser('Admin'),
    sales: await mkUser('Sales'),
    customer: await mkUser('Customer', { brandAccess: { koken: true }, moq: 'SKIP' }),
    stranger: await mkUser('Customer', { brandAccess: { koken: true }, moq: 'SKIP' }),
  };
});

const Koken = () => createProductModel('Koken');

const product = (sku, units) => Koken().create({
  skuCode: sku, availableForSale: units, totalAvailableQuantity: units, bookedQuantity: 0,
});

const book = async (who, p, qty) => {
  const res = await POST('/api/v1/reservations/direct-booking', who, {
    items: [{ productId: String(p._id), quantity: qty }],
  });
  assert.ok(res.status < 300, `booking failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data.orderId || res.body.data.indentId.replace(/^PI-/, 'BO-');
};

/** The three inventory counters for a SKU, as the master holds them. */
const counters = async (sku) => {
  const p = await Koken().findOne({ skuCode: sku }).lean();
  if (!p) return null;
  return {
    availableForSale: p.availableForSale,
    bookedQuantity: p.bookedQuantity,
    totalAvailableQuantity: p.totalAvailableQuantity,
  };
};

/** Every SKU's counters plus the ledger row count: the whole inventory position. */
const inventorySnapshot = async (skus) => {
  const out = { ledgerRows: await StockMovement.countDocuments({}) };
  for (const sku of skus) out[sku] = await counters(sku);
  return out;
};

/**
 * The assertion this whole file is built around.
 *
 * Snapshots inventory, runs the operation, and proves nothing moved — not the
 * counters, and not the append-only ledger. A single new StockMovement row
 * fails this, which is what makes "no duplicate movements", "no phantom stock"
 * and "no incorrect stock release" testable rather than merely asserted in a
 * comment.
 */
const expectNoStockMovement = async (skus, label, operation) => {
  const before = await inventorySnapshot(skus);
  const result = await operation();
  const after = await inventorySnapshot(skus);
  assert.deepEqual(after, before, `${label} moved stock; it must not. `
    + `before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
  return result;
};

const deskBooking = async (orderId, who = U.admin) => {
  const res = await GET(`/api/v1/sales/bookings/${encodeURIComponent(orderId)}`, who);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data;
};

const customerSplit = async (who, orderId) => {
  const res = await GET('/api/v1/orders', who);
  assert.equal(res.status, 200);
  return res.body.data.find((r) => r.orderId === orderId)?.bifurcation ?? null;
};

/** The booking identity, checked on whichever shape it is handed. */
const identity = (split, where) => {
  assert.equal(
    split.allocatedQty + split.pendingIndentQty, split.totalBookedQty,
    `bifurcation identity broken ${where}: ${JSON.stringify(split)}`,
  );
};

/** Desk and customer portal must report the same split, and it must balance. */
const reconcile = async (orderId, expected = null) => {
  const desk = await deskBooking(orderId);
  const mine = await customerSplit(U.customer, orderId);
  identity(desk.totals, 'on the sales desk');
  if (mine) {
    identity(mine, 'on the customer portal');
    assert.equal(desk.totals.totalBookedQty, mine.totalBookedQty, 'portals disagree on total');
    assert.equal(desk.totals.allocatedQty, mine.allocatedQty, 'portals disagree on allocated');
    assert.equal(desk.totals.pendingIndentQty, mine.pendingIndentQty, 'portals disagree on indent');
  }
  if (expected) {
    assert.deepEqual(
      [desk.totals.totalBookedQty, desk.totals.allocatedQty, desk.totals.pendingIndentQty],
      expected,
      'desk split',
    );
  }
  return desk;
};

/** The booking's open indent lines, as the drawer receives them. */
const indentLines = async (orderId) => (await deskBooking(orderId)).indent?.lines ?? [];

const lineFor = async (orderId, sku) => {
  const line = (await indentLines(orderId)).find((l) => l.skuCode === sku);
  assert.ok(line, `no open indent line for ${sku}`);
  return line;
};

const editUrl = (orderId, reservationId) =>
  `/api/v1/sales/bookings/${encodeURIComponent(orderId)}/indents/${encodeURIComponent(reservationId)}`;

/** A booking of `qty` against `stock` on hand: `stock` confirmed, the rest on indent. */
const bookingWithIndent = async (sku, stock, qty) => {
  const p = await product(sku, stock);
  return { orderId: await book(U.customer, p, qty), product: p };
};

/** A two-line booking: SKU-A partly covered, SKU-Z not covered at all. */
const mixedBooking = async () => {
  const a = await product('SKU-A', 70);
  const z = await product('SKU-Z', 0);
  const res = await POST('/api/v1/reservations/direct-booking', U.customer, {
    items: [
      { productId: String(a._id), quantity: 100 },
      { productId: String(z._id), quantity: 40 },
    ],
  });
  assert.ok(res.status < 300, JSON.stringify(res.body));
  return res.body.data.orderId;
};

// ─────────────────────────────────────────────────────────────────────────────
describe('the fact the whole feature rests on: an open indent holds no stock', () => {
  test('a partial indent line is unallocated — only the confirmed half is booked', async () => {
    const { orderId } = await bookingWithIndent('SKU-A', 70, 100);

    assert.deepEqual(await counters('SKU-A'), {
      availableForSale: 0, bookedQuantity: 70, totalAvailableQuantity: 70,
    }, 'only the 70 that existed were booked; the 30 on indent hold nothing');

    await reconcile(orderId, [100, 70, 30]);
  });

  test('a standalone indent line books nothing at all', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);

    assert.deepEqual(await counters('SKU-Z'), {
      availableForSale: 0, bookedQuantity: 0, totalAvailableQuantity: 0,
    });
    const line = await lineFor(orderId, 'SKU-Z');
    assert.equal(line.standalone, true);
    assert.equal(await Order.countDocuments({ orderId, skuCode: 'SKU-Z' }), 0,
      'confirmation writes no order row when nothing was confirmed');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('quantity edits', () => {
  test('increasing a standalone indent takes no stock, even when stock is free', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    // Stock arrives; assignment is manual, so the line is still open.
    await Koken().updateOne({ skuCode: 'SKU-Z' },
      { $set: { availableForSale: 500, totalAvailableQuantity: 500 } });

    const line = await lineFor(orderId, 'SKU-Z');
    const res = await expectNoStockMovement(['SKU-Z'], 'raising an indent to 90', () =>
      PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 90 }));

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await lineFor(orderId, 'SKU-Z')).quantity, 90);
    assert.equal((await counters('SKU-Z')).availableForSale, 500,
      "demand went up; supply must be untouched — allocation is allocateToBooking's job");
  });

  test('decreasing a standalone indent releases nothing', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    await expectNoStockMovement(['SKU-Z'], 'reducing an indent to 10', () =>
      PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 10 }));

    assert.equal((await lineFor(orderId, 'SKU-Z')).quantity, 10);
  });

  test('editing a PARTIAL line moves the indent half and leaves the booked half alone', async () => {
    const { orderId } = await bookingWithIndent('SKU-A', 70, 100);
    const line = await lineFor(orderId, 'SKU-A');

    await expectNoStockMovement(['SKU-A'], 'editing a partial indent to 50', () =>
      PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 50 }));

    // 70 confirmed (untouched) + 50 on indent = 120.
    await reconcile(orderId, [120, 70, 50]);
    assert.deepEqual(await counters('SKU-A'), {
      availableForSale: 0, bookedQuantity: 70, totalAvailableQuantity: 70,
    });
  });

  /**
   * THE REASON `syncPendingQty` EXISTS.
   *
   * A partial line's quantity lives twice: live on the reservation, and frozen
   * on `Order.pendingQty`. Readers take the reservation, so a stale mirror is
   * invisible on screen — until `runUpdateItems` reads it as
   * `oldTotal = confirmedQty + pendingQty` and computes the next booked-line
   * edit's stock delta from a number the customer never asked for.
   */
  test('the order row mirror follows the reservation', async () => {
    const { orderId } = await bookingWithIndent('SKU-A', 70, 100);
    assert.equal((await Order.findOne({ orderId, skuCode: 'SKU-A' }).lean()).pendingQty, 30);

    const line = await lineFor(orderId, 'SKU-A');
    await PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 55 });

    assert.equal(
      (await Order.findOne({ orderId, skuCode: 'SKU-A' }).lean()).pendingQty, 55,
      'Order.pendingQty must track the reservation, or the next booked-line edit miscomputes',
    );
  });

  test('and the following booked-line edit computes its delta from the synced total', async () => {
    const { orderId } = await bookingWithIndent('SKU-A', 70, 100);
    const line = await lineFor(orderId, 'SKU-A');
    await PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 10 });
    // The line now totals 70 confirmed + 10 indent = 80.
    await reconcile(orderId, [80, 70, 10]);

    const row = await Order.findOne({ orderId, skuCode: 'SKU-A' }).lean();
    const before = await inventorySnapshot(['SKU-A']);
    const res = await PUT(`/api/v1/sales/bookings/${encodeURIComponent(orderId)}/items`, U.admin, {
      lines: [{ id: String(row._id), skuCode: 'SKU-A', quantity: 80 }],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    /*
     * Setting the TOTAL to the total the line already holds is a no-op — but
     * only if the mirror was in step. On a stale mirror (30) the desk's 80
     * would read as a change from 100 and release 20 units that are not there.
     */
    assert.deepEqual(await inventorySnapshot(['SKU-A']), before,
      'a no-op booked-line save must not move stock');
    await reconcile(orderId, [80, 70, 10]);
  });

  test('zero is refused and points at delete', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    const res = await PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 0 });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /Delete the line/);
    assert.equal((await lineFor(orderId, 'SKU-Z')).quantity, 40, 'refusal must change nothing');
  });

  test('a fractional, negative or non-numeric quantity is refused', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    for (const quantity of [-5, 2.5, 'ten']) {
      const res = await PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity });
      assert.equal(res.status, 400, `quantity ${quantity} should be refused`);
    }
    assert.equal((await lineFor(orderId, 'SKU-Z')).quantity, 40);
  });

  test('an empty request body is refused rather than silently doing nothing', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    const res = await PATCH(editUrl(orderId, line.reservationId), U.admin, {});
    assert.equal(res.status, 400);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('SKU replacement', () => {
  test('swapping to a SKU with FULL stock still books nothing', async () => {
    const p = await product('SKU-Z', 0);
    await product('SKU-RICH', 1000);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    const res = await expectNoStockMovement(['SKU-Z', 'SKU-RICH'], 'swapping onto a stocked SKU', () =>
      PATCH(editUrl(orderId, line.reservationId), U.admin, { skuCode: 'SKU-RICH' }));

    assert.equal(res.status, 200, JSON.stringify(res.body));
    const after = await indentLines(orderId);
    assert.equal(after.length, 1);
    assert.equal(after[0].skuCode, 'SKU-RICH');
    assert.equal(after[0].quantity, 40, 'the quantity rides along with the swap');
    assert.equal((await counters('SKU-RICH')).availableForSale, 1000,
      'a SKU swap on an indent is a change of demand, not an allocation');
    assert.equal(await Order.countDocuments({ orderId, skuCode: 'SKU-RICH' }), 0,
      'no order row is invented for the replacement');
  });

  test('swapping to a SKU with ZERO stock is equally inert', async () => {
    const p = await product('SKU-Z', 0);
    await product('SKU-EMPTY', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    await expectNoStockMovement(['SKU-Z', 'SKU-EMPTY'], 'swapping onto an empty SKU', () =>
      PATCH(editUrl(orderId, line.reservationId), U.admin, { skuCode: 'SKU-EMPTY' }));

    assert.equal((await indentLines(orderId))[0].skuCode, 'SKU-EMPTY');
  });

  test('swapping to a PARTIALLY stocked SKU is inert too', async () => {
    const p = await product('SKU-Z', 0);
    await product('SKU-SOME', 12);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    await expectNoStockMovement(['SKU-Z', 'SKU-SOME'], 'swapping onto a partly stocked SKU', () =>
      PATCH(editUrl(orderId, line.reservationId), U.admin, { skuCode: 'SKU-SOME' }));

    const after = await indentLines(orderId);
    assert.deepEqual([after[0].skuCode, after[0].quantity], ['SKU-SOME', 40],
      'the whole 40 stays on indent — 12 units of stock do not part-fill it here');
  });

  test('SKU and quantity can change in one request', async () => {
    const p = await product('SKU-Z', 0);
    await product('SKU-NEW', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    await expectNoStockMovement(['SKU-Z', 'SKU-NEW'], 'swapping SKU and quantity together', () =>
      PATCH(editUrl(orderId, line.reservationId), U.admin, { skuCode: 'SKU-NEW', quantity: 15 }));

    const after = await indentLines(orderId);
    assert.deepEqual([after[0].skuCode, after[0].quantity], ['SKU-NEW', 15]);
  });

  test('the replacement SKU keeps the line a single reservation', async () => {
    const p = await product('SKU-Z', 0);
    await product('SKU-NEW', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');
    await PATCH(editUrl(orderId, line.reservationId), U.admin, { skuCode: 'SKU-NEW' });

    const open = await Reservation.find({
      indentNumber: orderId.replace(/^BO-/, 'PI-'),
      status: { $in: ['Pending', 'Partially Confirmed'] },
    }).lean();
    assert.equal(open.length, 1, 'a swap edits the line in place; it does not raise a second one');
    assert.equal(open[0].reservationId, line.reservationId, 'and it keeps its identity');
  });

  /**
   * ONE RESERVATION PER SKU PER INDENT, which is what `setIndentShortfall`
   * assumes: its filter is (customer, sku, indentNumber) and it SETS what it
   * finds. Two open rows for one SKU would make the next booked-line edit
   * overwrite one with the other's number.
   */
  test('swapping onto a SKU the indent already carries is refused', async () => {
    const orderId = await mixedBooking();
    await reconcile(orderId, [140, 70, 70]);

    const zLine = await lineFor(orderId, 'SKU-Z');
    const swap = await expectNoStockMovement(['SKU-A', 'SKU-Z'], 'a colliding swap', () =>
      PATCH(editUrl(orderId, zLine.reservationId), U.admin, { skuCode: 'SKU-A' }));

    assert.equal(swap.status, 409);
    assert.match(swap.body.message, /already on this indent/);

    const open = await Reservation.countDocuments({
      indentNumber: orderId.replace(/^BO-/, 'PI-'),
      status: { $in: ['Pending', 'Partially Confirmed'] },
    });
    assert.equal(open, 2, 'the refusal must leave both lines exactly as they were');
    await reconcile(orderId, [140, 70, 70]);
  });

  test('an unknown SKU is refused and changes nothing', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    const res = await PATCH(editUrl(orderId, line.reservationId), U.admin, { skuCode: 'NOPE-1' });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /not found/);
    assert.equal((await lineFor(orderId, 'SKU-Z')).quantity, 40);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('deletion', () => {
  /** The requirement, stated as a test. */
  test('deleting an unallocated indent does NOT increase available inventory', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    await Koken().updateOne({ skuCode: 'SKU-Z' },
      { $set: { availableForSale: 12, totalAvailableQuantity: 12 } });
    const line = await lineFor(orderId, 'SKU-Z');

    const res = await expectNoStockMovement(['SKU-Z'], 'deleting a standalone indent', () =>
      DELETE(editUrl(orderId, line.reservationId), U.admin, { reason: 'Customer withdrew' }));

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await counters('SKU-Z')).availableForSale, 12,
      'the indent held nothing, so there was nothing to give back');
    assert.equal(
      await Reservation.countDocuments({
        indentNumber: orderId.replace(/^BO-/, 'PI-'),
        status: { $in: ['Pending', 'Partially Confirmed'] },
      }),
      0,
      'the line is gone from the open indent',
    );
  });

  /**
   * WITHDRAWING THE LAST LINE OF A STANDALONE BOOKING LEAVES A CANCELLED
   * BOOKING ON THE RECORD — VISIBLE, AND INERT.
   *
   * This test asserted the opposite until 2026-12-14: that the booking 404'd.
   * That WAS the behaviour, and the reasoning behind it was sound as far as it
   * went — a standalone booking has no Order rows at all, so it is composed
   * entirely from the reservations under its PI- number, and reading only OPEN
   * reservations meant withdrawing the last line left nothing to compose.
   *
   * The business requirement is now explicit and it is the other way round: a
   * cancelled booking must stay reachable for reference and audit. A record
   * that disappears is one nobody can answer a question about, and "it 404s"
   * is not an answer a customer asking what happened to their indent can use.
   *
   * SO THE 404 IS GONE — BUT NOT BY TRADING IT FOR A 200. Visibility is the
   * cheap half of the requirement; the expensive half is that the thing now
   * visible must be completely inert. Everything below this line checks that
   * half, in the order the requirement states it:
   *
   *   visible            200, and it carries its own quantities
   *   cancelled          status, statusLabel and poStatus all say so
   *   no reservation     the line is Cancelled; nothing is held
   *   no stock moved     counters and the ledger are untouched by ANY of it,
   *                      including by the act of looking
   *   not active demand  absent from the indent queue, from Pending PO, and
   *                      from the standalone-indent count
   *   not active qty     pendingIndentQty 0 — the ask survives as bookedQtyEver
   *   read-only          every mutating route refuses it: amend, indent edit,
   *                      indent delete, PO, picklist, dispatch
   *
   * The reservation, its reason and the Activity Log row are asserted at the
   * end, as they always were.
   */
  test('a fully cancelled standalone booking stays visible, cancelled and read-only', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const indentNumber = orderId.replace(/^BO-/, 'PI-');
    const line = await lineFor(orderId, 'SKU-Z');

    // Stock arrives AFTER the booking, so the indent is still open and there is
    // something on the shelf for a mistaken release to inflate.
    await Koken().updateOne({ skuCode: 'SKU-Z' },
      { $set: { availableForSale: 12, totalAvailableQuantity: 12 } });

    const withdrawn = await DELETE(editUrl(orderId, line.reservationId), U.admin,
      { reason: 'Customer withdrew' });
    assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.body));

    // ── VISIBLE, and looking at it changes nothing ──────────────────────────
    const res = await expectNoStockMovement(['SKU-Z'], 'opening a cancelled booking', () =>
      GET(`/api/v1/sales/bookings/${encodeURIComponent(orderId)}`, U.admin));
    assert.equal(res.status, 200,
      `a cancelled standalone booking must stay readable: ${JSON.stringify(res.body)}`);
    const booking = res.body.data;
    assert.equal(booking.orderId, orderId);
    assert.equal(booking.standaloneIndent, true, 'it never had order rows and still has none');

    // ── CANCELLED, and labelled so everywhere the desk reads ────────────────
    assert.equal(booking.status, 'Cancelled');
    assert.equal(booking.statusLabel, 'Cancelled');
    assert.equal(booking.poStatus, 'Cancelled',
      'the four-word PO status every screen shares must say Cancelled, not PO Pending');
    assert.equal(booking.canRaisePo, false);
    assert.equal(booking.locked, false, 'no PO was ever raised against it');

    // ── NO OUTSTANDING RESERVATION, NO HELD STOCK ───────────────────────────
    assert.deepEqual(
      await counters('SKU-Z'),
      { availableForSale: 12, bookedQuantity: 0, totalAvailableQuantity: 12 },
      'an indent held nothing, so cancelling it gave nothing back and took nothing',
    );
    assert.equal(
      await Reservation.countDocuments({
        indentNumber, status: { $in: ['Pending', 'Partially Confirmed'] },
      }),
      0,
      'nothing on this booking is still outstanding',
    );
    assert.equal(await Order.countDocuments({ orderId }), 0,
      'cancelling must not have minted order rows');

    // ── NOT ACTIVE PROCUREMENT DEMAND ───────────────────────────────────────
    const queue = await GET('/api/v1/reservations/pending', U.admin);
    assert.equal(queue.status, 200, JSON.stringify(queue.body));
    assert.equal(
      (queue.body.data ?? []).filter((r) => r.indentNumber === indentNumber).length,
      0,
      'a cancelled line must not sit in the indent queue the desk buys against',
    );

    const desk = await GET('/api/v1/sales/bookings', U.admin);
    assert.equal(desk.status, 200, JSON.stringify(desk.body));
    assert.ok(
      desk.body.data.some((b) => b.orderId === orderId),
      'it must still be listed — All Bookings is the reference view',
    );
    assert.equal(desk.body.meta.pendingPo, 0, 'it is not work the desk has to do');
    assert.equal(desk.body.meta.standaloneIndents, 0,
      'it is not a request anybody is waiting on');
    const pendingTab = await GET('/api/v1/sales/bookings?status=pending', U.admin);
    assert.equal(
      pendingTab.body.data.filter((b) => b.orderId === orderId).length, 0,
      'and it must not appear on the Pending PO tab',
    );

    // ── NOT ACTIVE BOOKED OR INDENT QUANTITY ────────────────────────────────
    assert.equal(booking.totals.pendingIndentQty, 0,
      'cancelled units are nobody\'s outstanding indent');
    assert.equal(booking.totals.allocatedQty, 0, 'it never held stock to allocate');
    assert.equal(booking.totals.totalBookedQty, 0, 'nothing is still on order');
    identity(booking.totals, 'on a cancelled standalone booking');
    assert.equal(booking.totals.bookedQtyEver, 40,
      'but what the customer originally asked for is still on the record');
    assert.equal((booking.indent?.lines ?? []).length, 0,
      'the drawer is handed no editable indent lines');

    // ── READ-ONLY: every mutating route refuses, and none of them moves stock ─
    const refusals = await expectNoStockMovement(['SKU-Z'], 'operating a cancelled booking', async () => ({
      addSku: await PUT(`/api/v1/sales/bookings/${orderId}/items`, U.admin,
        { lines: [{ skuCode: 'SKU-Z', quantity: 5 }] }),
      editIndent: await PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 10 }),
      deleteIndent: await DELETE(editUrl(orderId, line.reservationId), U.admin,
        { reason: 'again' }),
      raisePo: await POST(`/api/v1/sales/bookings/${orderId}/po`, U.admin,
        { poNumber: '7000099999' }),
      picklist: await GET(`/api/v1/sales/bookings/${orderId}/picklist`, U.admin),
      dispatch: await PUT(`/api/v1/orders/booking/${orderId}/status`, U.admin,
        { status: 'Dispatched' }),
    }));
    for (const [what, reply] of Object.entries(refusals)) {
      assert.ok(reply.status >= 400,
        `${what} must be refused on a cancelled booking, got ${reply.status} `
        + JSON.stringify(reply.body));
    }
    // The amend and PO paths name the reason rather than merely failing.
    assert.equal(refusals.addSku.status, 409);
    assert.equal(refusals.raisePo.status, 409);
    assert.match(refusals.editIndent.body.message, /no longer be edited/i);
    assert.match(refusals.deleteIndent.body.message, /no longer be edited/i);

    // Nothing the refusals touched changed state.
    assert.equal(await Order.countDocuments({ orderId }), 0, 'still no order rows');
    assert.equal(
      await Reservation.countDocuments({
        indentNumber, status: { $in: ['Pending', 'Partially Confirmed'] },
      }),
      0,
      'and nothing was reopened',
    );

    // ── AND THE RECORD OF IT SURVIVES, exactly as before ────────────────────
    const row = await Reservation.findOne({ reservationId: line.reservationId }).lean();
    assert.equal(row.status, 'Cancelled');
    assert.equal(row.quantity, 40);
    const audit = await AuditLog.findOne({
      action: INDENT_EDIT_ACTIONS.deleted, 'meta.orderId': orderId,
    }).lean();
    assert.ok(audit, 'the withdrawal is still on the record under the booking id');
  });

  test('deleting a PARTIAL line leaves the booked half intact', async () => {
    const { orderId } = await bookingWithIndent('SKU-A', 70, 100);
    const line = await lineFor(orderId, 'SKU-A');

    await expectNoStockMovement(['SKU-A'], 'deleting a partial indent', () =>
      DELETE(editUrl(orderId, line.reservationId), U.admin));

    await reconcile(orderId, [70, 70, 0]);
    assert.deepEqual(await counters('SKU-A'), {
      availableForSale: 0, bookedQuantity: 70, totalAvailableQuantity: 70,
    }, 'the 70 confirmed units stay booked; only the demand for the other 30 went away');
    assert.equal((await Order.findOne({ orderId, skuCode: 'SKU-A' }).lean()).pendingQty, 0);
  });

  test('the line is closed, not erased', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');
    await DELETE(editUrl(orderId, line.reservationId), U.admin, { reason: 'Duplicate request' });

    const row = await Reservation.findOne({ reservationId: line.reservationId }).lean();
    assert.ok(row, 'the reservation must survive for the reports and reconciliation scripts');
    assert.equal(row.status, 'Cancelled');
    assert.equal(row.quantity, 40, 'the quantity is preserved as the record of what was withdrawn');
    assert.equal(row.cancellationReason, 'Duplicate request');
    assert.ok(row.cancelledAt instanceof Date);
  });

  test('a line already deleted cannot be deleted or edited again', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');
    await DELETE(editUrl(orderId, line.reservationId), U.admin);

    const again = await DELETE(editUrl(orderId, line.reservationId), U.admin);
    assert.equal(again.status, 409);
    const edit = await PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 5 });
    assert.equal(edit.status, 409);
  });

  test('deleting every indent line of a standalone booking leaves inventory alone', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    await expectNoStockMovement(['SKU-Z'], 'emptying a standalone booking', () =>
      DELETE(editUrl(orderId, line.reservationId), U.admin));

    assert.deepEqual(await counters('SKU-Z'), {
      availableForSale: 0, bookedQuantity: 0, totalAvailableQuantity: 0,
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('scope, permissions and the PO', () => {
  test('a reservation from another booking cannot be reached through this booking id', async () => {
    const p1 = await product('SKU-Z', 0);
    const mine = await book(U.customer, p1, 40);
    const p2 = await product('SKU-Y', 0);
    const theirs = await book(U.stranger, p2, 25);
    const theirLine = await lineFor(theirs, 'SKU-Y');

    const res = await PATCH(editUrl(mine, theirLine.reservationId), U.admin, { quantity: 1 });
    assert.equal(res.status, 404, 'the booking id in the URL must own the reservation');
    assert.equal((await lineFor(theirs, 'SKU-Y')).quantity, 25);
  });

  test('a customer cannot edit or delete an indent line, even their own', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    const edit = await PATCH(editUrl(orderId, line.reservationId), U.customer, { quantity: 5 });
    assert.equal(edit.status, 403);
    const del = await DELETE(editUrl(orderId, line.reservationId), U.customer);
    assert.equal(del.status, 403);
    assert.equal((await lineFor(orderId, 'SKU-Z')).quantity, 40);
  });

  test('Sales may edit an indent', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    const res = await PATCH(editUrl(orderId, line.reservationId), U.sales, { quantity: 20 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await lineFor(orderId, 'SKU-Z')).quantity, 20);
  });

  /**
   * The deliberate divergence from every other amendment route. The indent is
   * what the PO could NOT cover and stays open across the raise, so locking it
   * would freeze most of the indents in the system permanently.
   */
  test('the PO lock does not freeze the indent', async () => {
    const { orderId } = await bookingWithIndent('SKU-A', 70, 100);
    const po = await POST(`/api/v1/sales/bookings/${encodeURIComponent(orderId)}/po`, U.admin, {});
    assert.ok(po.status < 300, `PO failed: ${JSON.stringify(po.body)}`);

    const line = await lineFor(orderId, 'SKU-A');
    const res = await expectNoStockMovement(['SKU-A'], 'editing an indent after the PO', () =>
      PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 12 }));

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await lineFor(orderId, 'SKU-A')).quantity, 12);
  });

  test('a withdrawn indent after the PO does not release the PO-consumed stock', async () => {
    const { orderId } = await bookingWithIndent('SKU-A', 70, 100);
    const po = await POST(`/api/v1/sales/bookings/${encodeURIComponent(orderId)}/po`, U.admin, {});
    assert.ok(po.status < 300, JSON.stringify(po.body));

    const line = await lineFor(orderId, 'SKU-A');
    await expectNoStockMovement(['SKU-A'], 'withdrawing an indent after the PO', () =>
      DELETE(editUrl(orderId, line.reservationId), U.admin));

    assert.equal((await indentLines(orderId)).length, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('concurrency and failed transactions', () => {
  /**
   * `claimIndentQuantity` decrements the same document when stock is inwarded
   * or assigned. An edit must SET an absolute quantity against the state it
   * actually finds, never add to a figure read before the decrement — which
   * would resurrect units already booked onto an order row.
   */
  test('an edit after an allocation sets an absolute quantity, it does not stack', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    // The allocation path's effect on the reservation, applied directly.
    await Reservation.updateOne(
      { reservationId: line.reservationId },
      { $inc: { quantity: -10 }, $set: { status: 'Partially Confirmed' } },
    );
    assert.equal((await lineFor(orderId, 'SKU-Z')).quantity, 30);

    const res = await PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 55 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await lineFor(orderId, 'SKU-Z')).quantity, 55,
      'the typed number is the answer — not 55 added to anything');
  });

  test('a Partially Confirmed line is editable, not frozen', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');
    await Reservation.updateOne(
      { reservationId: line.reservationId },
      { $set: { status: 'Partially Confirmed' } },
    );

    const res = await PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 7 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });

  test('two simultaneous edits of the same line: one answer survives, never their sum', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');
    const url = editUrl(orderId, line.reservationId);

    const [a, b] = await Promise.all([
      PATCH(url, U.admin, { quantity: 10 }),
      PATCH(url, U.sales, { quantity: 90 }),
    ]);

    assert.ok([a.status, b.status].includes(200), `at least one must succeed, got ${a.status}/${b.status}`);
    const final = (await lineFor(orderId, 'SKU-Z')).quantity;
    assert.ok([10, 90].includes(final), `the surviving quantity must be one of the two, got ${final}`);
    assert.notEqual(final, 100, 'nothing is ever stacked');
  });

  test('a simultaneous edit and delete leave the line in one state, not half of each', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');
    const url = editUrl(orderId, line.reservationId);
    const before = await inventorySnapshot(['SKU-Z']);

    await Promise.all([
      PATCH(url, U.admin, { quantity: 10 }),
      DELETE(url, U.sales),
    ]);

    const row = await Reservation.findOne({ reservationId: line.reservationId }).lean();
    assert.ok(['Pending', 'Cancelled'].includes(row.status));
    assert.deepEqual(await inventorySnapshot(['SKU-Z']), before, 'and inventory is untouched either way');
  });

  test('a refused edit leaves no audit row claiming it happened', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');

    const query = { action: { $in: Object.values(INDENT_EDIT_ACTIONS) } };
    const before = await AuditLog.countDocuments(query);
    const res = await PATCH(editUrl(orderId, line.reservationId), U.admin, { skuCode: 'GHOST-SKU' });
    assert.equal(res.status, 400);

    assert.equal(await AuditLog.countDocuments(query), before,
      'a rolled-back edit must leave no trail');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the Activity Log', () => {
  test('a quantity edit records before, after, balances, booking and actor', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');
    await PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 90 });

    const entry = await AuditLog.findOne({ action: INDENT_EDIT_ACTIONS.quantity }).lean();
    assert.ok(entry, 'no audit row written');
    assert.equal(String(entry.user), String(U.admin._id), 'performed-by');
    assert.ok(entry.createdAt instanceof Date, 'timestamp');
    assert.equal(entry.meta.orderId, orderId, 'booking reference');
    assert.equal(entry.meta.indentNumber, orderId.replace(/^BO-/, 'PI-'));
    assert.equal(entry.meta.reservationId, line.reservationId);
    assert.deepEqual([entry.meta.fromQty, entry.meta.toQty], [40, 90]);
    assert.equal(entry.meta.stockMovement, 'none');
    assert.ok(entry.meta.balances?.to, 'the inventory position is recorded as context');
  });

  test('a SKU replacement is findable under BOTH codes', async () => {
    const p = await product('SKU-Z', 0);
    await product('SKU-NEW', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');
    await PATCH(editUrl(orderId, line.reservationId), U.admin, { skuCode: 'SKU-NEW', quantity: 15 });

    const entry = await AuditLog.findOne({ action: INDENT_EDIT_ACTIONS.sku }).lean();
    assert.ok(entry);
    assert.deepEqual([entry.meta.fromSku, entry.meta.toSku], ['SKU-Z', 'SKU-NEW']);
    assert.deepEqual([...entry.meta.skuCodes].sort(), ['SKU-NEW', 'SKU-Z']);
    for (const sku of ['SKU-Z', 'SKU-NEW']) {
      const found = await AuditLog.findOne({
        action: INDENT_EDIT_ACTIONS.sku, 'meta.skuCodes': sku,
      }).lean();
      assert.ok(found, `the replacement must be traceable under ${sku}`);
    }
    assert.ok(entry.meta.balances.from && entry.meta.balances.to, "both SKUs' balances are recorded");
  });

  test('a deletion records the withdrawn quantity and the reason', async () => {
    const p = await product('SKU-Z', 0);
    const orderId = await book(U.customer, p, 40);
    const line = await lineFor(orderId, 'SKU-Z');
    await DELETE(editUrl(orderId, line.reservationId), U.admin, { reason: 'Customer withdrew' });

    const entry = await AuditLog.findOne({ action: INDENT_EDIT_ACTIONS.deleted }).lean();
    assert.ok(entry);
    assert.deepEqual([entry.meta.fromQty, entry.meta.toQty], [40, 0]);
    assert.equal(entry.meta.reason, 'Customer withdrew');
    assert.equal(entry.meta.stockMovement, 'none');
    assert.match(entry.remarks, /No stock released/);
  });

  test('every edit reaches the booking history timeline', async () => {
    const p = await product('SKU-Z', 0);
    await product('SKU-NEW', 0);
    const orderId = await book(U.customer, p, 40);

    let line = await lineFor(orderId, 'SKU-Z');
    await PATCH(editUrl(orderId, line.reservationId), U.admin, { quantity: 90 });
    line = await lineFor(orderId, 'SKU-Z');
    await PATCH(editUrl(orderId, line.reservationId), U.admin, { skuCode: 'SKU-NEW' });
    line = await lineFor(orderId, 'SKU-NEW');
    await DELETE(editUrl(orderId, line.reservationId), U.admin);

    const res = await GET(`/api/v1/sales/bookings/${encodeURIComponent(orderId)}/history`, U.admin);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    // readBookingHistory returns { booking, lines, indents, events }.
    const titles = (res.body.data?.events ?? []).map((e) => e.title);
    for (const expected of ['Indent quantity edited', 'Indent SKU replaced', 'Indent line withdrawn']) {
      assert.ok(titles.includes(expected), `history is missing "${expected}": ${JSON.stringify(titles)}`);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('full reconciliation after a run of edits', () => {
  /**
   * The brief's closing requirement: reconcile actual inventory against the
   * ledger, the booking records, the Pending Indents and the Activity Log
   * after a realistic sequence of desk corrections.
   */
  test('inventory, ledger, booking, indent and audit all agree at the end', async () => {
    await product('SKU-NEW', 500);
    const orderId = await mixedBooking();
    await reconcile(orderId, [140, 70, 70]);

    const opening = await inventorySnapshot(['SKU-A', 'SKU-Z', 'SKU-NEW']);

    // A run of indent edits: raise, lower, re-code, then trim the partial line.
    let zLine = await lineFor(orderId, 'SKU-Z');
    await PATCH(editUrl(orderId, zLine.reservationId), U.admin, { quantity: 60 });
    zLine = await lineFor(orderId, 'SKU-Z');
    await PATCH(editUrl(orderId, zLine.reservationId), U.admin, { quantity: 25 });
    zLine = await lineFor(orderId, 'SKU-Z');
    await PATCH(editUrl(orderId, zLine.reservationId), U.admin, { skuCode: 'SKU-NEW' });

    const aLine = await lineFor(orderId, 'SKU-A');
    await PATCH(editUrl(orderId, aLine.reservationId), U.admin, { quantity: 5 });

    // SKU-A: 70 confirmed + 5 indent = 75. SKU-NEW: 25, all indent. Total 100.
    await reconcile(orderId, [100, 70, 30]);

    assert.deepEqual(await inventorySnapshot(['SKU-A', 'SKU-Z', 'SKU-NEW']), opening,
      'four indent edits moved inventory or wrote a ledger row; neither is allowed');

    // The indent itself.
    const lines = await indentLines(orderId);
    assert.deepEqual(
      lines.map((l) => [l.skuCode, l.quantity]).sort(),
      [['SKU-A', 5], ['SKU-NEW', 25]],
    );

    // The order row mirrors.
    assert.equal((await Order.findOne({ orderId, skuCode: 'SKU-A' }).lean()).pendingQty, 5);
    assert.equal(await Order.countDocuments({ orderId, skuCode: 'SKU-NEW' }), 0,
      'SKU-NEW is standalone — it has no order row and must not have gained one');
    assert.equal(await Order.countDocuments({ orderId, skuCode: 'SKU-Z' }), 0);

    // Withdraw the standalone line, and check everything once more.
    const newLine = await lineFor(orderId, 'SKU-NEW');
    await DELETE(editUrl(orderId, newLine.reservationId), U.admin);
    await reconcile(orderId, [75, 70, 5]);
    assert.deepEqual(await inventorySnapshot(['SKU-A', 'SKU-Z', 'SKU-NEW']), opening);

    // And the Activity Log accounts for every one of the five operations.
    const audits = await AuditLog.find({
      action: { $in: Object.values(INDENT_EDIT_ACTIONS) }, 'meta.orderId': orderId,
    }).lean();
    assert.equal(audits.length, 5, 'one audit row per operation, no more and no fewer');
    assert.ok(audits.every((e) => e.meta.stockMovement === 'none'));
  });

  test('existing booked-line editing is unaffected', async () => {
    const { orderId } = await bookingWithIndent('SKU-A', 70, 100);
    await product('SKU-B', 200);
    const row = await Order.findOne({ orderId, skuCode: 'SKU-A' }).lean();

    // The booked-line path still reserves exactly as before.
    const res = await PUT(`/api/v1/sales/bookings/${encodeURIComponent(orderId)}/items`, U.admin, {
      lines: [
        { id: String(row._id), skuCode: 'SKU-A', quantity: 100 },
        { skuCode: 'SKU-B', quantity: 30 },
      ],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(await counters('SKU-B'), {
      availableForSale: 170, bookedQuantity: 30, totalAvailableQuantity: 200,
    }, 'adding a booked line must still move stock');
    await reconcile(orderId);
  });
});
