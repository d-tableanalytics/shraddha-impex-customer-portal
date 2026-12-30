/**
 * TATA CUSTOMERS — book the full quantity once, dispatch it in partial
 * picklists.
 *
 * Against a real transactional database, mirroring the harness
 * tests/indent-assignment.test.js already established for the sibling
 * allocation mechanism this reuses.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { startTestReplSet, stopTestMongo, clearCollections } from './helpers/mongo.js';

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
const { ProductKoken } = await import('../models/Product.js');
const { createDirectBooking } = await import('../modules/reservations/reservation.controller.js');
const { updateOrderPO, updateAllocationBatchStatus } = await import('../modules/orders/order.controller.js');
const {
  partialPicklistView, generatePartialPicklist, cancelPartialPicklist,
} = await import('../modules/sales/partialPicklist.service.js');
const { applyBookingStatus } = await import('../modules/orders/bookingStatus.service.js');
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
const ADMIN = { _id: new mongoose.Types.ObjectId(), role: 'Super Admin', permissions: ['*'] };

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

const moveBatch = async (orderId, at, status) => call(updateAllocationBatchStatus, {
  user: ADMIN, params: { orderId }, body: { at, status },
});

describe('Tata customer: full booking, partial dispatch', () => {
  test('full quantity is reserved at confirmation, exactly like any other customer', async () => {
    const tata = await tataCustomer();
    const p = await product('SKU-T1', 100);
    const booking = await book(tata, p, 20);
    const rows = await Order.find({ orderId: booking.orderId }).lean();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].confirmedQty, 20);
    assert.equal(rows[0].pendingQty, 0, 'sufficient stock: no indent at all');

    const after = await ProductKoken.findById(p._id).lean();
    assert.equal(after.availableForSale, 80);
    assert.equal(after.bookedQuantity, 20);
  });

  test('a partial picklist cannot be drawn before the PO is raised', async () => {
    const tata = await tataCustomer();
    const p = await product('SKU-T2', 100);
    const booking = await book(tata, p, 20);
    const lineId = await lineIdOf(booking.orderId, 'SKU-T2');
    await assert.rejects(
      generatePartialPicklist({
        orderId: booking.orderId, lines: [{ lineId, quantity: 5 }], requestedDispatchDate: '2026-12-20', actor: ADMIN,
      }),
      /PO has been raised/,
    );
  });

  test('refused for a non-Tata booking', async () => {
    const reg = await regularCustomer();
    const p = await product('SKU-T3', 100);
    const booking = await book(reg, p, 20);
    await raisePo(booking.orderId);
    const lineId = await lineIdOf(booking.orderId, 'SKU-T3');
    await assert.rejects(
      generatePartialPicklist({
        orderId: booking.orderId, lines: [{ lineId, quantity: 5 }], requestedDispatchDate: '2026-12-20', actor: ADMIN,
      }),
      /Tata customer bookings only/,
    );
  });

  describe('the worked example: 20 booked, 12 then 5 then 3 dispatched', () => {
    const setup = async () => {
      const tata = await tataCustomer();
      const p = await product('SKU-T4', 100);
      const booking = await book(tata, p, 20);
      await raisePo(booking.orderId);
      const lineId = await lineIdOf(booking.orderId, 'SKU-T4');
      return { tata, p, orderId: booking.orderId, lineId };
    };

    test('generating 12 does not touch confirmedQty, physical stock, or the booking status', async () => {
      const { p, orderId, lineId } = await setup();
      const before = await ProductKoken.findById(p._id).lean();

      const batch = await generatePartialPicklist({
        orderId, lines: [{ lineId, quantity: 12 }], requestedDispatchDate: '2026-12-20', actor: ADMIN,
      });
      assert.equal(batch.lines[0].quantity, 12);

      const row = await Order.findById(lineId).lean();
      assert.equal(row.confirmedQty, 20, 'confirmedQty is the full booking, always');
      assert.equal(row.status, 'PO Received', 'the row itself has not moved');

      const afterStock = await ProductKoken.findById(p._id).lean();
      assert.deepEqual(afterStock, before, 'drawing a picklist moves no stock at all');

      const view = await partialPicklistView(orderId);
      assert.equal(view.lines[0].eligibleForPicklistQty, 8, '20 - 12 left to pick');
    });

    test('a second picklist cannot exceed what the first left behind', async () => {
      const { orderId, lineId } = await setup();
      await generatePartialPicklist({ orderId, lines: [{ lineId, quantity: 12 }], requestedDispatchDate: '2026-12-20', actor: ADMIN });
      await assert.rejects(
        generatePartialPicklist({ orderId, lines: [{ lineId, quantity: 9 }], requestedDispatchDate: '2026-12-21', actor: ADMIN }),
        /Only 8 unit\(s\)/,
      );
      // Exactly what is left succeeds.
      const ok = await generatePartialPicklist({ orderId, lines: [{ lineId, quantity: 8 }], requestedDispatchDate: '2026-12-21', actor: ADMIN });
      assert.equal(ok.lines[0].quantity, 8);
    });

    test('cancelling an unprocessed picklist frees its quantity for another one on THIS booking, not general stock', async () => {
      const { p, orderId, lineId } = await setup();
      const before = await ProductKoken.findById(p._id).lean();
      const batch = await generatePartialPicklist({ orderId, lines: [{ lineId, quantity: 12 }], requestedDispatchDate: '2026-12-20', actor: ADMIN });

      await cancelPartialPicklist({ orderId, lineId, seq: batch.lines[0].seq, actor: ADMIN });

      const afterStock = await ProductKoken.findById(p._id).lean();
      assert.deepEqual(afterStock, before, 'cancelling a split batch moves no stock');
      const row = await Order.findById(lineId).lean();
      assert.equal(row.confirmedQty, 20, 'confirmedQty is untouched by a split cancellation');

      const view = await partialPicklistView(orderId);
      assert.equal(view.lines[0].eligibleForPicklistQty, 20, 'the full 20 is eligible again');

      // And now a full-20 picklist succeeds, where it would have been refused
      // with the cancelled 12 still counted.
      const again = await generatePartialPicklist({ orderId, lines: [{ lineId, quantity: 20 }], requestedDispatchDate: '2026-12-22', actor: ADMIN });
      assert.equal(again.lines[0].quantity, 20);
    });

    test('a picklist already past PO Received cannot be cancelled', async () => {
      const { orderId, lineId } = await setup();
      const batch = await generatePartialPicklist({ orderId, lines: [{ lineId, quantity: 12 }], requestedDispatchDate: '2026-12-20', actor: ADMIN });
      await moveBatch(orderId, batch.at, 'Ready for Dispatch');
      await assert.rejects(
        cancelPartialPicklist({ orderId, lineId, seq: batch.lines[0].seq, actor: ADMIN }),
        /can no longer be cancelled/,
      );
    });

    test('the whole worked example: booking completes only once every unit has gone', async () => {
      const { orderId, lineId } = await setup();

      const b1 = await generatePartialPicklist({ orderId, lines: [{ lineId, quantity: 12 }], requestedDispatchDate: '2026-12-20', actor: ADMIN });
      const b2 = await generatePartialPicklist({ orderId, lines: [{ lineId, quantity: 5 }], requestedDispatchDate: '2026-12-22', actor: ADMIN });
      const b3 = await generatePartialPicklist({ orderId, lines: [{ lineId, quantity: 3 }], requestedDispatchDate: '2026-12-24', actor: ADMIN });
      assert.equal((await partialPicklistView(orderId)).lines[0].eligibleForPicklistQty, 0);

      // Dispatching the first two batches leaves the booking's own status
      // untouched, and a manual "Dispatched" on the whole booking is refused —
      // units are still outstanding.
      await moveBatch(orderId, b1.at, 'Dispatched');
      await moveBatch(orderId, b2.at, 'Dispatched');
      assert.equal((await Order.findById(lineId).lean()).status, 'PO Received');
      const blocked = await applyBookingStatus({ orderId, status: 'Dispatched', actor: ADMIN });
      assert.equal(blocked.ok, false);
      assert.match(blocked.message, /not gone out under a picklist/);

      // The last piece lands: the whole booking advances by itself.
      await moveBatch(orderId, b3.at, 'Dispatched');
      const row = await Order.findById(lineId).lean();
      assert.equal(row.status, 'Dispatched', 'auto-completed once every unit was out');

      const view = await partialPicklistView(orderId);
      assert.equal(view.lines[0].dispatchedQty, 20);
      assert.equal(view.fullyDispatched, true);
    });

    test('multiple SKUs, different partial quantities, one shared picklist', async () => {
      const tata = await tataCustomer();
      const p1 = await product('SKU-M1', 50);
      const p2 = await product('SKU-M2', 50);
      const booking = await call(createDirectBooking, {
        user: tata,
        body: { items: [{ productId: String(p1._id), quantity: 10 }, { productId: String(p2._id), quantity: 6 }] },
      });
      const orderId = booking.payload.data.orderId;
      await raisePo(orderId);
      const l1 = await lineIdOf(orderId, 'SKU-M1');
      const l2 = await lineIdOf(orderId, 'SKU-M2');

      const batch = await generatePartialPicklist({
        orderId,
        lines: [{ lineId: l1, quantity: 4 }, { lineId: l2, quantity: 6 }],
        requestedDispatchDate: '2026-12-20',
        actor: ADMIN,
      });
      assert.equal(batch.lines.length, 2);

      const view = await partialPicklistView(orderId);
      const bySku = Object.fromEntries(view.lines.map((l) => [l.skuCode, l]));
      assert.equal(bySku['SKU-M1'].eligibleForPicklistQty, 6, '10 - 4');
      assert.equal(bySku['SKU-M2'].eligibleForPicklistQty, 0, '6 - 6: this SKU is fully picked');

      // SKU-M2 dispatching alone does not complete the booking — SKU-M1 still
      // has 6 units outstanding.
      await moveBatch(orderId, batch.at, 'Dispatched');
      assert.equal((await Order.findById(l1).lean()).status, 'PO Received');
      assert.equal((await Order.findById(l2).lean()).status, 'PO Received', 'moves with its booking, not alone');
    });
  });

  test('regular and MSIL bookings are unaffected: whole-booking Dispatched still works exactly as before', async () => {
    const reg = await regularCustomer();
    const p = await product('SKU-R1', 100);
    const booking = await book(reg, p, 10);
    await raisePo(booking.orderId);
    const res = await applyBookingStatus({ orderId: booking.orderId, status: 'Dispatched', actor: ADMIN });
    assert.equal(res.ok, true);
    assert.equal(res.changed, true);
  });
});
