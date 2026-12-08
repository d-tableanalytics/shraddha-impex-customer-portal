#!/usr/bin/env node
/**
 * How far can the SKU Activity Log be trusted, per DEFECT CLASS rather than
 * per SKU residual.
 *
 * STRICTLY READ-ONLY — scripts/lib/guard.js seals every write before connect.
 * No --apply mode exists.
 */
import process from 'node:process';
import mongoose from 'mongoose';
import { sealDatabase, resolveUri } from './lib/guard.js';

sealDatabase();
await mongoose.connect(resolveUri());
const db = mongoose.connection.db;
const c = (n) => db.collection(n);
const L = (...a) => console.log(...a);
const pct = (n, d) => (d ? `${((n / d) * 100).toFixed(1)}%` : '—');

L('READ-ONLY activity-fidelity audit\n');

// ── A. Rows whose confirmed units ALL came from a later indent allocation ──
L('A. BOOKING_CREATED rows that will claim "confirmed from stock" wrongly');
const allocRows = await c('orders').aggregate([
  { $match: { allocations: { $exists: true, $ne: [] }, confirmedQty: { $gt: 0 } } },
  { $project: {
    orderId: 1, skuCode: 1, confirmedQty: 1, pendingQty: 1,
    orderTimestamp: 1, createdAt: 1,
    allocated: { $sum: { $map: {
      input: { $filter: { input: '$allocations', as: 'a', cond: { $ne: ['$$a.status', 'Cancelled'] } } },
      as: 'a', in: '$$a.quantity' } } },
  } },
], { allowDiskUse: true }).toArray();
const whollyAllocated = allocRows.filter((r) => r.allocated >= r.confirmedQty);
const partlyAllocated = allocRows.filter((r) => r.allocated > 0 && r.allocated < r.confirmedQty);
L(`  order rows with allocations : ${allocRows.length}`);
L(`  WHOLLY from allocation      : ${whollyAllocated.length}  <- "Booking confirmed, N confirmed from stock" is false`);
L(`  partly from allocation      : ${partlyAllocated.length}  <- overstates what stock covered`);

// back-dating: the row was created long after the booking it is stamped with
const backdated = allocRows.filter((r) =>
  r.createdAt && r.orderTimestamp && (r.createdAt - r.orderTimestamp) > 3600_000);
L(`  stamped >1h before the row existed : ${backdated.length}`);
L(`  distinct bookings affected  : ${new Set(whollyAllocated.map((r) => r.orderId)).size}`);
L(`  distinct SKUs affected      : ${new Set(whollyAllocated.map((r) => r.skuCode)).size}`);
L(`  sample: ${JSON.stringify(whollyAllocated.slice(0, 5).map((r) => `${r.orderId}/${r.skuCode} conf=${r.confirmedQty} alloc=${r.allocated}`))}`);

// ── B. Repeated same-stage transactions that the correlation key merges ────
L('\nB. Groups the correlation key cannot separate (booking::stage::sku)');
const STAGE_OF = {
  'booking-confirm': 'booking', 'order-create': 'booking', deduct: 'booking', reserve: 'booking',
  'po-raise': 'po', 'po-settlement-consume': 'po', consume: 'po',
  'booking-cancel': 'cancel', 'po-settlement-release': 'cancel', 'po-expiry': 'cancel', release: 'cancel',
  'sales-desk-edit': 'amend', 'adjust-consumed': 'amend',
  'indent-allocation': 'indent',
};
const obAll = await c('stockoutboxes').find({}, {
  projection: { 'payload.skuCode': 1, 'payload.workflow': 1, 'payload.referenceId': 1, 'payload.effectiveDate': 1 },
}).toArray();
const groups = new Map();
for (const o of obAll) {
  const p = o.payload || {};
  const stage = STAGE_OF[p.workflow] ?? 'other';
  if (!p.referenceId || !p.skuCode) continue;
  const k = `${p.referenceId}::${stage}::${p.skuCode}`;
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(p.effectiveDate);
}
const merged = [...groups.entries()].filter(([, v]) => v.length > 1);
L(`  distinct booking::stage::sku groups : ${groups.size}`);
L(`  groups holding >1 transaction       : ${merged.length}  (${pct(merged.length, groups.size)})`);
L(`  transactions hidden inside them     : ${merged.reduce((n, [, v]) => n + v.length - 1, 0)}`);
const spread = merged.filter(([, v]) => {
  const t = v.filter(Boolean).map((d) => +new Date(d)).sort();
  return t.length > 1 && (t[t.length - 1] - t[0]) > 600_000;
});
L(`  ...of which span >10 min (separate business acts) : ${spread.length}`);
L(`  sample: ${JSON.stringify(spread.slice(0, 5).map(([k, v]) => `${k} x${v.length}`))}`);

// ── C. Outbox health — is the durable path actually keeping up? ────────────
L('\nC. Outbox state (the durable intent introduced in phase 2)');
for (const st of ['pending', 'claimed', 'applied', 'failed']) {
  L(`  ${st.padEnd(8)}: ${await c('stockoutboxes').countDocuments({ state: st })}`);
}
const oldestPending = await c('stockoutboxes').find({ state: { $in: ['pending', 'claimed', 'failed'] } })
  .sort({ createdAt: 1 }).limit(3).toArray();
L(`  oldest unapplied: ${JSON.stringify(oldestPending.map((o) => ({ id: String(o._id), state: o.state, at: o.createdAt, err: o.lastError, sku: o.payload?.skuCode })))}`);
const firstOutbox = await c('stockoutboxes').find({}).sort({ createdAt: 1 }).limit(1).toArray();
L(`  outbox earliest row: ${firstOutbox[0]?.createdAt}  <- before this date there was NO durable intent`);

// ── D. The genuine historical gap: stock-bearing lines with no movement ────
L('\nD. Order lines that moved stock with no ledger movement behind them');
const movedRefs = new Set(
  (await c('stockmovements').distinct('referenceId', { referenceType: 'booking' })).filter(Boolean),
);
L(`  bookings with at least one movement: ${movedRefs.size}`);
const stockBearing = await c('orders').find(
  { confirmedQty: { $gt: 0 } },
  { projection: { orderId: 1, skuCode: 1, confirmedQty: 1, stockState: 1, date: 1, createdAt: 1 } },
).toArray();
const orphanLines = stockBearing.filter((o) => !movedRefs.has(o.orderId));
L(`  order lines with confirmedQty>0    : ${stockBearing.length}`);
L(`  ...whose booking has NO movement   : ${orphanLines.length}  (${pct(orphanLines.length, stockBearing.length)})`);
L(`  units involved                     : ${orphanLines.reduce((n, o) => n + (o.confirmedQty || 0), 0)}`);
const byMonth = {};
for (const o of orphanLines) {
  const k = String((o.date || o.createdAt)?.toISOString?.() ?? '').slice(0, 7);
  byMonth[k] = (byMonth[k] || 0) + 1;
}
L(`  by month: ${JSON.stringify(byMonth)}`);

// ── E. Offsetting errors: does a zero residual prove completeness? ─────────
L('\nE. SKUs where missing deductions and releases could offset');
const skusWithOrphans = new Set(orphanLines.map((o) => o.skuCode));
L(`  SKUs touched by at least one orphan line: ${skusWithOrphans.size}`);
L(`  sample: ${JSON.stringify([...skusWithOrphans].slice(0, 10))}`);

await mongoose.disconnect();
L('\ndone — nothing was written.');
