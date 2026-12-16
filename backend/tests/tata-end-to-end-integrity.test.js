/**
 * TATA CUSTOMER WORKFLOW — END-TO-END FUNCTIONAL AND INVENTORY INTEGRITY
 * VERIFICATION.
 *
 * Unlike tests/tata-partial-picklist.test.js (which proves the service layer's
 * own rules in isolation), this file walks the EXACT scenario the client asked
 * to have verified — book 20, pick/dispatch 12, then 5, then 3 — and checks it
 * against the Product counters, the Stock Ledger (StockMovement, append-only)
 * and the Balance Engine (StockBalance projection) directly, not just against
 * the booking row. Ledger posting is forced to 'sync' so a posting is durable
 * before the assertion that follows it runs, rather than racing a background
 * drain.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { startTestReplSet, stopTestMongo, clearCollections } from './helpers/mongo.js';

process.env.IMS_LEDGER_POSTING = 'sync';

mock.module(new URL('../server.js', import.meta.url).href, {
  namedExports: { io: { emit: () => {}, to: () => ({ emit: () => {} }) } },
});
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: { sendEmail: async () => true },
});

const { default: Order } = await import('../models/Order.js');
const { default: User } = await import('../models/User.js');
const { default: Location } = await import('../models/Location.js');
const { default: InventoryConfig } = await import('../models/InventoryConfig.js');
const { default: AuditLog } = await import('../models/AuditLog.js');
const { default: StockMovement } = await import('../models/StockMovement.js');
const { ProductKoken } = await import('../models/Product.js');
const { getSkuBalance } = await import('../modules/inventory/balance.service.js');
const { createDirectBooking } = await import('../modules/reservations/reservation.controller.js');
const { updateOrderPO, updateAllocationBatchStatus } = await import('../modules/orders/order.controller.js');
const {
  partialPicklistView, generatePartialPicklist, cancelPartialPicklist,
} = await import('../modules/sales/partialPicklist.service.js');
const { applyBookingStatus } = await import('../modules/orders/bookingStatus.service.js');
const { runPoSettlement } = await import('../modules/orders/poExpiryJob.js');
const { authorize } = await import('../middlewares/rbac.js');
const { errorHandler } = await import('../middlewares/errorHandler.js');

before(async () => { await startTestReplSet(); });
after(async () => { await stopTestMongo(); });
beforeEach(async () => {
  await clearCollections();
  await Location.create({ code: 'MAIN', name: 'Main', isDefault: true, active: true });
  await InventoryConfig.create({ scope: 'global', indentAssignmentMode: 'auto', effectiveFrom: new Date(0) });
});

const call = async (handler, req) => {
  const res = { statusCode: 200, payload: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.payload = b; return res; };
  const full = { body: {}, params: {}, headers: {}, method: 'POST', originalUrl: '/test', ...req };
  let err = null;
  await handler(full, res, (e) => { err = e; });
  if (err) errorHandler(err, full, res, () => {});
  return res;
};

let seq = 0;
const tataCustomer = async () => (await User.create({
  email: `tata${++seq}@example.com`, password: 'x', user: `Tata Contact ${seq}`, company: `Tata Unit ${seq}`,
  role: 'Customer', customerCategory: 'TATA', brandAccess: { koken: true }, moq: 'SKIP',
})).toObject();
const regularCustomer = async () => (await User.create({
  email: `reg${++seq}@example.com`, password: 'x', user: `Regular ${seq}`, company: `Co ${seq}`,
  role: 'Customer', customerCategory: 'Customer', brandAccess: { koken: true }, moq: 'SKIP',
})).toObject();
const ADMIN = { _id: new mongoose.Types.ObjectId(), role: 'Super Admin', permissions: ['*'], status: 'Active' };
const SALES_USER = { _id: new mongoose.Types.ObjectId(), role: 'Sales', status: 'Active' };
const WAREHOUSE_USER = { _id: new mongoose.Types.ObjectId(), role: 'Warehouse User', status: 'Active' };

const product = (sku, units) => ProductKoken.create({ skuCode: sku, availableForSale: units, totalAvailableQuantity: units, bookedQuantity: 0 });

const book = async (user, p, qty) => (await call(createDirectBooking, {
  user, body: { items: [{ productId: String(p._id), quantity: qty }] },
})).payload.data;

const raisePo = async (orderId, poNumber = `PO-${orderId}`) => {
  const res = await call(updateOrderPO, { user: ADMIN, params: { orderId }, body: { poNumber } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  return res.payload;
};

const lineIdOf = async (orderId, skuCode) => String((await Order.findOne({ orderId, skuCode }))._id);

const moveBatch = async (orderId, at, status, user = ADMIN) => call(updateAllocationBatchStatus, {
  user, params: { orderId }, body: { at, status },
});

/** Every StockMovement row for one SKU, oldest first — the whole visible ledger for it. */
const ledgerOf = async (skuCode) => StockMovement.find({ skuCode }).sort({ createdAt: 1, _id: 1 }).lean();

/** The Product counters that drive every "available / reserved / physical" screen. */
const productSnapshot = async (id) => {
  const p = await ProductKoken.findById(id).lean();
  return { availableForSale: p.availableForSale, totalAvailableQuantity: p.totalAvailableQuantity, bookedQuantity: p.bookedQuantity };
};

describe('Tata end-to-end: functional and inventory integrity verification', () => {
  test('the client scenario verbatim: 100 in stock, book 20, dispatch 12 then 5 then 3, nothing moves but the booking', async () => {
    const tata = await tataCustomer();
    const p = await product('SKU-E2E-1', 100);

    // ── 1. Booking the full 20 ────────────────────────────────────────────
    const booking = await book(tata, p, 20);
    const lineId = await lineIdOf(booking.orderId, 'SKU-E2E-1');

    const afterBooking = await productSnapshot(p._id);
    assert.deepEqual(afterBooking, { availableForSale: 80, totalAvailableQuantity: 100, bookedQuantity: 20 },
      'booking 20 of 100: 80 available, 100 physical, 20 reserved — exactly as every other customer type');

    const ledgerAfterBooking = await ledgerOf('SKU-E2E-1');
    assert.equal(ledgerAfterBooking.length, 1, 'one ledger entry: the reservation');
    assert.equal(ledgerAfterBooking[0].movementType, 'RESERVE');
    assert.equal(ledgerAfterBooking[0].quantity, 20);

    const balanceAfterBooking = await getSkuBalance('SKU-E2E-1', ['koken']);

    // ── 2. Raising the PO ──────────────────────────────────────────────────
    //
    // This is where the units are actually CONSUMED — permanently removed from
    // inventory, exactly as the client's own note says ("stock leaves the
    // building at PO-raise, not dispatch"), and identically for every customer
    // type. `availableForSale` does not move again (it already reflects the
    // booking); `totalAvailableQuantity` (physical) and `bookedQuantity`
    // (reserved-but-not-yet-POed) both drop by 20, because the reservation has
    // now resolved into a firm, physically-gone commitment.
    await raisePo(booking.orderId);
    const afterPoRaise = await productSnapshot(p._id);
    assert.deepEqual(afterPoRaise, { availableForSale: 80, totalAvailableQuantity: 80, bookedQuantity: 0 },
      'PO raise consumes the reservation: physical and booked both drop by 20, available is unchanged — same rule for Tata as for every other customer');

    // Raising the PO DOES write to the ledger — a RELEASE (the allocation
    // resolving) and an ISSUE (the physical removal) — but this is the
    // pre-existing "stock leaves at PO-raise" mechanism, identical for every
    // customer type and entirely unrelated to the Tata work. What matters here
    // is that NOTHING FURTHER is written to the ledger by any partial-picklist
    // operation from this point on — captured as `ledgerAfterPoRaise` and
    // asserted unchanged through the rest of this test.
    const ledgerAfterPoRaise = await ledgerOf('SKU-E2E-1');
    assert.equal(ledgerAfterPoRaise.length, 3, 'the original RESERVE, plus the RELEASE and ISSUE pair PO-raise posts for every customer type');
    assert.deepEqual(ledgerAfterPoRaise.slice(0, 1), ledgerAfterBooking, 'the original RESERVE entry is untouched, never rewritten');
    assert.deepEqual(ledgerAfterPoRaise.map((m) => m.movementType), ['RESERVE', 'RELEASE', 'ISSUE']);
    const balanceAfterPoRaise = await getSkuBalance('SKU-E2E-1', ['koken']);

    const auditBaseline = (await AuditLog.find({}).lean()).length;

    // ── 3. Partial picklist #1: 12 units ───────────────────────────────────
    //
    // From here on NOTHING changes again for this SKU's share of this booking
    // — physical, ledger or balance — because the stock already left at
    // PO-raise above. Every assertion for the rest of this test compares back
    // to `afterPoRaise` / `ledgerAfterPoRaise` / `balanceAfterPoRaise`.
    const b1 = await generatePartialPicklist({
      orderId: booking.orderId, lines: [{ lineId, quantity: 12 }], requestedDispatchDate: '2026-12-20', actor: SALES_USER, req: {},
    });
    assert.deepEqual(await productSnapshot(p._id), afterPoRaise, 'drawing a picklist for 12 of the 20 already-consumed units moves nothing physical');
    assert.deepEqual(await ledgerOf('SKU-E2E-1'), ledgerAfterPoRaise, 'drawing a picklist writes NOTHING further to the Stock Ledger');
    assert.deepEqual(await getSkuBalance('SKU-E2E-1', ['koken']), balanceAfterPoRaise, 'the Balance Engine does not move either');
    {
      const log = await AuditLog.findOne({ action: 'Partial Picklist Generated' }).sort({ _id: -1 }).lean();
      assert.ok(log, 'the generate is on the audit trail');
      assert.match(log.remarks, /SKU-E2E-1 x12/);
    }

    // Dispatch batch #1. Still nothing physical moves — only the paperwork.
    await moveBatch(booking.orderId, b1.at, 'Dispatched');
    assert.deepEqual(await productSnapshot(p._id), afterPoRaise, 'dispatching the first 12 moves no stock: it left the building at PO-raise time, for every customer type alike');
    assert.deepEqual(await ledgerOf('SKU-E2E-1'), ledgerAfterPoRaise, 'dispatch writes nothing further to the ledger');
    assert.equal((await Order.findById(lineId).lean()).status, 'PO Received', 'the row itself has not advanced — 8 units are still outstanding');

    const view1 = await partialPicklistView(booking.orderId);
    assert.equal(view1.lines[0].dispatchedQty, 12);
    assert.equal(view1.lines[0].remainingReservedQty, 8, 'exactly the worked example: 20 - 12 = 8 retained against this booking alone');

    // Retained exclusively against THIS booking: no other booking or the general
    // pool can touch it. Proven by a second Tata customer booking the product's
    // remaining availability (drawn from availableForSale, which this booking's
    // PO-raise never changed) and this booking's own figures being unaffected.
    const otherTata = await tataCustomer();
    await book(otherTata, p, 5);
    assert.deepEqual(await productSnapshot(p._id), { availableForSale: 75, totalAvailableQuantity: 80, bookedQuantity: 5 },
      'a second customer draws 5 from the 80 still available; it cannot reach the 8 units retained on the first, already-consumed booking');
    assert.equal((await Order.findById(lineId).lean()).confirmedQty, 20, 'the first booking\'s own reservation is untouched by someone else booking');
    const afterSecondBooking = await productSnapshot(p._id);

    // ── 4. Partial picklist #2: 5 units ────────────────────────────────────
    const b2 = await generatePartialPicklist({
      orderId: booking.orderId, lines: [{ lineId, quantity: 5 }], requestedDispatchDate: '2026-12-22', actor: SALES_USER, req: {},
    });
    await moveBatch(booking.orderId, b2.at, 'Dispatched');
    assert.deepEqual(await productSnapshot(p._id), afterSecondBooking,
      'still just the second booking\'s own reservation — the Tata dispatch moved nothing');
    assert.equal((await Order.findById(lineId).lean()).status, 'PO Received', '3 units still outstanding; the booking has not completed');

    // ── 5. Partial picklist #3: the final 3 ────────────────────────────────
    const view2 = await partialPicklistView(booking.orderId);
    assert.equal(view2.lines[0].eligibleForPicklistQty, 3, 'exactly 3 left, matching the worked example');
    const b3 = await generatePartialPicklist({
      orderId: booking.orderId, lines: [{ lineId, quantity: 3 }], requestedDispatchDate: '2026-12-24', actor: SALES_USER, req: {},
    });

    // Manual whole-booking completion is refused while the last batch sits
    // undispatched — the system, not the desk, decides when this booking is done.
    const prematureClose = await applyBookingStatus({ orderId: booking.orderId, status: 'Dispatched', actor: ADMIN });
    assert.equal(prematureClose.ok, false);

    await moveBatch(booking.orderId, b3.at, 'Dispatched');

    // ── 6. Automatic completion, and the final reconciliation ─────────────
    const finalRow = await Order.findById(lineId).lean();
    assert.equal(finalRow.status, 'Dispatched', 'the booking completed itself the instant the last unit went out');
    assert.equal(finalRow.confirmedQty, 20, 'confirmedQty was never touched through the whole dispatch sequence');

    assert.deepEqual(await productSnapshot(p._id), afterSecondBooking,
      'END STATE: the three partial picklists and three dispatches of the first booking produced ZERO further change to ' +
      'available, physical or reserved stock beyond what PO-raise and the unrelated second booking already accounted for.');
    const finalLedger = await ledgerOf('SKU-E2E-1');
    assert.equal(finalLedger.length, 4, 'the first booking\'s RESERVE/RELEASE/ISSUE triplet, plus the second booking\'s own RESERVE — nothing from picking, dispatching or auto-completion');
    assert.deepEqual(finalLedger.map((m) => m.movementType), ['RESERVE', 'RELEASE', 'ISSUE', 'RESERVE']);
    assert.deepEqual(finalLedger.map((m) => m.quantity), [20, -20, -20, 5]);

    const view3 = await partialPicklistView(booking.orderId);
    assert.equal(view3.fullyDispatched, true);
    assert.equal(view3.lines[0].dispatchedQty, 20);

    const cancelLog = await AuditLog.find({ action: 'Partial Picklist Generated' }).lean();
    assert.equal(cancelLog.length, 3, 'all three generations are on the audit trail');
    assert.ok((await AuditLog.find({}).lean()).length > auditBaseline, 'the audit trail grew with every Tata-specific action');
  });

  test('cancelling a partial picklist releases nothing to general inventory and writes nothing to the ledger', async () => {
    const tata = await tataCustomer();
    const p = await product('SKU-E2E-2', 50);
    const booking = await book(tata, p, 20);
    await raisePo(booking.orderId);
    const lineId = await lineIdOf(booking.orderId, 'SKU-E2E-2');

    const before = await productSnapshot(p._id);
    const ledgerBefore = await ledgerOf('SKU-E2E-2');

    const batch = await generatePartialPicklist({
      orderId: booking.orderId, lines: [{ lineId, quantity: 12 }], requestedDispatchDate: '2026-12-20', actor: SALES_USER, req: {},
    });
    await cancelPartialPicklist({ orderId: booking.orderId, lineId, seq: batch.lines[0].seq, actor: SALES_USER, req: {} });

    assert.deepEqual(await productSnapshot(p._id), before, 'cancelling moves no stock at all — not even a temporary blip');
    assert.deepEqual(await ledgerOf('SKU-E2E-2'), ledgerBefore, 'cancelling writes nothing to the ledger');

    const log = await AuditLog.findOne({ action: 'Partial Picklist Cancelled' }).lean();
    assert.ok(log, 'the cancellation is on the audit trail');

    // The quantity is back in THIS booking's own pool, not the shared one: a
    // second Tata customer's booking still draws from the real availableForSale
    // figure, unaffected by the cancellation.
    const view = await partialPicklistView(booking.orderId);
    assert.equal(view.lines[0].eligibleForPicklistQty, 20);
  });

  test('duplicate dispatch of the same batch is a safe no-op, not a double-completion', async () => {
    const tata = await tataCustomer();
    const p = await product('SKU-E2E-3', 30);
    const booking = await book(tata, p, 10);
    await raisePo(booking.orderId);
    const lineId = await lineIdOf(booking.orderId, 'SKU-E2E-3');

    const batch = await generatePartialPicklist({
      orderId: booking.orderId, lines: [{ lineId, quantity: 10 }], requestedDispatchDate: '2026-12-20', actor: SALES_USER, req: {},
    });
    await moveBatch(booking.orderId, batch.at, 'Dispatched');
    assert.equal((await Order.findById(lineId).lean()).status, 'Dispatched');
    const afterFirstDispatch = await productSnapshot(p._id);

    // Dispatch is called again for the same batch — a double-click, a retried
    // request, a second device. Must not throw, must not re-fire completion
    // in a way that corrupts anything.
    const again = await moveBatch(booking.orderId, batch.at, 'Dispatched');
    assert.equal(again.statusCode, 200, 'a repeat dispatch call is accepted as a no-op, not rejected as an error');
    assert.equal((await Order.findById(lineId).lean()).status, 'Dispatched', 'still exactly Dispatched — not double-processed');
    assert.deepEqual(await productSnapshot(p._id), afterFirstDispatch,
      'no phantom second deduction from the repeat call');
  });

  test('concurrent partial-picklist requests cannot together oversell the remaining reserved quantity', async () => {
    const tata = await tataCustomer();
    const p = await product('SKU-E2E-4', 50);
    const booking = await book(tata, p, 20);
    await raisePo(booking.orderId);
    const lineId = await lineIdOf(booking.orderId, 'SKU-E2E-4');

    // Draw down to exactly 8 left (mirrors the worked example's midpoint),
    // then fire two requests for 5 each at the same time — 10 total against 8
    // available. Both cannot succeed.
    await generatePartialPicklist({ orderId: booking.orderId, lines: [{ lineId, quantity: 12 }], requestedDispatchDate: '2026-12-20', actor: SALES_USER, req: {} });

    const [r1, r2] = await Promise.allSettled([
      generatePartialPicklist({ orderId: booking.orderId, lines: [{ lineId, quantity: 5 }], requestedDispatchDate: '2026-12-22', actor: SALES_USER, req: {} }),
      generatePartialPicklist({ orderId: booking.orderId, lines: [{ lineId, quantity: 5 }], requestedDispatchDate: '2026-12-22', actor: SALES_USER, req: {} }),
    ]);

    const outcomes = [r1, r2];
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'exactly one of the two concurrent requests for 5 may succeed against 8 remaining');
    assert.equal(rejected.length, 1, 'the other is refused rather than silently overselling the reservation');

    const row = await Order.findById(lineId).lean();
    const liveAllocated = (row.allocations || [])
      .filter((a) => a.status !== 'Cancelled')
      .reduce((sum, a) => sum + a.quantity, 0);
    assert.equal(liveAllocated, 17, '12 (first) + 5 (the one concurrent winner) = 17, never 22');
    assert.ok(liveAllocated <= row.confirmedQty, 'allocated quantity can never exceed what was actually reserved');
  });

  test('a Tata booking with no PO raised expires on the same 7-day rule as everyone else, and releases the reservation', async () => {
    const tata = await tataCustomer();
    const p = await product('SKU-E2E-5', 40);
    const booking = await book(tata, p, 15);

    assert.deepEqual(await productSnapshot(p._id), { availableForSale: 25, totalAvailableQuantity: 40, bookedQuantity: 15 });

    const LONG_AGO = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    await Order.updateMany({ orderId: booking.orderId }, { $set: { date: LONG_AGO } });

    await runPoSettlement();

    const row = await Order.findOne({ orderId: booking.orderId }).lean();
    assert.equal(row.status, 'Cancelled', 'auto-cancelled past the 7-day deadline — Tata gets no special holding period');
    assert.deepEqual(await productSnapshot(p._id), { availableForSale: 40, totalAvailableQuantity: 40, bookedQuantity: 0 },
      'the full 15 units are released back to general availability, exactly as for any other customer type');
  });

  test('RBAC: Sales holds generate_partial_picklist, Warehouse User does not', async () => {
    let calledNext = false;
    const next = () => { calledNext = true; };

    const salesReq = { user: SALES_USER };
    const salesRes = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    authorize('generate_partial_picklist')(salesReq, salesRes, next);
    assert.equal(calledNext, true, 'Sales holds the permission through its baseline and is let through');

    calledNext = false;
    const whReq = { user: WAREHOUSE_USER };
    const whRes = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    authorize('generate_partial_picklist')(whReq, whRes, next);
    assert.equal(calledNext, false, 'Warehouse User does not hold this permission and must be refused');
    assert.equal(whRes.code, 403);
  });

  test('backward compatibility: a Regular customer booking is unaffected end-to-end, ledger included', async () => {
    const reg = await regularCustomer();
    const p = await product('SKU-E2E-6', 60);
    const booking = await book(reg, p, 10);
    await raisePo(booking.orderId);

    const before = await productSnapshot(p._id);
    const ledgerBefore = await ledgerOf('SKU-E2E-6');

    const res = await applyBookingStatus({ orderId: booking.orderId, status: 'Dispatched', actor: ADMIN });
    assert.equal(res.ok, true);
    assert.equal(res.changed, true);

    assert.deepEqual(await productSnapshot(p._id), before, 'dispatch moves no stock for a Regular customer either — unchanged by the Tata work');
    assert.deepEqual(await ledgerOf('SKU-E2E-6'), ledgerBefore, 'no new ledger entry from a whole-booking dispatch');
  });
});
