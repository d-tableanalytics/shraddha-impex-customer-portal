#!/usr/bin/env node
/**
 * Which SKUs cannot have their availability history reconstructed, and by how
 * much they are out.
 *
 * WHAT THIS ANSWERS, AND HOW IT DIFFERS FROM stock:reconcile
 * ----------------------------------------------------------
 * `npm run stock:reconcile` asks whether the four stores agree about stock
 * TODAY. This asks a different question: can the Activity Log's new
 * Previous/Remaining Available columns be trusted on this SKU, and how far
 * back?
 *
 * Those columns are reconstructed by replaying a SKU's recorded movements
 * backwards from the product document (utils/stockTrail.js). Where the ledger
 * holds every movement, the replay lands on zero and every row is exact. Where
 * movements are missing — this deployment carries a known outbox gap of 495
 * order lines — the replay lands somewhere else, and the difference is a
 * MEASUREMENT of the hole rather than an estimate of it.
 *
 * So the residual this reports is a real quantity with a real meaning: units
 * of stock that moved at some point with no movement recorded against them.
 *
 * STRICTLY READ-ONLY. The write seal (scripts/lib/guard.js) is installed with
 * no writable collections before any connection is opened, so every mutating
 * driver call throws. There is no --apply mode and nothing here repairs
 * anything: the brief is explicit that historical records must not be
 * silently rewritten, and a hole in the history is a question for a person,
 * not a number to invent.
 *
 * USAGE
 *   node scripts/audit-activity-history.js                    every SKU with history
 *   node scripts/audit-activity-history.js --limit 200        the 200 busiest
 *   node scripts/audit-activity-history.js --sku 115.100-10   one SKU
 *   node scripts/audit-activity-history.js --csv out.csv --json out.json
 *   node scripts/audit-activity-history.js --broken-only      only SKUs with a problem
 */

import fs from 'node:fs';
import process from 'node:process';
import mongoose from 'mongoose';
import { sealDatabase, resolveUri, makeArgs } from './lib/guard.js';

const args = makeArgs();
const ONLY_SKU = args.val('sku');
const LIMIT = Number(args.val('limit')) || 0;
const CSV_OUT = args.val('csv');
const JSON_OUT = args.val('json');
const BROKEN_ONLY = args.has('broken-only');

// No writable collections. This run cannot touch live data even by accident.
sealDatabase([]);

const PHYSICAL = 'PHYSICAL';

/**
 * Replay one SKU's movements backwards from its product document.
 *
 * Deliberately a local reimplementation of the walk in utils/stockTrail.js
 * rather than an import of it: that module is built for one request at a time
 * and would issue a product lookup and an indent query per SKU. Here the whole
 * catalogue is in hand already, so the walk is pure arithmetic over rows that
 * have been fetched in bulk. The RULE is identical, which is what matters —
 * physical movements move on-hand, allocation movements move reserved, and
 * availability is the difference.
 */
const replay = (product, movements) => {
  let onHand = product.totalAvailableQuantity ?? 0;
  let reserved = product.bookedQuantity ?? 0;
  let available = product.availableForSale ?? 0;

  let unreliableFrom = null;
  let firstAt = null;
  let lastAt = null;

  for (const m of movements) {
    const qty = m.quantity ?? 0;
    if (!firstAt || (m.effectiveDate && m.effectiveDate < firstAt)) firstAt = m.effectiveDate;
    if (!lastAt || (m.effectiveDate && m.effectiveDate > lastAt)) lastAt = m.effectiveDate;

    if (m.movementClass === PHYSICAL) {
      onHand -= qty;
      available -= qty;
    } else {
      reserved -= qty;
      available += qty;
    }
    // The moment the reconstruction becomes impossible. Rows older than this
    // carry figures the screen refuses to print.
    if (unreliableFrom === null && (onHand < 0 || reserved < 0)) {
      unreliableFrom = m.effectiveDate ?? null;
    }
  }

  return { onHand, reserved, available, unreliableFrom, firstAt, lastAt };
};

const main = async () => {
  await mongoose.connect(resolveUri());
  const db = mongoose.connection.db;

  console.log('\nActivity Log — availability history audit');
  console.log('='.repeat(78));
  console.log('READ-ONLY. Nothing is written and nothing is repaired.\n');

  const productFilter = ONLY_SKU ? { skuCode: ONLY_SKU } : {};
  const products = await db.collection('products')
    .find(productFilter, {
      projection: {
        skuCode: 1, brand: 1, description: 1,
        totalAvailableQuantity: 1, bookedQuantity: 1, availableForSale: 1,
      },
    })
    .toArray();

  const bySku = new Map(products.map((p) => [p.skuCode, p]));
  console.log(`Products in scope: ${products.length.toLocaleString('en-IN')}`);

  // Which SKUs have any ledger history at all. A SKU with none cannot have an
  // inconsistent one — it simply predates the ledger, which is a different
  // finding and is counted separately.
  const counts = await db.collection('stockmovements').aggregate([
    ...(ONLY_SKU ? [{ $match: { skuCode: ONLY_SKU } }] : []),
    { $group: { _id: '$skuCode', n: { $sum: 1 } } },
    { $sort: { n: -1 } },
    ...(LIMIT ? [{ $limit: LIMIT }] : []),
  ], { allowDiskUse: true }).toArray();

  console.log(`SKUs with ledger history: ${counts.length.toLocaleString('en-IN')}\n`);

  const rows = [];
  let scanned = 0;

  for (const { _id: skuCode, n } of counts) {
    const product = bySku.get(skuCode);
    scanned += 1;
    if (scanned % 500 === 0) process.stdout.write(`  ...${scanned}/${counts.length}\r`);

    if (!product) {
      rows.push({
        skuCode, brand: null, movements: n, status: 'NO_PRODUCT',
        note: 'Movements exist for a SKU that is not in the product master.',
        residualAvailable: null, residualOnHand: null, residualReserved: null,
        invariantHolds: null, unreliableFrom: null,
        physical: null, reserved: null, available: null,
      });
      continue;
    }

    const movements = await db.collection('stockmovements')
      .find({ skuCode }, {
        projection: { quantity: 1, movementClass: 1, effectiveDate: 1, transactionId: 1 },
      })
      .sort({ effectiveDate: -1, transactionId: -1 })
      .toArray();

    const r = replay(product, movements);

    const physical = product.totalAvailableQuantity ?? 0;
    const reserved = product.bookedQuantity ?? 0;
    const available = product.availableForSale ?? 0;
    const invariantHolds = available + reserved === physical;
    const reconciles = r.onHand === 0 && r.reserved === 0 && r.available === 0;

    let status = 'OK';
    if (!reconciles && !invariantHolds) status = 'BOTH';
    else if (!reconciles) status = 'LEDGER_GAP';
    else if (!invariantHolds) status = 'INVARIANT_BROKEN';

    rows.push({
      skuCode,
      brand: product.brand ?? null,
      description: product.description ?? null,
      movements: movements.length,
      status,
      physical,
      reserved,
      available,
      // Positive: the ledger is SHORT by this much — stock moved without a
      // movement being recorded. Negative: the ledger holds more movement than
      // the product document reflects.
      residualOnHand: r.onHand,
      residualReserved: r.reserved,
      residualAvailable: r.available,
      invariantHolds,
      unreliableFrom: r.unreliableFrom ? new Date(r.unreliableFrom).toISOString() : null,
      firstMovementAt: r.firstAt ? new Date(r.firstAt).toISOString() : null,
      lastMovementAt: r.lastAt ? new Date(r.lastAt).toISOString() : null,
      note: '',
    });
  }
  process.stdout.write(' '.repeat(40) + '\r');

  // SKUs that hold stock but have no ledger history at all.
  const withHistory = new Set(counts.map((c) => c._id));
  const stockedNoHistory = products.filter(
    (p) => !withHistory.has(p.skuCode)
      && ((p.totalAvailableQuantity ?? 0) !== 0 || (p.bookedQuantity ?? 0) !== 0),
  );

  // ── Report ────────────────────────────────────────────────────────────────
  const broken = rows.filter((r) => r.status !== 'OK');
  const byStatus = (s) => rows.filter((r) => r.status === s);

  console.log('SUMMARY');
  console.log('-'.repeat(78));
  console.log(`  Reconstructs exactly                     : ${byStatus('OK').length.toLocaleString('en-IN')}`);
  console.log(`  Ledger gap (movements missing)           : ${byStatus('LEDGER_GAP').length.toLocaleString('en-IN')}`);
  console.log(`  Stored invariant broken                  : ${byStatus('INVARIANT_BROKEN').length.toLocaleString('en-IN')}`);
  console.log(`  Both                                     : ${byStatus('BOTH').length.toLocaleString('en-IN')}`);
  console.log(`  Movements for an unknown SKU             : ${byStatus('NO_PRODUCT').length.toLocaleString('en-IN')}`);
  console.log(`  Holds stock but has no ledger history    : ${stockedNoHistory.length.toLocaleString('en-IN')}`);

  const gap = rows.reduce((n, r) => n + Math.abs(r.residualAvailable ?? 0), 0);
  console.log(`\n  Total availability unaccounted for       : ${gap.toLocaleString('en-IN')} unit(s)`);
  console.log('  (units that moved at some point with no movement recorded)');

  console.log(`\n  WHAT THIS MEANS FOR THE SCREEN`);
  console.log('  ' + '-'.repeat(60));
  console.log('  On every SKU above, the CURRENT figures and the most recent');
  console.log('  rows are correct — the replay is anchored at the product');
  console.log('  document, so error accumulates towards the OLDEST rows. The');
  console.log('  Activity Log states this per SKU rather than hiding it, and');
  console.log('  prints a dash instead of a figure once the reconstruction');
  console.log('  becomes impossible.');

  if (broken.length) {
    console.log(`\nWORST 25 BY UNACCOUNTED AVAILABILITY`);
    console.log('-'.repeat(78));
    console.log(
      'SKU'.padEnd(20) + 'Status'.padEnd(18) + 'Avail'.padStart(8)
      + 'Resid'.padStart(8) + 'Moves'.padStart(7) + '  Unreliable before',
    );
    const worst = [...broken]
      .sort((a, b) => Math.abs(b.residualAvailable ?? 0) - Math.abs(a.residualAvailable ?? 0))
      .slice(0, 25);
    for (const r of worst) {
      console.log(
        String(r.skuCode).padEnd(20)
        + r.status.padEnd(18)
        + String(r.available ?? '-').padStart(8)
        + String(r.residualAvailable ?? '-').padStart(8)
        + String(r.movements).padStart(7)
        + '  ' + (r.unreliableFrom ? r.unreliableFrom.slice(0, 10) : '—'),
      );
    }
  }

  if (stockedNoHistory.length) {
    console.log(`\nHOLDS STOCK, NO LEDGER HISTORY (first 15)`);
    console.log('-'.repeat(78));
    console.log('These predate the ledger or never posted. The Activity Log');
    console.log('shows their current position and no history, which is the truth.');
    for (const p of stockedNoHistory.slice(0, 15)) {
      console.log(
        `  ${String(p.skuCode).padEnd(20)} on hand ${String(p.totalAvailableQuantity ?? 0).padStart(7)}`
        + `  booked ${String(p.bookedQuantity ?? 0).padStart(6)}`,
      );
    }
  }

  const out = BROKEN_ONLY ? broken : rows;

  if (CSV_OUT) {
    const cols = [
      'skuCode', 'brand', 'status', 'movements', 'physical', 'reserved', 'available',
      'residualOnHand', 'residualReserved', 'residualAvailable', 'invariantHolds',
      'unreliableFrom', 'firstMovementAt', 'lastMovementAt', 'note',
    ];
    const esc = (v) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    fs.writeFileSync(
      CSV_OUT,
      [cols.join(','), ...out.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n'),
    );
    console.log(`\nCSV written: ${CSV_OUT} (${out.length} rows)`);
  }

  if (JSON_OUT) {
    fs.writeFileSync(JSON_OUT, JSON.stringify({
      generatedAt: new Date().toISOString(),
      scope: { sku: ONLY_SKU || null, limit: LIMIT || null },
      summary: {
        ok: byStatus('OK').length,
        ledgerGap: byStatus('LEDGER_GAP').length,
        invariantBroken: byStatus('INVARIANT_BROKEN').length,
        both: byStatus('BOTH').length,
        noProduct: byStatus('NO_PRODUCT').length,
        stockedNoHistory: stockedNoHistory.length,
        unaccountedAvailability: gap,
      },
      rows: out,
      stockedNoHistory: stockedNoHistory.map((p) => ({
        skuCode: p.skuCode,
        brand: p.brand,
        onHand: p.totalAvailableQuantity ?? 0,
        booked: p.bookedQuantity ?? 0,
        available: p.availableForSale ?? 0,
      })),
    }, null, 2));
    console.log(`JSON written: ${JSON_OUT}`);
  }

  console.log('\nNothing was written to the database.\n');
  await mongoose.disconnect();
};

main().catch(async (error) => {
  console.error(`\nFAILED: ${error.message}`);
  await mongoose.disconnect().catch(() => {});
  process.exitCode = 1;
});
