/**
 * The view-only audit, run automatically.
 *
 * `scripts/verify-view-only.js` is the real check; this is what makes it run
 * under `npm test` instead of only when somebody remembers the command. The
 * script that nobody runs is the script that is already failing.
 *
 * See its header for what it proves and how. In short: a View tick must
 * authorise no write anywhere, and a View tick on a SCREEN must authorise at
 * least one read - the two halves of "View only means view only, and View
 * shows the data".
 */

import test, { describe } from 'node:test';
import assert from 'node:assert/strict';

import { auditViewOnly } from '../scripts/verify-view-only.js';

describe('view-only verification', () => {
  const { failures, sharedWrites, cells } = auditViewOnly();

  test('a View tick authorises no write, and every View screen can read', () => {
    assert.deepEqual(failures, []);
  });

  test('the audit actually looked at something', () => {
    assert.ok(cells.length > 10, `only ${cells.length} cells scanned`);
  });

  /**
   * NOT a failure, and deliberately so: a handful of cells still spell two
   * WRITE actions with one key, so ticking Edit also grants Create. That is a
   * real gap and a known one - closing it needs a per-action key for each, by
   * the same `legacy<Action>` mechanism the View split used. This pins the
   * list so the number can only go down, and so that adding a new cell with
   * the same shape is noticed.
   */
  test('the cells whose write actions still share a key are the known ones', () => {
    assert.deepEqual([...sharedWrites].sort(), [
      'customer_portal.booking_history: approve and delete share manage_orders',
      'inventory.adjustments: create and edit share adjust_stock',
      'inventory.brands: create and delete share configure_inventory',
      'inventory.brands: create and edit share configure_inventory',
      'inventory.brands: delete and edit share configure_inventory',
      'inventory.counts: create and edit share perform_count',
      'inventory.master: create and edit share manage_inventory_master',
      'inventory.product_content: create and delete share manage_inventory_master',
      'inventory.product_content: create and edit share manage_inventory_master',
      'inventory.product_content: delete and edit share manage_inventory_master',
    ]);
  });
});
