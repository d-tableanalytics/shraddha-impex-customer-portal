/**
 * TATA PARTIAL DISPATCH — DEEP REVIEW REGRESSIONS.
 *
 * Each block pins a defect found in the end-to-end review, or a rule the
 * review verified, against the real Product counters, Stock Ledger and booking
 * rows:
 *
 *   - cancelling a part-dispatched booking released already-shipped units
 *     back into stock and rewrote their dispatched picklists as released;
 *   - the inward-allocation cancel accepted a Tata picklist, crediting stock
 *     that never left through it;
 *   - repeating a batch stage overwrote when the goods actually went out;
 *   - a booking with units still on indent completed when only the reserved
 *     part had shipped;
 *   - a customer moved off TATA mid-delivery stranded the booking;
 *   - the Activity Log and Booking History read picklists as indent stock.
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
const { default: Reservation } = await import('../models/Reservation.js');
const { default: StockBalance } = await import('../models/StockBalance.js');
const { ProductKoken } = await import('../models/Product.js');
const { createDirectBooking } = await import('../modules/reservations/reservation.controller.js');
const {
  updateOrderPO, updateAllocationBatchStatus, cancelBooking, postPartialPicklist,
} = await import('../modules/orders/order.controller.js');
const {
  partialPicklistView, generatePartialPicklist, updatePartialPicklist, cancelPartialPicklist,
} = await import('../modules/sales/partialPicklist.service.js');
const { applyBookingStatus } = await import('../modules/orders/bookingStatus.service.js');
const { runPoSettlement } = await import('../modules/orders/poExpiryJob.js');
const { cancelInwardAllocation, reassignAllocation } = await import('../modules/inventory/indentAssignment.service.js');
const { processAvailableIndents } = await import('../modules/inventory/indentAvailability.service.js');
const { originalBookingSplit, getActivity } = await import('../modules/inventory/activity.service.js');
const { getBookingHistory } = await import('../modules/sales/bookingHistory.service.js');
const { listTataDispatches } = await import('../modules/sales/tataDispatches.service.js');
const { closeBookingIndent } = await import('../utils/stockSettlement.js');
const { bookingStatusOf } = await import('../utils/bookingLifecycle.js');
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
const customer = async (category) => (await User.create({
  email: `c${++seq}@example.com`, password: 'x', user: `Contact ${seq}`, company: `${category} Unit ${seq}`,
  role: 'Customer', customerCategory: category, brandAccess: { koken: true }, moq: 'SKIP',
})).toObject();
const tataCustomer = () => customer('TATA');
const regularCustomer = () => customer('Customer');

const ADMIN = { _id: new mongoose.Types.ObjectId(), role: 'Super Admin', permissions: ['*'], status: 'Active', name: 'Admin' };
const SALES_USER = { _id: new mongoose.Types.ObjectId(), role: 'Sales', status: 'Active', name: 'Desk' };
// Holds the picklist key and the desk's view key — and nothing else.
const PICKLIST_ONLY = {
  _id: new mongoose.Types.ObjectId(), role: 'Sales', status: 'Active', accessMode: 'user',
  userPermissions: ['generate_partial_picklist', 'view_all_bookings'], userGrants: [],
};

const product = (sku, units) => ProductKoken.create({ skuCode: sku, availableForSale: units, totalAvailableQuantity: units, bookedQuantity: 0 });

const bookMany = async (user, items) => {
  const res = await call(createDirectBooking, {
    user, body: { items: items.map(([p, quantity]) => ({ productId: String(p._id), quantity })) },
  });
  assert.ok(res.payload?.data?.orderId, JSON.stringify(res.payload));
  return res.payload.data;
};
const book = (user, p, qty) => bookMany(user, [[p, qty]]);

const raisePo = async (orderId) => {
  const res = await call(updateOrderPO, { user: ADMIN, params: { orderId }, body: { poNumber: `PO-${orderId}` } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
};

const lineIdOf = async (orderId, skuCode) => String((await Order.findOne({ orderId, skuCode }))._id);
const moveBatch = (orderId, at, status, user = ADMIN) => call(updateAllocationBatchStatus, {
  user, params: { orderId }, body: { at, status },
});
const pick = (orderId, lines, date = '2026-12-20', actor = SALES_USER) => generatePartialPicklist({
  orderId, lines, requestedDispatchDate: date, actor, req: {},
});
const cancel = (orderId, user = ADMIN) => call(cancelBooking, { user, params: { orderId }, body: { reason: 'customer request' } });

const snapshot = async (id) => {
  const p = await ProductKoken.findById(id).lean();
  return { available: p.availableForSale, physical: p.totalAvailableQuantity, booked: p.bookedQuantity };
};
const ledgerOf = (skuCode) => StockMovement.find({ skuCode }).sort({ createdAt: 1, _id: 1 }).lean();
const rowOf = (orderId, skuCode) => Order.findOne({ orderId, skuCode }).lean();
const ymd = (offsetDays) => new Date(Date.now() + offsetDays * 86400000 + 330 * 60000).toISOString().slice(0, 10);

/** Book `qty` of a fresh SKU for a fresh Tata customer and raise the PO. */
const tataBookingWithPo = async (sku, stock, qty) => {
  const tata = await tataCustomer();
  const p = await product(sku, stock);
  const booking = await book(tata, p, qty);
  await raisePo(booking.orderId);
  return { tata, p, orderId: booking.orderId, lineId: await lineIdOf(booking.orderId, sku) };
};

describe('cancelling a part-dispatched Tata booking', () => {
  test('releases only the outstanding units; the dispatched picklist and its stock stay as they are', async () => {
    const { p, orderId, lineId } = await tataBookingWithPo('CX-1', 100, 20);
    const shipped = await pick(orderId, [{ lineId, quantity: 12 }]);
    assert.equal((await moveBatch(orderId, shipped.at, 'Dispatched')).statusCode, 200);
    const scheduled = await pick(orderId, [{ lineId, quantity: 5 }], '2026-12-22');
    const dispatchedAt = (await rowOf(orderId, 'CX-1')).allocations.find((a) => a.seq === shipped.lines[0].seq).statusAt;

    assert.deepEqual(await snapshot(p._id), { available: 80, physical: 80, booked: 0 }, 'after PO: 20 units out of inventory');
    const ledgerBefore = await ledgerOf('CX-1');

    const res = await cancel(orderId);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(res.payload.data.units, 8, '5 on the open picklist + 3 never picked — not the 12 that shipped');
    assert.equal(res.payload.data.dispatchedKept, 12);

    // Only 8 come back: 88 available and on hand, not 100.
    assert.deepEqual(await snapshot(p._id), { available: 88, physical: 88, booked: 0 });

    const ledgerAfter = await ledgerOf('CX-1');
    const added = ledgerAfter.slice(ledgerBefore.length);
    assert.ok(added.length > 0, 'the release of 8 is a genuine stock movement and is posted');
    for (const m of added) assert.equal(Math.abs(m.quantity), 8, `every movement the cancel posted is for 8 units (${m.movementType})`);

    const row = await rowOf(orderId, 'CX-1');
    assert.equal(row.status, 'Cancelled');
    assert.equal(row.confirmedQty, 20, 'the original booking quantity is never rewritten');
    const kept = row.allocations.find((a) => a.seq === shipped.lines[0].seq);
    assert.equal(kept.status, 'Dispatched', 'the shipped picklist keeps the stage it reached');
    assert.equal(new Date(kept.statusAt).getTime(), new Date(dispatchedAt).getTime(), 'and when it reached it');
    assert.equal(row.allocations.find((a) => a.seq === scheduled.lines[0].seq).status, 'Cancelled');

    const audit = await AuditLog.findOne({ action: 'Booking Cancelled', 'meta.orderId': orderId }).lean();
    assert.equal(audit.meta.units, 8);
    assert.equal(audit.meta.dispatchedKept, 12);
    assert.deepEqual(audit.meta.indents.map((i) => [i.allocation, i.quantity, i.source]), [[scheduled.lines[0].seq, 5, 'split']],
      'only the unshipped picklist is reported as released');
    assert.match(audit.remarks, /12 unit\(s\) already dispatched under partial picklists stay recorded as dispatched/);
  });

  test('multi-SKU: a fully shipped line is left alone and the booking completes on it; the other line is released', async () => {
    const tata = await tataCustomer();
    const a = await product('CX-A', 50);
    const b = await product('CX-B', 50);
    const { orderId } = await bookMany(tata, [[a, 10], [b, 6]]);
    await raisePo(orderId);
    const lineA = await lineIdOf(orderId, 'CX-A');
    const out = await pick(orderId, [{ lineId: lineA, quantity: 10 }]);
    await moveBatch(orderId, out.at, 'Dispatched');

    const aBefore = await snapshot(a._id);
    const res = await cancel(orderId);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(res.payload.data.units, 6);
    assert.equal(res.payload.data.completedAs, 'Dispatched', 'what remains of the booking has all gone out');

    assert.deepEqual(await snapshot(a._id), aBefore, 'nothing of the shipped SKU comes back');
    assert.deepEqual(await snapshot(b._id), { available: 50, physical: 50, booked: 0 }, 'the unshipped SKU is fully released');

    const rows = await Order.find({ orderId }).lean();
    assert.equal(rows.find((r) => r.skuCode === 'CX-A').status, 'Dispatched');
    assert.equal(rows.find((r) => r.skuCode === 'CX-B').status, 'Cancelled');
    assert.equal(bookingStatusOf(rows), 'Dispatched');
  });

  test('a booking whose every unit has shipped has nothing to cancel, and no stock moves', async () => {
    const { p, orderId, lineId } = await tataBookingWithPo('CX-2', 30, 10);
    const all = await pick(orderId, [{ lineId, quantity: 10 }]);
    await moveBatch(orderId, all.at, 'Dispatched');
    const before = await snapshot(p._id);

    const res = await cancel(orderId);
    assert.equal(res.statusCode, 409);
    assert.match(res.payload.message, /already been dispatched/);
    assert.deepEqual(await snapshot(p._id), before);
    assert.equal((await rowOf(orderId, 'CX-2')).status, 'Dispatched');
  });

  test('a Regular booking still cancels exactly as before: every unit back', async () => {
    const reg = await regularCustomer();
    const p = await product('CX-R', 40);
    const { orderId } = await book(reg, p, 10);
    await raisePo(orderId);
    const res = await cancel(orderId);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.data.units, 10);
    assert.equal(res.payload.data.dispatchedKept, undefined, 'no partial-dispatch fields on a regular booking');
    assert.deepEqual(await snapshot(p._id), { available: 40, physical: 40, booked: 0 });
  });

  test('reducing a part-dispatched line (post-PO amendment) releases only the reduction, never below what is held', async () => {
    const { updateBookingItems } = await import('../modules/sales/sales.controller.js');
    const { p, orderId, lineId } = await tataBookingWithPo('CX-3', 100, 20);
    const out = await pick(orderId, [{ lineId, quantity: 12 }]);
    await moveBatch(orderId, out.at, 'Dispatched');

    const below = await call(updateBookingItems, {
      user: SALES_USER, params: { orderId }, body: { lines: [{ id: lineId, skuCode: 'CX-3', quantity: 10 }] },
    });
    assert.equal(below.statusCode, 400, JSON.stringify(below.payload));
    assert.match(below.payload.message, /partial picklists/);

    const ok = await call(updateBookingItems, {
      user: SALES_USER, params: { orderId }, body: { lines: [{ id: lineId, skuCode: 'CX-3', quantity: 15 }] },
    });
    assert.equal(ok.statusCode, 200, JSON.stringify(ok.payload));
    assert.deepEqual(await snapshot(p._id), { available: 85, physical: 85, booked: 0 }, 'exactly the 5 reduced come back');
    const view = await partialPicklistView(orderId);
    assert.equal(view.lines[0].unallocatedQty, 3);
    assert.equal(view.lines[0].dispatchedQty, 12);
  });
});

describe('a Tata picklist is never treated as indent stock', () => {
  test('the inward-allocation cancel and reassign refuse it, and nothing moves', async () => {
    const { p, orderId, lineId } = await tataBookingWithPo('IN-1', 50, 20);
    const made = await pick(orderId, [{ lineId, quantity: 12 }]);
    const before = await snapshot(p._id);
    const ledgerBefore = (await ledgerOf('IN-1')).length;

    await assert.rejects(
      cancelInwardAllocation({ orderId, lineId, seq: made.lines[0].seq, actor: ADMIN }),
      (e) => e.statusCode === 409 && /Tata partial picklist/.test(e.message),
    );
    const other = await regularCustomer();
    const target = await Reservation.create({
      reservationId: 'RES-T', indentNumber: 'PI-T', skuCode: 'IN-1', quantity: 5, status: 'Pending',
      customerId: other._id, reservedBy: other._id, productId: p._id, expiryDate: new Date(Date.now() + 7 * 86400000),
    });
    await assert.rejects(
      reassignAllocation({ orderId, lineId, seq: made.lines[0].seq, toIndentId: String(target._id), actor: ADMIN }),
      (e) => Boolean(e.statusCode),
    );

    const row = await rowOf(orderId, 'IN-1');
    assert.equal(row.confirmedQty, 20);
    assert.equal(row.allocations[0].status, 'PO Received');
    assert.deepEqual(await snapshot(p._id), before);
    assert.equal((await ledgerOf('IN-1')).length, ledgerBefore);
  });

  test('the Activity Log keeps the booking split as booked; picklist events appear as recorded actions', async () => {
    const split = originalBookingSplit({
      bookedQty: 20, confirmedQty: 20, pendingQty: 0,
      allocations: [{ quantity: 12, status: 'Dispatched', source: 'split' }],
    });
    assert.equal(split.originalConfirmed, 20);
    assert.equal(split.originalIndent, 0);
    assert.equal(split.allocatedLater, 0);
    assert.equal(split.confidence, 'exact');

    const inward = originalBookingSplit({
      bookedQty: 20, confirmedQty: 20, pendingQty: 0, allocations: [{ quantity: 5, status: 'PO Received' }],
    });
    assert.deepEqual([inward.originalConfirmed, inward.originalIndent, inward.allocatedLater], [15, 5, 5], 'inward unchanged');

    const { orderId, lineId } = await tataBookingWithPo('AL-1', 50, 20);
    const made = await pick(orderId, [{ lineId, quantity: 12 }]);
    await moveBatch(orderId, made.at, 'Dispatched');
    const feed = await getActivity({ skuCode: 'AL-1', brands: ['koken'], activityType: 'AUDIT_EVENT', limit: 50 });
    const actions = feed.records.map((r) => r.auditAction);
    assert.ok(actions.includes('Partial Picklist Generated'), JSON.stringify(actions));
    assert.ok(actions.includes('Partial Picklist Status Updated'), JSON.stringify(actions));
    assert.ok(feed.records.every((r) => r.affectsStock === false));
  });

  test('Booking History lists picklists as picklists, never as indent allocations', async () => {
    const { orderId, lineId } = await tataBookingWithPo('BH-1', 50, 20);
    const made = await pick(orderId, [{ lineId, quantity: 12 }]);
    await moveBatch(orderId, made.at, 'Dispatched');

    const history = await getBookingHistory(orderId);
    const titles = history.events.map((e) => e.title);
    assert.ok(titles.includes('Partial Dispatch 1 generated'), JSON.stringify(titles));
    assert.ok(titles.includes('Partial Dispatch 1: Dispatched'), JSON.stringify(titles));
    assert.ok(!titles.includes('Stock allocated from indent'), JSON.stringify(titles));
    assert.equal(history.booking.totals.allocated, 0);
    assert.deepEqual(history.booking.totals.partialDispatch, { dispatched: 12, onPicklist: 0, unallocated: 8 });
    assert.equal(history.lines[0].allocations[0].kind, 'partial-picklist');
  });
});

describe('batch status: repeat-safe and forward-only', () => {
  test('repeating Dispatched keeps the original dispatch time and writes one audit entry', async () => {
    const { orderId, lineId } = await tataBookingWithPo('ST-1', 50, 20);
    const made = await pick(orderId, [{ lineId, quantity: 12 }]);
    await moveBatch(orderId, made.at, 'Dispatched');
    const first = (await rowOf(orderId, 'ST-1')).allocations[0].statusAt;

    const again = await moveBatch(orderId, made.at, 'Dispatched');
    assert.equal(again.statusCode, 200);
    assert.equal(again.payload.data.changed, false);
    assert.equal(new Date((await rowOf(orderId, 'ST-1')).allocations[0].statusAt).getTime(), new Date(first).getTime());
    assert.equal(await AuditLog.countDocuments({ action: 'Partial Picklist Status Updated', 'meta.orderId': orderId }), 1);

    const entry = await AuditLog.findOne({ action: 'Partial Picklist Status Updated', 'meta.orderId': orderId }).lean();
    assert.equal(entry.meta.batch, 1);
    assert.equal(entry.meta.poNumber, `PO-${orderId}`);
    assert.deepEqual(entry.meta.entries.map((e) => [e.skuCode, e.quantity, e.from, e.to]), [['ST-1', 12, 'PO Received', 'Dispatched']]);
    assert.match(entry.remarks, /Partial Dispatch 1/);
  });

  test('a dispatched picklist cannot be walked back', async () => {
    const { orderId, lineId } = await tataBookingWithPo('ST-2', 50, 20);
    const made = await pick(orderId, [{ lineId, quantity: 12 }]);
    await moveBatch(orderId, made.at, 'Dispatched');
    const back = await moveBatch(orderId, made.at, 'Ready for Dispatch');
    assert.equal(back.statusCode, 409);
    assert.match(back.payload.message, /only moves forward/);
    assert.equal((await rowOf(orderId, 'ST-2')).allocations[0].status, 'Dispatched');
  });

  test('Delivered is reached only when every unit is delivered, never early', async () => {
    const { orderId, lineId } = await tataBookingWithPo('ST-3', 50, 20);
    const b1 = await pick(orderId, [{ lineId, quantity: 12 }]);
    const b2 = await pick(orderId, [{ lineId, quantity: 8 }], '2026-12-22');
    await moveBatch(orderId, b1.at, 'Delivered');
    await moveBatch(orderId, b2.at, 'Dispatched');
    assert.equal((await rowOf(orderId, 'ST-3')).status, 'Dispatched', 'all out, not all delivered');
    const early = await applyBookingStatus({ orderId, status: 'Delivered', actor: ADMIN });
    assert.equal(early.ok, false);
    await moveBatch(orderId, b2.at, 'Delivered');
    assert.equal((await rowOf(orderId, 'ST-3')).status, 'Delivered');
  });

  test('dispatching every existing picklist does not complete a booking with units still unallocated', async () => {
    const { orderId, lineId } = await tataBookingWithPo('ST-4', 50, 20);
    const b1 = await pick(orderId, [{ lineId, quantity: 12 }]);
    const b2 = await pick(orderId, [{ lineId, quantity: 5 }], '2026-12-22');
    await moveBatch(orderId, b1.at, 'Dispatched');
    await moveBatch(orderId, b2.at, 'Dispatched');
    const row = await rowOf(orderId, 'ST-4');
    assert.notEqual(row.status, 'Dispatched');
    const view = await partialPicklistView(orderId);
    assert.equal(view.lines[0].unallocatedQty, 3);
    assert.equal(view.lines[0].remainingReservedQty, 3);
    assert.equal(view.fullyDispatched, false);
  });
});

describe('editing an unprocessed picklist', () => {
  test('quantity, date and remarks change with a before/after audit; nothing moves; the ceiling holds', async () => {
    const { p, orderId, lineId } = await tataBookingWithPo('ED-1', 50, 20);
    const made = await pick(orderId, [{ lineId, quantity: 12 }]);
    const before = await snapshot(p._id);
    const ledgerBefore = (await ledgerOf('ED-1')).length;

    await assert.rejects(
      updatePartialPicklist({ orderId, at: made.at, lines: [{ lineId, quantity: 21 }], actor: SALES_USER }),
      (e) => e.statusCode === 409 && /up to 20/.test(e.message),
    );
    const up = await updatePartialPicklist({
      orderId, at: made.at, lines: [{ lineId, quantity: 15 }], requestedDispatchDate: '2026-12-28', remarks: 'Pune plant', actor: SALES_USER,
    });
    assert.equal(up.changed, true);
    assert.deepEqual(up.changes.map((c) => c.field), ['quantity', 'requestedDispatchDate', 'remarks']);
    assert.equal((await partialPicklistView(orderId)).lines[0].unallocatedQty, 5);

    const audit = await AuditLog.findOne({ action: 'Partial Picklist Updated', 'meta.orderId': orderId }).lean();
    assert.deepEqual(audit.meta.changes[0], { field: 'quantity', lineId, skuCode: 'ED-1', seq: made.lines[0].seq, from: 12, to: 15 });
    assert.deepEqual(audit.meta.changes[1], { field: 'requestedDispatchDate', from: '2026-12-20', to: '2026-12-28' });
    assert.equal(audit.meta.batch, 1);

    const noop = await updatePartialPicklist({ orderId, at: made.at, lines: [{ lineId, quantity: 15 }], actor: SALES_USER });
    assert.equal(noop.changed, false);
    assert.equal(await AuditLog.countDocuments({ action: 'Partial Picklist Updated' }), 1, 'no change, no entry');

    await updatePartialPicklist({ orderId, at: made.at, lines: [{ lineId, quantity: 4 }], actor: SALES_USER });
    assert.equal((await partialPicklistView(orderId)).lines[0].unallocatedQty, 16, 'lowering hands units back to this booking');

    assert.deepEqual(await snapshot(p._id), before);
    assert.equal((await ledgerOf('ED-1')).length, ledgerBefore, 'editing is never a stock movement');

    await moveBatch(orderId, made.at, 'Ready for Dispatch');
    await assert.rejects(
      updatePartialPicklist({ orderId, at: made.at, requestedDispatchDate: '2026-12-30', actor: SALES_USER }),
      (e) => e.statusCode === 409 && /no longer be changed/.test(e.message),
    );
  });

  test('a concurrent edit and a new picklist cannot together over-allocate the line', async () => {
    const { orderId, lineId } = await tataBookingWithPo('ED-2', 50, 20);
    const made = await pick(orderId, [{ lineId, quantity: 10 }]);
    const results = await Promise.allSettled([
      updatePartialPicklist({ orderId, at: made.at, lines: [{ lineId, quantity: 18 }], actor: SALES_USER }),
      pick(orderId, [{ lineId, quantity: 8 }], '2026-12-22'),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, JSON.stringify(results.map((r) => r.reason?.message)));
    const row = await rowOf(orderId, 'ED-2');
    const live = row.allocations.filter((a) => a.status !== 'Cancelled').reduce((n, a) => n + a.quantity, 0);
    assert.ok(live <= 20, `live allocations ${live} never exceed the 20 booked`);
  });

  test('multi-SKU picklists, several open at once, cancel and recreate — completion waits for every unit', async () => {
    const tata = await tataCustomer();
    const a = await product('MS-A', 50);
    const b = await product('MS-B', 50);
    const { orderId } = await bookMany(tata, [[a, 10], [b, 6]]);
    await raisePo(orderId);
    const lineA = await lineIdOf(orderId, 'MS-A');
    const lineB = await lineIdOf(orderId, 'MS-B');

    const first = await pick(orderId, [{ lineId: lineA, quantity: 5 }, { lineId: lineB, quantity: 3 }]);
    const second = await pick(orderId, [{ lineId: lineA, quantity: 4 }], '2026-12-22');
    await assert.rejects(pick(orderId, [{ lineId: lineA, quantity: 2 }]), (e) => e.statusCode === 409, 'only 1 of MS-A left');

    await cancelPartialPicklist({ orderId, lineId: lineA, seq: first.lines[0].seq, actor: SALES_USER });
    const recreated = await pick(orderId, [{ lineId: lineA, quantity: 6 }, { lineId: lineB, quantity: 3 }], '2026-12-24');

    const view = await partialPicklistView(orderId);
    assert.deepEqual(view.lines.map((l) => [l.skuCode, l.unallocatedQty, l.onPicklistQty]), [['MS-A', 0, 10], ['MS-B', 0, 6]]);
    assert.equal(view.batches.length, 3);

    await moveBatch(orderId, first.at, 'Dispatched');
    await moveBatch(orderId, second.at, 'Dispatched');
    assert.notEqual((await rowOf(orderId, 'MS-A')).status, 'Dispatched', 'MS-A has 6 and MS-B 3 still to go');
    await moveBatch(orderId, recreated.at, 'Dispatched');
    const rows = await Order.find({ orderId }).lean();
    assert.ok(rows.every((r) => r.status === 'Dispatched'));
  });
});

describe('pending indent: the ORIGINAL booking must be fulfilled', () => {
  test('shipping the reserved part does not complete the booking; the arriving indent stock does', async () => {
    const tata = await tataCustomer();
    const p = await product('PI-1', 15);
    const { orderId } = await book(tata, p, 20);
    const lineId = await lineIdOf(orderId, 'PI-1');
    assert.equal((await rowOf(orderId, 'PI-1')).confirmedQty, 15, '15 from stock, 5 on indent');
    await raisePo(orderId);

    const reserved = await pick(orderId, [{ lineId, quantity: 15 }]);
    await moveBatch(orderId, reserved.at, 'Dispatched');
    assert.notEqual((await rowOf(orderId, 'PI-1')).status, 'Dispatched', '5 units of the booking are still on order');
    const manual = await applyBookingStatus({ orderId, status: 'Dispatched', actor: ADMIN });
    assert.equal(manual.ok, false);
    assert.match(manual.message, /still awaited on its indent/);
    assert.equal((await partialPicklistView(orderId)).awaitingIndentQty, 5);

    // The 5 arrive and are allocated onto this booking as indent stock (the
    // arrival pattern tests/booking-history.test.js uses).
    await ProductKoken.updateOne({ _id: p._id }, { $inc: { availableForSale: 5, totalAvailableQuantity: 5 } });
    await StockBalance.deleteMany({ skuCode: 'PI-1' });
    const { _id: location } = await Location.findOne({ code: 'MAIN' }).lean();
    await StockBalance.create({ skuCode: 'PI-1', brand: 'Koken', location, locationCode: 'MAIN', onHand: 5, reserved: 0 });
    await processAvailableIndents(['PI-1']);
    const row = await rowOf(orderId, 'PI-1');
    const inward = (row.allocations || []).find((a) => a.source !== 'split');
    assert.ok(inward, `an inward allocation reached the booking: ${JSON.stringify(row.allocations)}`);
    assert.equal(row.confirmedQty, 20);

    await moveBatch(orderId, inward.at, 'Dispatched');
    assert.equal((await rowOf(orderId, 'PI-1')).status, 'Dispatched', 'every unit of the original 20 has gone out');
  });

  test('closing the indent (customer no longer wants the rest) lets the booking complete by hand', async () => {
    const tata = await tataCustomer();
    const p = await product('PI-2', 15);
    const { orderId } = await book(tata, p, 20);
    const lineId = await lineIdOf(orderId, 'PI-2');
    await raisePo(orderId);
    const reserved = await pick(orderId, [{ lineId, quantity: 15 }]);
    await moveBatch(orderId, reserved.at, 'Dispatched');

    await closeBookingIndent({ orderId, reason: 'customer declined the remainder' });
    const manual = await applyBookingStatus({ orderId, status: 'Dispatched', actor: ADMIN });
    assert.equal(manual.ok, true, manual.message);
  });
});

describe('customer category changes while a booking is active', () => {
  test('a booking already split keeps its partial-dispatch rules after the customer leaves TATA', async () => {
    const { tata, p, orderId, lineId } = await tataBookingWithPo('CC-1', 100, 20);
    const out = await pick(orderId, [{ lineId, quantity: 12 }]);
    await moveBatch(orderId, out.at, 'Dispatched');
    await User.updateOne({ _id: tata._id }, { $set: { customerCategory: 'Customer' } });

    const manual = await applyBookingStatus({ orderId, status: 'Dispatched', actor: ADMIN });
    assert.equal(manual.ok, false, 'the 8 still reserved cannot be marked shipped by hand');
    assert.equal((await partialPicklistView(orderId)).lines[0].unallocatedQty, 8, 'the booking is still workable');

    const res = await cancel(orderId);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.data.units, 8, 'and a cancellation still gives back only what has not shipped');
    assert.deepEqual(await snapshot(p._id), { available: 88, physical: 88, booked: 0 });
  });

  test('a booking not yet split follows the category it has now', async () => {
    const { tata, orderId, lineId } = await tataBookingWithPo('CC-2', 100, 10);
    await User.updateOne({ _id: tata._id }, { $set: { customerCategory: 'Customer' } });
    await assert.rejects(pick(orderId, [{ lineId, quantity: 4 }]), (e) => e.code === 'NOT_TATA');
    const manual = await applyBookingStatus({ orderId, status: 'Dispatched', actor: ADMIN });
    assert.equal(manual.ok, true, 'regular whole-booking dispatch applies');

    const reg = await regularCustomer();
    const p2 = await product('CC-3', 100);
    const { orderId: other } = await book(reg, p2, 10);
    await raisePo(other);
    await User.updateOne({ _id: reg._id }, { $set: { customerCategory: 'TATA' } });
    const made = await pick(other, [{ lineId: await lineIdOf(other, 'CC-3'), quantity: 4 }]);
    assert.equal(made.lines[0].quantity, 4, 'a customer moved onto TATA can have open bookings split');
  });
});

describe('scheduler and overdue dispatch dates', () => {
  test('a PO-raised booking with dispatches scheduled weeks out is untouched by the 7-day job', async () => {
    const { p, orderId, lineId } = await tataBookingWithPo('SC-1', 100, 20);
    await pick(orderId, [{ lineId, quantity: 12 }], ymd(20));
    await Order.updateMany({ orderId }, { $set: { date: new Date(Date.now() - 30 * 86400000) } });
    const before = { stock: await snapshot(p._id), ledger: (await ledgerOf('SC-1')).length, row: await rowOf(orderId, 'SC-1') };

    await runPoSettlement();

    const row = await rowOf(orderId, 'SC-1');
    assert.equal(row.status, before.row.status);
    assert.equal(row.stockState, 'consumed');
    assert.deepEqual(row.allocations.map((a) => [a.quantity, a.status]), [[12, 'PO Received']]);
    assert.deepEqual(await snapshot(p._id), before.stock);
    assert.equal((await ledgerOf('SC-1')).length, before.ledger);
  });

  test('a missed dispatch date is flagged as overdue — and nothing is released for it', async () => {
    const { p, orderId, lineId } = await tataBookingWithPo('SC-2', 100, 20);
    const late = await pick(orderId, [{ lineId, quantity: 12 }], ymd(-2));
    await pick(orderId, [{ lineId, quantity: 5 }], ymd(3));
    const before = await snapshot(p._id);

    await runPoSettlement();
    const view = await partialPicklistView(orderId);
    assert.deepEqual(view.batches.map((b) => b.overdue), [true, false]);
    assert.deepEqual(await snapshot(p._id), before);

    await moveBatch(orderId, late.at, 'Dispatched');
    assert.equal((await partialPicklistView(orderId)).batches[0].overdue, false, 'dispatched is no longer overdue');
  });
});

describe('Tata Dispatches list (Sales Desk)', () => {
  test('lists Tata bookings and their picklists with balances, overdue and due-soon counts, and filters', async () => {
    const { orderId: a, lineId: lineA } = await tataBookingWithPo('TD-1', 100, 20);
    await pick(a, [{ lineId: lineA, quantity: 12 }], ymd(-1));
    const { orderId: b, lineId: lineB } = await tataBookingWithPo('TD-2', 100, 10);
    const done = await pick(b, [{ lineId: lineB, quantity: 10 }], ymd(0));
    const reg = await regularCustomer();
    const rp = await product('TD-R', 50);
    const { orderId: regular } = await book(reg, rp, 5);

    const all = await listTataDispatches({ state: 'all' });
    const ids = all.bookings.map((x) => x.orderId);
    assert.ok(ids.includes(a) && ids.includes(b));
    assert.ok(!ids.includes(regular), 'regular bookings are not listed');
    assert.equal(all.meta.overdue, 1);
    assert.equal(all.meta.dueToday, 1);

    const first = all.bookings.find((x) => x.orderId === a);
    assert.equal(first.totals.bookedQty, 20);
    assert.equal(first.totals.onPicklistQty, 12);
    assert.equal(first.totals.unallocatedQty, 8);
    assert.equal(first.overduePicklists, 1);
    assert.equal(first.dispatchState, 'In progress');
    assert.equal(all.bookings[0].orderId, a, 'overdue first');

    const overdueOnly = await listTataDispatches({ overdue: true });
    assert.deepEqual(overdueOnly.picklists.map((x) => x.orderId), [a]);
    assert.deepEqual(overdueOnly.bookings.map((x) => x.orderId), [a]);

    await moveBatch(b, done.at, 'Dispatched');
    const open = await listTataDispatches({ state: 'open' });
    assert.ok(!open.bookings.some((x) => x.orderId === b), 'a fully dispatched booking leaves the open list');
    assert.ok(!open.picklists.some((x) => x.orderId === b), '...and so do its picklists');
    const completed = await listTataDispatches({ state: 'completed' });
    assert.equal(completed.bookings.find((x) => x.orderId === b).dispatchState, 'Dispatched');

    const dispatched = await listTataDispatches({ state: 'all', status: 'Dispatched' });
    assert.deepEqual(dispatched.picklists.map((x) => x.orderId), [b]);
    assert.deepEqual(dispatched.bookings.map((x) => x.orderId), [b], 'a picklist filter narrows the bookings too');
    const ranged = await listTataDispatches({ state: 'all', from: ymd(-1), to: ymd(-1) });
    assert.deepEqual(ranged.picklists.map((x) => x.orderId), [a]);
    assert.deepEqual(ranged.bookings.map((x) => x.orderId), [a]);
    const junk = await listTataDispatches({ state: 'all', status: 'Nonsense' });
    assert.equal(junk.bookings.length, all.bookings.length, 'an unknown status is ignored, not a match-nothing filter');
    const searched = await listTataDispatches({ state: 'all', search: 'TD-2' });
    assert.deepEqual(searched.bookings.map((x) => x.orderId), [b]);
  });
});

describe('roles, permissions and scope', () => {
  const guard = (key, user) => {
    let passed = false;
    const res = { code: 200, status(c) { this.code = c; return this; }, json() { return this; } };
    authorize(key)({ user, originalUrl: '/t', method: 'PUT' }, res, () => { passed = true; });
    return { passed, code: res.code };
  };

  test('the picklist key alone grants picklists — not dispatch, delivery, cancellation, release or adjustment', async () => {
    assert.equal(guard('generate_partial_picklist', PICKLIST_ONLY).passed, true);
    // Dispatch / delivery of a picklist is the allocation-status route (manage_orders).
    assert.equal(guard('manage_orders', PICKLIST_ONLY).code, 403);
    // Releasing indent stock, manual adjustments.
    assert.equal(guard('amend_indent_allocation', PICKLIST_ONLY).code, 403);
    assert.equal(guard('assign_indent_stock', PICKLIST_ONLY).code, 403);
    assert.equal(guard('adjust_stock', PICKLIST_ONLY).code, 403);
    assert.equal(guard('raise_po', PICKLIST_ONLY).code, 403);

    const { orderId } = await tataBookingWithPo('RB-1', 50, 10);
    const res = await cancel(orderId, PICKLIST_ONLY);
    assert.equal(res.statusCode, 403, 'cancelling the booking (releasing stock) needs manage_orders');
    assert.equal((await rowOf(orderId, 'RB-1')).status, 'PO Received');
  });

  test('Sales holds every key the Tata workflow needs', () => {
    for (const key of ['generate_partial_picklist', 'manage_orders', 'view_all_bookings']) {
      assert.equal(guard(key, SALES_USER).passed, true, key);
    }
  });

  test('an account confined to its own records is refused at the controller, whatever it holds', async () => {
    const { tata, orderId, lineId } = await tataBookingWithPo('RB-2', 50, 10);
    const res = await call(postPartialPicklist, {
      user: { ...tata, status: 'Active' }, params: { orderId },
      body: { lines: [{ lineId, quantity: 2 }], requestedDispatchDate: '2026-12-20' },
    });
    assert.equal(res.statusCode, 403);
    assert.equal((await rowOf(orderId, 'RB-2')).allocations, undefined);
  });
});
