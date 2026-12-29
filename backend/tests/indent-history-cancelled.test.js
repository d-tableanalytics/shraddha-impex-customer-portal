/**
 * CANCELLED INDENTS STAY VISIBLE — GET /reservations/pending?include=cancelled
 *
 * An indent closed with its booking used to vanish from Indent History: the
 * endpoint served 'Pending' and 'Partially Confirmed' and nothing else, so the
 * customer asking what became of their shortfall had nothing to point at and
 * the desk could not show them.
 *
 * The widening is OPT-IN, and these pin both halves of that:
 *
 *   WITHOUT the flag   the queue, exactly as before. The customer's selection
 *                      list and the "Indent" badge on Booking History are built
 *                      from this call, and a cancelled line in either would be
 *                      a bug — so the DEFAULT must not move.
 *   WITH the flag      the closed indents as well. 'Expired' rides along with
 *                      'Cancelled' because which word a closed indent carries
 *                      depends only on whether a person or the 7-day job shut
 *                      it, and showing one while hiding the other is an
 *                      arbitrary half-answer.
 *
 * The ownership fence is tested too: opting in must not become a way to read
 * another customer's cancelled indents.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { startTestMongo, stopTestMongo, clearCollections, syncIndexes } from './helpers/mongo.js';

// The controller reaches the live socket server and the mailer through its
// import graph; both are stubbed before it is loaded, and it is then imported
// dynamically so the stubs are in place first. Same pattern as
// tests/sales-desk-search.test.js.
mock.module(new URL('../server.js', import.meta.url).href, {
  namedExports: { io: { emit: () => {}, to: () => ({ emit: () => {} }) } },
});
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: { sendEmail: async () => true },
});

const { default: Reservation } = await import('../models/Reservation.js');
const { default: Order } = await import('../models/Order.js');
const { ProductKoken } = await import('../models/Product.js');
const { getPendingReservations } = await import('../modules/reservations/reservation.controller.js');

const CUSTOMER = new mongoose.Types.ObjectId();
const OTHER = new mongoose.Types.ObjectId();

const OWNER = { _id: CUSTOMER, role: 'Customer', status: 'Active', brandAccess: { koken: true } };
const OTHER_OWNER = { _id: OTHER, role: 'Customer', status: 'Active', brandAccess: { koken: true } };
const ADMIN = { _id: new mongoose.Types.ObjectId(), role: 'Super Admin', permissions: ['*'], status: 'Active' };

before(async () => {
  await startTestMongo();
  await syncIndexes(Reservation, Order, ProductKoken);
});
after(async () => { await stopTestMongo(); });

const call = async (user, query = {}) => {
  const res = { statusCode: 200, payload: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.payload = b; return res; };
  let err = null;
  await getPendingReservations({ user, query, params: {}, body: {} }, res, (e) => { err = e; });
  assert.equal(err, null, String(err));
  assert.equal(res.statusCode, 200);
  return res.payload.data;
};

/** The SKU codes the call returns, sorted — enough to say which rows came back. */
const codes = (rows) => rows.map((r) => r.skuCode).sort();

let product;

beforeEach(async () => {
  await clearCollections();
  product = await ProductKoken.create({
    skuCode: 'SKU-OPEN', availableForSale: 5, totalAvailableQuantity: 5, bookedQuantity: 0,
  });

  const line = (skuCode, status, customerId = CUSTOMER, extra = {}) => ({
    reservationId: `RES-${skuCode}-${status}`,
    customerId,
    productId: product._id,
    skuCode,
    quantity: 4,
    expiryDate: new Date(Date.now() + 7 * 864e5),
    reservedBy: customerId,
    status,
    indentNumber: 'PI-2026-000501',
    ...extra,
  });

  await Reservation.create([
    line('SKU-OPEN', 'Pending'),
    line('SKU-PART', 'Partially Confirmed'),
    line('SKU-CANX', 'Cancelled', CUSTOMER, {
      cancelledAt: new Date('2026-12-10T05:00:00Z'),
      cancellationReason: 'Booking BO-2026-000501 cancelled by the desk',
    }),
    line('SKU-GONE', 'Expired'),
    // Statuses that are neither open nor closed indents: they must stay out
    // of both answers, or the screen starts listing the selection list.
    line('SKU-DRAFT', 'Draft'),
    line('SKU-DONE', 'Confirmed'),
  ]);
});

describe('without the flag — the indent queue, unchanged', () => {
  test('only the open statuses come back', async () => {
    assert.deepEqual(codes(await call(OWNER)), ['SKU-OPEN', 'SKU-PART']);
  });

  test('an unrecognised include value changes nothing', async () => {
    assert.deepEqual(codes(await call(OWNER, { include: 'everything' })), ['SKU-OPEN', 'SKU-PART']);
  });
});

describe('with include=cancelled — the closed ones as well', () => {
  test('cancelled and expired join the open indents', async () => {
    assert.deepEqual(
      codes(await call(OWNER, { include: 'cancelled' })),
      ['SKU-CANX', 'SKU-GONE', 'SKU-OPEN', 'SKU-PART'],
    );
  });

  test('a cancelled line carries when and why, so the screen can say so', async () => {
    const rows = await call(OWNER, { include: 'cancelled' });
    const cancelled = rows.find((r) => r.skuCode === 'SKU-CANX');
    assert.equal(cancelled.status, 'Cancelled');
    assert.ok(cancelled.cancelledAt, 'cancelledAt should ride along');
    assert.match(cancelled.cancellationReason, /cancelled by the desk/);
  });

  test('Draft and Confirmed are still not indents', async () => {
    const got = codes(await call(OWNER, { include: 'cancelled' }));
    assert.ok(!got.includes('SKU-DRAFT'));
    assert.ok(!got.includes('SKU-DONE'));
  });

  test('a list of values is read, not only the bare word', async () => {
    assert.ok(codes(await call(OWNER, { include: 'foo, Cancelled' })).includes('SKU-CANX'));
  });
});

describe('the ownership fence still holds', () => {
  test('another customer sees none of these, flag or no flag', async () => {
    assert.deepEqual(await call(OTHER_OWNER, { include: 'cancelled' }), []);
  });

  test('staff see every customer’s closed indents', async () => {
    assert.ok(codes(await call(ADMIN, { include: 'cancelled' })).includes('SKU-CANX'));
  });
});
