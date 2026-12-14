/**
 * The allocation rule, as arithmetic.
 *
 * `utils/bookingAllocation.js` is pure, so this needs no database, no server
 * and no fixtures — which is the point of having split it out. Every row of
 * the two tables in the remediation brief (§8 reduction, §9 increase) appears
 * here literally, so a future change that disagrees with the brief fails
 * against the brief rather than against someone's recollection of it.
 */

import test, { describe } from 'node:test';
import assert from 'node:assert/strict';

import { allocateLineChange } from '../utils/bookingAllocation.js';

/** The two numbers that matter, for a compact table. */
const splitOf = (args) => {
  const r = allocateLineChange(args);
  return { confirmed: r.confirmed, indent: r.indent, released: r.released, reserved: r.reserved };
};

describe('§3 a fresh confirmation is the same rule with nothing held yet', () => {
  // available / requested / expected booked / expected indent — the brief's
  // first table, which the confirmation path performs atomically. Stated here
  // too so the two can be seen to agree.
  const TABLE = [
    [20, 18, 18, 0],
    [20, 19, 19, 0],
    [20, 20, 20, 0],
    [20, 25, 20, 5],
    [0, 10, 0, 10],
  ];

  for (const [available, requested, booked, indent] of TABLE) {
    test(`available ${available}, requested ${requested} -> ${booked} booked, ${indent} indent`, () => {
      const r = allocateLineChange({
        previousConfirmed: 0, previousIndent: 0, newTotal: requested, available,
      });
      assert.equal(r.confirmed, booked);
      assert.equal(r.indent, indent);
      assert.equal(r.reserved, booked, 'newly reserved must equal what was booked');
      assert.equal(r.released, 0);
    });
  }

  test('sufficient stock never produces an indent', () => {
    for (let q = 1; q <= 20; q += 1) {
      const r = allocateLineChange({ newTotal: q, available: 20 });
      assert.equal(r.indent, 0, `requesting ${q} of 20 raised an indent`);
      assert.equal(r.confirmed, q);
    }
  });
});

describe('§8 a reduction cancels the indent before it releases stock', () => {
  // The brief's table: a line of 5 = 3 booked + 2 indent, reduced step by step.
  // `released` is the INCREMENTAL release for that single operation.
  const steps = [
    { to: 4, confirmed: 3, indent: 1, released: 0 },
    { to: 3, confirmed: 3, indent: 0, released: 0 },
    { to: 2, confirmed: 2, indent: 0, released: 1 },
    { to: 1, confirmed: 1, indent: 0, released: 1 },
    { to: 0, confirmed: 0, indent: 0, released: 1 },
  ];

  test('each step from the previous state matches the brief', () => {
    let state = { confirmed: 3, indent: 2 };
    for (const step of steps) {
      const r = allocateLineChange({
        previousConfirmed: state.confirmed,
        previousIndent: state.indent,
        newTotal: step.to,
        available: 0,
      });
      assert.equal(r.confirmed, step.confirmed, `-> ${step.to}: booked`);
      assert.equal(r.indent, step.indent, `-> ${step.to}: indent`);
      assert.equal(r.released, step.released, `-> ${step.to}: stock released`);
      state = { confirmed: r.confirmed, indent: r.indent };
    }
  });

  test('a reduction reserves nothing, however much stock is free', () => {
    const r = allocateLineChange({
      previousConfirmed: 3, previousIndent: 2, newTotal: 4, available: 1000,
    });
    assert.equal(r.reserved, 0, 'a reduction took stock off the shelf');
    assert.deepEqual(splitOf({
      previousConfirmed: 3, previousIndent: 2, newTotal: 4, available: 1000,
    }), { confirmed: 3, indent: 1, released: 0, reserved: 0 });
  });

  test('a release never exceeds what the line actually held', () => {
    const r = allocateLineChange({
      previousConfirmed: 3, previousIndent: 2, newTotal: 0, available: 0,
    });
    assert.equal(r.released, 3);
    assert.equal(r.indentCancelled, 2);
  });
});

describe('§9 an increase takes available stock against the increase only', () => {
  test('the brief\'s example: 5 -> 10 with 3 free reserves exactly 3', () => {
    const r = allocateLineChange({
      previousConfirmed: 5, previousIndent: 0, newTotal: 10, available: 3,
    });
    assert.equal(r.confirmed, 8);
    assert.equal(r.indent, 2);
    assert.equal(r.reserved, 3, 'more or fewer than the available units were reserved');
    assert.equal(r.released, 0);
  });

  test('an existing indent is preserved, not filled from the new stock', () => {
    // 3 booked + 2 indent, raised to 8 with 4 units free. The +3 takes 3 of
    // them; the 2 already waiting stay waiting — filling those is the
    // allocation service's job, decided across every booking by date.
    const r = allocateLineChange({
      previousConfirmed: 3, previousIndent: 2, newTotal: 8, available: 4,
    });
    assert.equal(r.confirmed, 6);
    assert.equal(r.indent, 2);
    assert.equal(r.reserved, 3);
    assert.equal(r.indentCancelled, 0);
  });

  test('with no stock at all the whole increase becomes indent', () => {
    const r = allocateLineChange({
      previousConfirmed: 4, previousIndent: 1, newTotal: 9, available: 0,
    });
    assert.equal(r.confirmed, 4, 'an increase disturbed the existing reservation');
    assert.equal(r.indent, 5);
    assert.equal(r.short, 4);
  });
});

describe('the identity holds for every combination', () => {
  test('confirmed + indent === the requested total, and no figure goes negative', () => {
    for (let held = 0; held <= 6; held += 1) {
      for (let waiting = 0; waiting <= 6; waiting += 1) {
        for (let target = 0; target <= 14; target += 1) {
          for (const available of [0, 1, 5, 50]) {
            const r = allocateLineChange({
              previousConfirmed: held, previousIndent: waiting, newTotal: target, available,
            });
            const where = `held ${held}, waiting ${waiting}, target ${target}, free ${available}`;
            assert.equal(r.confirmed + r.indent, target, `identity broken: ${where}`);
            for (const [key, value] of Object.entries(r)) {
              assert.ok(value >= 0, `${key} went negative: ${where}`);
            }
            assert.ok(r.reserved <= available, `reserved more than was free: ${where}`);
            assert.ok(r.released <= held, `released more than was held: ${where}`);
            assert.ok(r.indentCancelled <= waiting, `cancelled more indent than existed: ${where}`);
            assert.ok(
              !(r.reserved > 0 && r.released > 0),
              `one change both reserved and released: ${where}`,
            );
          }
        }
      }
    }
  });

  test('a no-op change moves nothing', () => {
    const r = allocateLineChange({
      previousConfirmed: 3, previousIndent: 2, newTotal: 5, available: 100,
    });
    assert.deepEqual(splitOf({
      previousConfirmed: 3, previousIndent: 2, newTotal: 5, available: 100,
    }), { confirmed: 3, indent: 2, released: 0, reserved: 0 });
    assert.equal(r.indentCancelled, 0);
    assert.equal(r.indentRaised, 0);
  });

  test('rubbish input reads as zero rather than NaN', () => {
    const r = allocateLineChange({
      previousConfirmed: undefined, previousIndent: null, newTotal: '7', available: '3',
    });
    assert.equal(r.confirmed, 3);
    assert.equal(r.indent, 4);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// THE SHIPPED FLOOR — utils/shippedQuantity.js
//
// Pure derivation from fields the Order line already carries. These assert the
// one claim the floor rests on: that "what has shipped" is answerable WITHOUT a
// new column, including when a line and its allocations are at different stages.
// ════════════════════════════════════════════════════════════════════════════

const { baseQtyOf, shippedQtyOf, shippedFloorError } = await import('../utils/shippedQuantity.js');

describe('shipped quantity', () => {
  test('a line with no allocations is all base quantity', () => {
    assert.equal(baseQtyOf({ confirmedQty: 20 }), 20);
  });

  test('allocations are carved out of confirmedQty, not added to it', () => {
    const row = { confirmedQty: 20, allocations: [{ quantity: 5 }, { quantity: 3 }] };
    assert.equal(baseQtyOf(row), 12);
  });

  test('nothing has shipped while the line is still being prepared', () => {
    assert.equal(shippedQtyOf({ confirmedQty: 20, status: 'PO Received' }), 0);
    assert.equal(shippedQtyOf({ confirmedQty: 20, status: 'Ready for Dispatch' }), 0);
  });

  test('a dispatched or delivered line has shipped its base quantity', () => {
    assert.equal(shippedQtyOf({ confirmedQty: 20, status: 'Dispatched' }), 20);
    assert.equal(shippedQtyOf({ confirmedQty: 20, status: 'Delivered' }), 20);
  });

  test('an allocation ships on its own clock, ahead of its line', () => {
    const row = {
      confirmedQty: 20, status: 'PO Received',
      allocations: [{ quantity: 5, status: 'Dispatched' }, { quantity: 3, status: 'PO Received' }],
    };
    // The line has sent nothing of its own; one allocation of 5 has gone.
    assert.equal(shippedQtyOf(row), 5);
  });

  test('a dispatched line with an undispatched allocation ships only the base', () => {
    const row = {
      confirmedQty: 20, status: 'Dispatched',
      allocations: [{ quantity: 5, status: 'PO Received' }],
    };
    assert.equal(shippedQtyOf(row), 15);
  });

  test('a cancelled allocation has shipped nothing — its units went back', () => {
    const row = {
      confirmedQty: 20, status: 'Dispatched',
      allocations: [{ quantity: 5, status: 'Cancelled' }],
    };
    assert.equal(shippedQtyOf(row), 15);
  });

  test('the floor refuses a reduction below what shipped, and nothing else', () => {
    const row = { skuCode: 'X-1', confirmedQty: 20, status: 'Dispatched' };
    assert.equal(shippedFloorError(row, 20), null, 'no change is not a reduction');
    assert.equal(shippedFloorError(row, 25), null, 'an increase is always fine');
    assert.match(String(shippedFloorError(row, 19)), /already been dispatched/);
    assert.match(String(shippedFloorError(row, 0)), /X-1/);
  });

  test('a line that has shipped nothing has no floor at all', () => {
    const row = { skuCode: 'X-2', confirmedQty: 20, status: 'PO Received' };
    assert.equal(shippedFloorError(row, 0), null);
  });

  test('malformed rows never produce a negative floor', () => {
    assert.equal(shippedQtyOf({}), 0);
    assert.equal(shippedQtyOf({ confirmedQty: -5, status: 'Dispatched' }), 0);
    assert.equal(baseQtyOf({ confirmedQty: 2, allocations: [{ quantity: 9 }] }), 0);
  });
});
