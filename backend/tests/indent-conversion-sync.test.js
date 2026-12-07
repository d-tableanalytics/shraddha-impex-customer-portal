/**
 * An indent becoming booked stock ANNOUNCES ITSELF.
 *
 * Four paths convert an indent — the automatic FIFO pass when stock arrives,
 * Indent Stock Assignment, a reassignment, and the Sales Desk's own Convert on
 * a line the MSIL supply check held. None of them told a single open screen, so
 * the Sales Desk went on showing the indent as pending and the booking's
 * quantities (and the pick list derived from them) as they were, until somebody
 * reloaded the page.
 *
 * All four funnel through `bookForCustomer` / `allocateToBooking`, which is why
 * the announcement lives there and these tests drive the outer paths: what is
 * under test is that EVERY route out of an indent reaches the bus, with the
 * booked quantity and the quantity still on indent.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { startTestMongo, stopTestMongo, clearCollections } from './helpers/mongo.js';

mock.module(new URL('../server.js', import.meta.url).href, {
  namedExports: { io: { emit: () => {}, to: () => ({ emit: () => {} }) } },
});
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: { sendEmail: async () => true },
});

const { default: Order } = await import('../models/Order.js');
const { default: Reservation } = await import('../models/Reservation.js');
const { default: StockBalance } = await import('../models/StockBalance.js');
const { default: User } = await import('../models/User.js');
const { ProductKoken } = await import('../models/Product.js');
const { processAvailableIndents } = await import('../modules/inventory/indentAvailability.service.js');
const { assignToIndent } = await import('../modules/inventory/indentAssignment.service.js');
const { EVENTS, onEvent, resetBus } = await import('../utils/eventBus.js');

before(async () => { await startTestMongo(); });
after(async () => { await stopTestMongo(); });

/** Everything announced on the bus since the last reset. */
let announced = [];
beforeEach(async () => {
  await clearCollections();
  resetBus();
  announced = [];
  onEvent(EVENTS.INDENT_CONVERTED, (payload) => announced.push(payload));
});

let seq = 0;
const customerFor = () => User.create({
  email: `buyer${++seq}@example.com`, password: 'x', role: 'Customer', user: 'Buyer',
});

const openIndent = (customer, product, quantity, indentNumber, over = {}) => Reservation.create({
  reservationId: `RES-${++seq}`,
  customerId: customer._id,
  productId: product._id,
  skuCode: product.skuCode,
  quantity,
  reservationDate: new Date(Date.now() - 5 * 864e5),
  expiryDate: new Date(Date.now() + 7 * 864e5),
  status: 'Pending',
  reservedBy: customer._id,
  indentNumber,
  poNumber: '-',
  ...over,
});

const product = (skuCode) => ProductKoken.create({
  skuCode, availableForSale: 0, totalAvailableQuantity: 0, bookedQuantity: 0,
});

const arrive = async (p, units) => {
  await ProductKoken.updateOne(
    { _id: p._id },
    { $inc: { availableForSale: units, totalAvailableQuantity: units } },
  );
  await StockBalance.deleteMany({ skuCode: p.skuCode });
  await StockBalance.create({
    skuCode: p.skuCode, brand: 'Koken', location: new mongoose.Types.ObjectId(),
    locationCode: 'MAIN', onHand: units, reserved: 0,
  });
};

const line = (customer, orderId, skuCode, over = {}) => Order.create({
  orderId,
  lineSeq: 0,
  brand: 'Koken',
  user: customer._id,
  status: 'PO Received',
  skuCode,
  requestedQty: 30,
  bookedQty: 50,
  confirmedQty: 30,
  pendingQty: 20,
  poNumber: 'PO-1025',
  poGeneratedAt: new Date(),
  stockState: 'consumed',
  ...over,
});

describe('a conversion announces itself', () => {
  test('a PARTIAL conversion says what was booked and what is still on indent', async () => {
    const customer = await customerFor();
    const p = await product('SKU-P');
    await line(customer, 'BO-2026-000900', 'SKU-P');
    await openIndent(customer, p, 20, 'PI-2026-000900');

    // Only 8 of the 20 arrive.
    await arrive(p, 8);
    await processAvailableIndents(['SKU-P']);

    assert.equal(announced.length, 1, 'one announcement for one conversion');
    const [event] = announced;
    assert.equal(event.orderId, 'BO-2026-000900', 'the ORIGINAL booking, not a new one');
    assert.equal(event.created, false, 'allocated onto a live booking');
    assert.deepEqual(event.skuCodes, ['SKU-P']);
    assert.deepEqual(event.lines, [{
      skuCode: 'SKU-P',
      quantity: 8,
      remaining: 12,
      indentNumber: 'PI-2026-000900',
    }]);
    assert.ok(event.at, 'carries when it happened');

    // And the announcement is true: the booking holds the 8, the indent keeps
    // the 12, under the same booking id and the same PO.
    const row = await Order.findOne({ orderId: 'BO-2026-000900' }).lean();
    assert.equal(row.confirmedQty, 38);
    assert.equal(row.pendingQty, 12);
    assert.equal(row.bookedQty, 50, 'what the customer ordered never changes');
    assert.equal(row.poNumber, 'PO-1025');
    const indent = await Reservation.findOne({}).lean();
    assert.equal(indent.quantity, 12);
    assert.equal(indent.status, 'Partially Confirmed');
    assert.deepEqual(await Order.distinct('orderId'), ['BO-2026-000900'], 'no duplicate booking');
  });

  test('a WHOLE conversion reports nothing remaining, and closes the indent', async () => {
    const customer = await customerFor();
    const p = await product('SKU-W');
    await line(customer, 'BO-2026-000901', 'SKU-W');
    await openIndent(customer, p, 20, 'PI-2026-000901');

    await arrive(p, 20);
    await processAvailableIndents(['SKU-W']);

    assert.equal(announced.length, 1);
    assert.deepEqual(announced[0].lines, [{
      skuCode: 'SKU-W', quantity: 20, remaining: 0, indentNumber: 'PI-2026-000901',
    }]);
    const indent = await Reservation.findOne({}).lean();
    assert.equal(indent.status, 'Confirmed', 'taken whole, so it closes');
    // Its `quantity` is left as it was: on a closed indent that figure is the
    // record of what was indented, not a live remainder. `remaining: 0` on the
    // announcement is what says nothing is still waiting.
    assert.equal(indent.quantity, 20);
  });

  test('a MANUAL assignment announces the same way the automatic pass does', async () => {
    const customer = await customerFor();
    const p = await product('SKU-M');
    await line(customer, 'BO-2026-000902', 'SKU-M');
    const indent = await openIndent(customer, p, 20, 'PI-2026-000902');

    await arrive(p, 15);
    // Indent Stock Assignment: 6 of the 15 put on this indent by hand.
    await assignToIndent({ indentId: indent._id, quantity: 6, actor: null, req: null });

    assert.equal(announced.length, 1, 'the manual path reaches the bus too');
    assert.equal(announced[0].orderId, 'BO-2026-000902');
    assert.deepEqual(announced[0].lines, [{
      skuCode: 'SKU-M', quantity: 6, remaining: 14, indentNumber: 'PI-2026-000902',
    }]);
  });

  test('an indent with no booking left becomes one, and says so with created: true', async () => {
    const customer = await customerFor();
    const p = await product('SKU-N');
    // No order rows at all for BO-2026-000903: the booking was never written
    // (nothing was in stock) and the indent stands alone.
    await openIndent(customer, p, 10, 'PI-2026-000903');

    await arrive(p, 10);
    await processAvailableIndents(['SKU-N']);

    assert.equal(announced.length, 1);
    assert.equal(announced[0].created, true, 'the desk gains a row, not just a figure');
    assert.deepEqual(announced[0].lines, [{
      skuCode: 'SKU-N', quantity: 10, remaining: 0, indentNumber: 'PI-2026-000903',
    }]);
    // Under its own indent's booking id, so the booking reference is kept.
    assert.equal(announced[0].orderId, 'BO-2026-000903');
  });

  test('nothing to convert announces nothing', async () => {
    const customer = await customerFor();
    const p = await product('SKU-Z');
    await line(customer, 'BO-2026-000904', 'SKU-Z');
    await openIndent(customer, p, 20, 'PI-2026-000904');

    // No stock arrived.
    await processAvailableIndents(['SKU-Z']);
    assert.deepEqual(announced, [], 'a pass that allocates nothing is not a change');
  });

  test('a listener that throws cannot undo a conversion', async () => {
    resetBus();
    onEvent(EVENTS.INDENT_CONVERTED, () => { throw new Error('subscriber is broken'); });

    const customer = await customerFor();
    const p = await product('SKU-T');
    await line(customer, 'BO-2026-000905', 'SKU-T');
    await openIndent(customer, p, 20, 'PI-2026-000905');

    await arrive(p, 5);
    await processAvailableIndents(['SKU-T']);

    const row = await Order.findOne({ orderId: 'BO-2026-000905' }).lean();
    assert.equal(row.confirmedQty, 35, 'the stock and the rows are already written');
    assert.equal(row.pendingQty, 15);
  });
});
