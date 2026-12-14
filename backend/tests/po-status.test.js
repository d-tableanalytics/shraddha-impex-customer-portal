import test, { describe } from 'node:test';
import assert from 'node:assert/strict';

import { PO_STATUS, poStatusOf, attachPoStatus } from '../utils/poStatus.js';
import { PO_DEADLINE_DAYS } from '../utils/bookingLock.js';

/**
 * WHERE A BOOKING STANDS WITH ITS PURCHASE ORDER — the one derivation.
 *
 * Three screens ask this question and must answer it identically, so it is
 * derived once in utils/poStatus.js. What is pinned here is the PRECEDENCE,
 * and above all the distinction the column exists to draw: a booking the
 * seven-day job closed and a booking a person called off share the stored
 * status 'Cancelled'. Telling them apart is read off `autoCancelledAt` — the
 * job's own stamp — and never off `expiryState().expired`, which goes true for
 * a manual cancellation purely because time passed.
 */

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY);

const row = (over = {}) => ({
  orderId: 'BO-2026-000001',
  status: 'PO Received',
  poNumber: '-',
  date: daysAgo(1),
  autoCancelledAt: null,
  ...over,
});

describe('poStatusOf', () => {
  test('a live booking inside its window is PO Pending', () => {
    assert.equal(poStatusOf([row()]), PO_STATUS.PENDING);
  });

  test('a PO on any line wins over everything else', () => {
    const rows = [
      row({ poNumber: 'PO/2026/0001', date: daysAgo(90) }),
      row({ status: 'Cancelled' }),
    ];
    assert.equal(poStatusOf(rows), PO_STATUS.GENERATED);
  });

  test("the job's own stamp reads PO Expired", () => {
    const rows = [row({ status: 'Cancelled', autoCancelledAt: daysAgo(1) })];
    assert.equal(poStatusOf(rows), PO_STATUS.EXPIRED);
  });

  test('every line cancelled by a person reads Cancelled', () => {
    const rows = [row({ status: 'Cancelled' }), row({ status: 'Cancelled' })];
    assert.equal(poStatusOf(rows), PO_STATUS.CANCELLED);
  });

  /**
   * The regression this file exists for. `expiryState().expired` is true here
   * — the booking is older than the deadline and has no PO — so deriving the
   * column from that flag would relabel a real cancellation as an expiry, and
   * the desk would be told nobody raised a PO when in fact somebody withdrew
   * the order.
   */
  test('a manual cancellation older than the deadline still reads Cancelled', () => {
    const rows = [row({
      status: 'Cancelled',
      date: daysAgo(PO_DEADLINE_DAYS + 30),
      cancellationReason: 'Customer withdrew it',
    })];
    assert.equal(poStatusOf(rows), PO_STATUS.CANCELLED);
  });

  test('past the deadline but still live reads PO Expired before the job runs', () => {
    const rows = [row({ date: daysAgo(PO_DEADLINE_DAYS + 1) })];
    assert.equal(poStatusOf(rows), PO_STATUS.EXPIRED);
  });

  test('one cancelled line out of two leaves the booking pending', () => {
    const rows = [row({ status: 'Cancelled' }), row({ status: 'PO Received' })];
    assert.equal(poStatusOf(rows), PO_STATUS.PENDING);
  });

  test('no rows at all is PO Pending, not a throw', () => {
    assert.equal(poStatusOf([]), PO_STATUS.PENDING);
    assert.equal(poStatusOf(undefined), PO_STATUS.PENDING);
    assert.equal(poStatusOf(null), PO_STATUS.PENDING);
  });
});

describe('attachPoStatus', () => {
  test('stamps every line of a booking with the booking-level answer', () => {
    const rows = [
      row({ orderId: 'BO-A', status: 'Cancelled', autoCancelledAt: daysAgo(1) }),
      row({ orderId: 'BO-A', status: 'Cancelled', autoCancelledAt: null }),
    ];
    attachPoStatus(rows);
    assert.deepEqual(rows.map((r) => r.poStatus), [PO_STATUS.EXPIRED, PO_STATUS.EXPIRED]);
  });

  test('keeps two bookings apart', () => {
    const rows = [
      row({ orderId: 'BO-A', status: 'Cancelled' }),
      row({ orderId: 'BO-B', poNumber: 'PO/2026/0002' }),
      row({ orderId: 'BO-C' }),
    ];
    attachPoStatus(rows);
    assert.deepEqual(
      rows.map((r) => [r.orderId, r.poStatus]),
      [['BO-A', PO_STATUS.CANCELLED], ['BO-B', PO_STATUS.GENERATED], ['BO-C', PO_STATUS.PENDING]],
    );
  });

  test('a Mongoose document is stamped through set(), not by assignment', () => {
    const doc = {
      ...row({ status: 'Cancelled' }),
      _set: {},
      set(key, value) { this._set[key] = value; },
      toObject() { return {}; },
    };
    attachPoStatus([doc]);
    assert.equal(doc._set.poStatus, PO_STATUS.CANCELLED);
    assert.equal(doc.poStatus, undefined, 'must not bypass the schema with a plain assignment');
  });

  test('an empty list is returned untouched', () => {
    const rows = [];
    assert.equal(attachPoStatus(rows), rows);
  });
});
