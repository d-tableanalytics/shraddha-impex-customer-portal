/**
 * Price changes in the SKU Activity Log.
 *
 * The brief: every pricing modification recorded with its previous price, its
 * updated price, who made it and when. Four properties carry that, and each is
 * a place this could go wrong rather than a restatement of the code:
 *
 *   1. A save writes one history row PER TIER, with the figure it replaced.
 *      `Product.prices` is overwritten in place, so a previous price that was
 *      not written down at the moment of the change is gone for good.
 *
 *   2. null is not zero, in both directions. A tier given its first price and
 *      a tier having its price removed are different events from a price of
 *      ₹0.00, which config/pricing.js treats as "not a price" so a picklist
 *      never quotes a free line.
 *
 *   3. THE AMOUNTS DO NOT REACH THE SHARED AUDIT LOG. That collection is read
 *      by the Employee Portal's HRMS audit screen on no pricing permission at
 *      all (§20). The audit entry names the tiers; the figures live only in
 *      the pricing-gated history.
 *
 *   4. The Activity Log admits those rows on a PRICING permission, not on the
 *      VIEW_STOCK_LEDGER its routes are behind — which the warehouse holds.
 *      The gate is in the service, so an ungated reader's response does not
 *      contain the amounts at all, rather than containing them unrendered.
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

const { ProductKoken, ProductBIX } = await import('../models/Product.js');
const { default: SkuPriceChange } = await import('../models/SkuPriceChange.js');
const { default: AuditLog } = await import('../models/AuditLog.js');
const { updateSkuPricing } = await import('../modules/inventory/skuPricing.service.js');
const { getActivity } = await import('../modules/inventory/activity.service.js');
const { getSkuActivity, listActivityTypes } = await import('../modules/inventory/activity.controller.js');

const ADMIN = {
  _id: new mongoose.Types.ObjectId(), name: 'Asha Admin', role: 'Super Admin',
};
// Holds MANAGE_PRICING and VIEW_STOCK_LEDGER — the reader this screen's price
// rows are for.
const INVENTORY_MANAGER = {
  _id: new mongoose.Types.ObjectId(), name: 'Imran Manager', role: 'Inventory Manager',
  brandAccess: { koken: true, bix: true },
};
// Holds VIEW_STOCK_LEDGER and NO pricing permission. The whole point of the
// gate: this account can open the Activity Log.
const WAREHOUSE = {
  _id: new mongoose.Types.ObjectId(), name: 'Wasim Warehouse', role: 'Warehouse User',
  brandAccess: { koken: true, bix: true },
};

const BRANDS = ['Koken', 'BIX'];

before(async () => { await startTestMongo(); });
after(async () => { await stopTestMongo(); });
beforeEach(async () => {
  await clearCollections();
  await ProductKoken.create({
    skuCode: 'K-1', msilCode: 'M-1', availableForSale: 40, totalAvailableQuantity: 40,
    prices: { trader: 100, endUser: 150 },
  });
  await ProductBIX.create({ skuCode: 'B-1', availableForSale: 9, totalAvailableQuantity: 9 });
});

const call = async (handler, req) => {
  const res = { statusCode: 200, payload: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.payload = b; return res; };
  const full = {
    body: {}, params: {}, query: {}, headers: {}, method: 'GET', originalUrl: '/test', ...req,
  };
  let err = null;
  await handler(full, res, (e) => { err = e; });
  if (err) throw err;
  return res;
};

const priceRows = (records) => records.filter((r) => r.activityType === 'PRICE_UPDATED');

describe('what a price change writes down', () => {
  test('one row per tier changed, each with the figure it replaced', async () => {
    const before = Date.now();
    await updateSkuPricing({
      skuCode: 'K-1', brand: 'Koken',
      prices: { trader: 120.5, endUser: 175 },
      actor: ADMIN,
      req: { method: 'PUT', originalUrl: '/api/v1/inventory/items/K-1/pricing' },
    });

    const rows = await SkuPriceChange.find({ skuCode: 'K-1' }).sort({ tier: 1 }).lean();
    assert.equal(rows.length, 2, 'two tiers changed, two rows');

    const byTier = Object.fromEntries(rows.map((r) => [r.tier, r]));
    assert.deepEqual(
      { from: byTier.trader.previousPrice, to: byTier.trader.newPrice },
      { from: 100, to: 120.5 },
    );
    assert.deepEqual(
      { from: byTier.endUser.previousPrice, to: byTier.endUser.newPrice },
      { from: 150, to: 175 },
    );

    // Who and when.
    assert.equal(String(byTier.trader.user), String(ADMIN._id));
    assert.equal(byTier.trader.userName, 'Asha Admin', 'the name is snapshot, not populated');
    assert.equal(byTier.trader.source, 'inventory-master');
    assert.ok(byTier.trader.createdAt.getTime() >= before);
  });

  test('a tier left alone writes nothing', async () => {
    await updateSkuPricing({
      skuCode: 'K-1', brand: 'Koken', prices: { trader: 120.5 }, actor: ADMIN, req: {},
    });
    const rows = await SkuPriceChange.find({ skuCode: 'K-1' }).lean();
    assert.deepEqual(rows.map((r) => r.tier), ['trader']);
  });

  test('a first price and a removed price are recorded as null, never as 0', async () => {
    // msil had no price on file; trader had 100.
    await updateSkuPricing({
      skuCode: 'K-1', brand: 'Koken', prices: { msil: 90, trader: null }, actor: ADMIN, req: {},
    });
    const rows = await SkuPriceChange.find({ skuCode: 'K-1' }).lean();
    const byTier = Object.fromEntries(rows.map((r) => [r.tier, r]));

    assert.equal(byTier.msil.previousPrice, null, 'added: nothing on file before');
    assert.equal(byTier.msil.newPrice, 90);
    assert.equal(byTier.trader.previousPrice, 100);
    assert.equal(byTier.trader.newPrice, null, 'removed: no price on file after');

    // The distinction the picklist depends on.
    assert.notEqual(byTier.msil.previousPrice, 0);
    assert.notEqual(byTier.trader.newPrice, 0);
  });

  test('the shared audit log still records the change and still carries no amounts', async () => {
    await updateSkuPricing({
      skuCode: 'K-1', brand: 'Koken', prices: { trader: 999.99 }, actor: ADMIN, req: {},
    });

    const entries = await AuditLog.find({ action: 'SKU Pricing Updated' }).lean();
    assert.equal(entries.length, 1, 'the audit entry is not replaced by the history row');

    const text = JSON.stringify(entries[0]);
    assert.ok(/Trader/.test(text), 'it still names the tier');
    assert.ok(!text.includes('999.99'), 'but not the new price');
    assert.ok(!/\b100\b/.test(text), 'and not the old one');
  });
});

describe('the Activity Log, for a reader who may see prices', () => {
  beforeEach(async () => {
    await updateSkuPricing({
      skuCode: 'K-1', brand: 'Koken', prices: { trader: 120.5 }, actor: ADMIN, req: {},
    });
  });

  test('the row carries previous price, updated price, who and when', async () => {
    const { records } = await getActivity({
      skuCode: 'K-1', brands: BRANDS, canSeePricing: true,
    });
    const [row] = priceRows(records);
    assert.ok(row, 'the price change is on the feed');

    assert.equal(row.label, 'Price Update');
    assert.equal(row.details.priceTier, 'Trader');
    assert.equal(row.details.previousPrice, 100);
    assert.equal(row.details.updatedPrice, 120.5);
    assert.equal(row.actor.name, 'Asha Admin');
    assert.ok(row.at, 'and a timestamp');
    assert.match(row.description, /Trader/);
  });

  test('it claims no stock movement of any kind', async () => {
    const { records } = await getActivity({
      skuCode: 'K-1', brands: BRANDS, canSeePricing: true,
    });
    const [row] = priceRows(records);
    assert.equal(row.affectsStock, false);
    assert.equal(row.direction, 'none');
    assert.equal(row.balanceKind, null);
    assert.equal(row.previousStock, null);
    assert.equal(row.updatedStock, null);
    // A price is not a quantity. A 0 here renders as a measurement that was
    // taken and came to nothing.
    assert.equal(row.quantity, null);
  });

  test('it shows on the cross-SKU feed too, and is brand-fenced like everything else', async () => {
    await updateSkuPricing({
      skuCode: 'B-1', brand: 'BIX', prices: { trader: 55 }, actor: ADMIN, req: {},
    });

    const all = await getActivity({ brands: BRANDS, canSeePricing: true });
    assert.deepEqual(
      priceRows(all.records).map((r) => r.skuCode).sort(),
      ['B-1', 'K-1'],
    );

    const kokenOnly = await getActivity({ brands: ['Koken'], canSeePricing: true });
    assert.deepEqual(priceRows(kokenOnly.records).map((r) => r.skuCode), ['K-1']);
  });

  test('the PRICE_UPDATED filter narrows to price rows', async () => {
    const { records, total } = await getActivity({
      skuCode: 'K-1', brands: BRANDS, canSeePricing: true, activityType: 'PRICE_UPDATED',
    });
    assert.equal(total, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].activityType, 'PRICE_UPDATED');
  });
});

describe('the gate', () => {
  beforeEach(async () => {
    await updateSkuPricing({
      skuCode: 'K-1', brand: 'Koken', prices: { trader: 120.5 }, actor: ADMIN, req: {},
    });
  });

  test('closed by default — a caller that says nothing gets no price rows', async () => {
    const { records, total } = await getActivity({ skuCode: 'K-1', brands: BRANDS });
    assert.equal(priceRows(records).length, 0);
    assert.equal(total, 0, 'and they are not counted in the total either');
  });

  test('the amounts are absent from the payload, not merely unrendered', async () => {
    const { records } = await getActivity({ skuCode: 'K-1', brands: BRANDS });
    assert.ok(!JSON.stringify(records).includes('120.5'));
  });

  test('the warehouse opens the Activity Log and sees no prices on it', async () => {
    const res = await call(getSkuActivity, { params: { sku: 'K-1' }, user: WAREHOUSE });
    assert.equal(res.statusCode, 200, 'the screen itself is still theirs to open');
    assert.equal(priceRows(res.payload.data).length, 0);
  });

  test('the inventory manager, on the same screen, sees them', async () => {
    const res = await call(getSkuActivity, { params: { sku: 'K-1' }, user: INVENTORY_MANAGER });
    const [row] = priceRows(res.payload.data);
    assert.ok(row);
    assert.equal(row.details.updatedPrice, 120.5);
  });

  test('the filter list offers Price Update only to a reader who can use it', async () => {
    const warehouse = await call(listActivityTypes, { user: WAREHOUSE });
    assert.ok(!warehouse.payload.data.some((t) => t.type === 'PRICE_UPDATED'));

    const manager = await call(listActivityTypes, { user: INVENTORY_MANAGER });
    assert.ok(manager.payload.data.some((t) => t.type === 'PRICE_UPDATED'));
    assert.ok(
      manager.payload.data.every((t) => !('pricing' in t)),
      'and the server-side gate flag is not shipped to the screen',
    );
  });
});
