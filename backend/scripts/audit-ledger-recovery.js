#!/usr/bin/env node
/**
 * TRANSACTION-LEVEL ledger reconciliation, and a recovery DRY RUN.
 *
 * Answers a question `stock:reconcile` and `activity:audit` cannot: not
 * "do the totals agree today" but "is every individual movement present, and
 * which of the missing ones could be rebuilt from evidence we actually hold".
 *
 * WHY A SKU-LEVEL RESIDUAL IS NOT ENOUGH
 * --------------------------------------
 * A missing deduction and a missing release of the same size cancel. A SKU can
 * replay exactly onto its product document with half its history absent. So
 * this works per ORDER LINE, against the sequence that line's own lifecycle
 * says must exist.
 *
 * STRICTLY READ-ONLY. scripts/lib/guard.js seals every write before connect.
 * There is no --apply mode: this reports, it never repairs. A hole in the
 * history is a question for a person, not a number to invent.
 *
 *   node scripts/audit-ledger-recovery.js
 *   node scripts/audit-ledger-recovery.js --sku 14300G-14
 *   node scripts/audit-ledger-recovery.js --order BO-2026-000240
 *   node scripts/audit-ledger-recovery.js --json out.json
 */
import fs from 'node:fs';
import process from 'node:process';
import mongoose from 'mongoose';
import { sealDatabase, resolveUri, makeArgs } from './lib/guard.js';

const args = makeArgs();
const ONLY_SKU = args.val('sku');
const ONLY_ORDER = args.val('order');
const JSON_OUT = args.val('json');

sealDatabase();
await mongoose.connect(resolveUri());
const db = mongoose.connection.db;
const c = (n) => db.collection(n);
const L = (...a) => console.log(...a);

L('READ-ONLY transaction-level reconciliation\n');

// ── Load ────────────────────────────────────────────────────────────────────
const orderFilter = {};
if (ONLY_SKU) orderFilter.skuCode = ONLY_SKU;
if (ONLY_ORDER) orderFilter.orderId = ONLY_ORDER;

const lines = await c('orders').find(orderFilter).toArray();
const movements = await c('stockmovements').find(
  ONLY_SKU ? { skuCode: ONLY_SKU } : {},
).toArray();
const outbox = await c('stockoutboxes').find(
  ONLY_SKU ? { 'payload.skuCode': ONLY_SKU } : {},
).toArray();
const reservations = await c('reservations').find(
  ONLY_SKU ? { skuCode: ONLY_SKU } : {},
).toArray();

const byLine = new Map();
for (const m of movements) {
  if (m.referenceType !== 'booking' || !m.referenceId) continue;
  const k = `${m.referenceId}::${m.skuCode}`;
  if (!byLine.has(k)) byLine.set(k, []);
  byLine.get(k).push(m);
}

/**
 * The movement sequence a line's own lifecycle REQUIRES.
 *
 * Derived from fields the booking flow writes and nothing else reads for this
 * purpose, so it is independent evidence rather than a restatement of the
 * ledger.
 */
const expectedFor = (line) => {
  const qty = line.confirmedQty ?? 0;
  if (qty <= 0) return [];
  const state = line.stockState ?? 'reserved';
  const cancelled = line.status === 'Cancelled';
  // Units that arrived by allocation AFTER the booking confirmed were never
  // reserved at confirmation: they were issued or reserved at allocation time.
  const allocated = (line.allocations || [])
    .filter((a) => a?.status !== 'Cancelled')
    .reduce((n, a) => n + (a.quantity || 0), 0);
  const atConfirmation = Math.max(0, qty - allocated);

  const want = [];
  if (atConfirmation > 0) want.push({ type: 'RESERVE', quantity: atConfirmation });
  if (allocated > 0) want.push({ type: 'ALLOCATION_MOVEMENT', quantity: allocated });
  if (state === 'consumed') {
    if (atConfirmation > 0) want.push({ type: 'RELEASE', quantity: -atConfirmation });
    want.push({ type: 'ISSUE', quantity: -qty });
  } else if (state === 'released' || cancelled) {
    if (atConfirmation > 0) want.push({ type: 'RELEASE', quantity: -atConfirmation });
  }
  return want;
};

const findings = [];
const bump = {};
const note = (kind) => { bump[kind] = (bump[kind] || 0) + 1; };

for (const line of lines) {
  const key = `${line.orderId}::${line.skuCode}`;
  const got = byLine.get(key) || [];
  const want = expectedFor(line);
  if (!want.length && !got.length) continue;

  const haveTypes = got.map((m) => m.movementType);
  const missing = [];
  for (const w of want) {
    if (w.type === 'ALLOCATION_MOVEMENT') {
      // An allocation posts a RESERVE (pre-PO) or an ISSUE (post-PO).
      if (!haveTypes.includes('RESERVE') && !haveTypes.includes('ISSUE')) missing.push(w);
      continue;
    }
    if (!haveTypes.includes(w.type)) missing.push(w);
  }

  /*
   * DUPLICATES — the same movement posted twice, not the same SHAPE twice.
   *
   * Keying on type and quantity alone is wrong and was: a booking amended up
   * and down repeatedly posts ISSUE -5 and ADJUSTMENT +5 again and again, and
   * every one of those is a distinct, legitimate act. BO-2026-000259 was
   * flagged on exactly that basis while its ledger was in fact complete.
   *
   * A real duplicate is the same type and quantity at the same INSTANT: the
   * posting path ran twice for one mutation. Separate business acts are
   * separated by the clock, and the batch id separates them absolutely.
   */
  const seen = new Map();
  const duplicates = [];
  for (const m of got) {
    const instant = new Date(m.effectiveDate ?? 0).getTime();
    const k = `${m.movementType}:${m.quantity}:${instant}`;
    const prior = seen.get(k);
    if (prior && prior !== m.batchId) {
      duplicates.push({
        transactionId: m.transactionId, type: m.movementType,
        quantity: m.quantity, at: m.effectiveDate,
      });
    }
    seen.set(k, m.batchId);
  }

  let classification = null;
  if (want.length && got.length === 0) classification = 'entirely-missing';
  else if (missing.length) classification = 'partially-missing';
  else if (duplicates.length) classification = 'duplicate-movements';

  if (!classification) continue;
  note(classification);
  for (const m of missing) note(`missing-${String(m.type).toLowerCase()}`);
  if (duplicates.length) note('duplicates');

  /*
   * CAN IT BE REBUILT, AND HOW SURE ARE WE?
   *
   * high   the line states the quantity, the state and the timestamp, and a
   *        reservation or audit entry independently corroborates the moment.
   * medium the quantity and state are known, the exact instant is not.
   * none   the quantity itself cannot be established from any record.
   */
  const res = reservations.find((r) => r.skuCode === line.skuCode
    && String(r.indentNumber || '').replace(/^PI-/, 'BO-') === line.orderId);
  const whenKnown = Boolean(line.stockSettledAt || line.poGeneratedAt || res?.confirmedAt);
  const confidence = (line.confirmedQty ?? 0) > 0
    ? (whenKnown ? 'high' : 'medium')
    : 'none';

  findings.push({
    orderId: line.orderId,
    skuCode: line.skuCode,
    company: line.company ?? null,
    classification,
    confirmedQty: line.confirmedQty ?? 0,
    stockState: line.stockState ?? null,
    status: line.status ?? null,
    bookedOn: line.date ?? line.createdAt ?? null,
    expected: want,
    present: got.map((m) => ({ type: m.movementType, quantity: m.quantity, at: m.effectiveDate })),
    missing,
    duplicates,
    evidence: {
      stockSettledAt: line.stockSettledAt ?? null,
      poGeneratedAt: line.poGeneratedAt ?? null,
      reservationConfirmedAt: res?.confirmedAt ?? null,
      reservationStatus: res?.status ?? null,
    },
    confidence,
    // Stated explicitly so no reader mistakes this report for a repair plan.
    proposedAction: confidence === 'none'
      ? 'manual review — the quantity cannot be established'
      : 'reconstructable movement, to be written ONLY as a flagged historical reconstruction',
  });
}

// ── Orphans: movements whose booking line no longer exists ──────────────────
const lineKeys = new Set(lines.map((l) => `${l.orderId}::${l.skuCode}`));
const orphans = [...byLine.entries()].filter(([k]) => !lineKeys.has(k));

// ── RESERVE/RELEASE imbalance, with legitimate holds separated out ──────────
const net = new Map();
for (const m of movements) {
  if (m.movementType !== 'RESERVE' && m.movementType !== 'RELEASE') continue;
  if (m.referenceType !== 'booking' || !m.referenceId) continue;
  const k = `${m.referenceId}::${m.skuCode}`;
  net.set(k, (net.get(k) || 0) + (m.quantity || 0));
}
const imbalance = { outstandingLegitimate: [], releaseWithoutReserve: [], other: [] };
for (const [k, v] of net) {
  if (v === 0) continue;
  const [orderId, skuCode] = k.split('::');
  const line = lines.find((l) => l.orderId === orderId && l.skuCode === skuCode);
  const stillHeld = line && (line.stockState ?? 'reserved') === 'reserved'
    && line.status !== 'Cancelled';
  if (v > 0 && stillHeld) imbalance.outstandingLegitimate.push({ k, net: v });
  else if (v < 0) imbalance.releaseWithoutReserve.push({ k, net: v, stockState: line?.stockState ?? null });
  else imbalance.other.push({ k, net: v, stockState: line?.stockState ?? null });
}

// ── Outbox health ──────────────────────────────────────────────────────────
const unapplied = outbox.filter((o) => o.state !== 'applied');

// ── Report ─────────────────────────────────────────────────────────────────
L(`order lines examined        : ${lines.length}`);
L(`booking movements examined  : ${byLine.size} booking+SKU groups`);
L('');
L('DEFECT CLASSES');
for (const [k, v] of Object.entries(bump).sort((a, b) => b[1] - a[1])) {
  L(`  ${k.padEnd(28)}: ${v}`);
}
L('');
L(`orphaned movement groups (no order line) : ${orphans.length}`);
if (orphans.length) L(`  sample: ${JSON.stringify(orphans.slice(0, 5).map(([k, v]) => `${k} x${v.length}`))}`);
L('');
L('RESERVE/RELEASE IMBALANCE');
L(`  legitimately outstanding (still reserved) : ${imbalance.outstandingLegitimate.length}`);
L(`  release with no matching reserve          : ${imbalance.releaseWithoutReserve.length}`);
L(`  other                                     : ${imbalance.other.length}`);
L(`  sample of the second class: ${JSON.stringify(imbalance.releaseWithoutReserve.slice(0, 5))}`);
L('');
L(`unapplied outbox rows : ${unapplied.length}`);
L('');
L('RECOVERY DRY RUN');
const byConf = findings.reduce((a, f) => { a[f.confidence] = (a[f.confidence] || 0) + 1; return a; }, {});
L(`  reconstructable (high confidence)   : ${byConf.high || 0}`);
L(`  reconstructable (medium confidence) : ${byConf.medium || 0}`);
L(`  not reconstructable                 : ${byConf.none || 0}`);
L(`  units involved                      : ${findings.reduce((n, f) => n + f.confirmedQty, 0)}`);
L('');
L('  first five, in full:');
for (const f of findings.slice(0, 5)) L(`  ${JSON.stringify(f)}`);

if (JSON_OUT) {
  fs.writeFileSync(JSON_OUT, JSON.stringify({
    generatedAt: new Date().toISOString(),
    readOnly: true,
    counts: bump,
    findings,
    orphans: orphans.map(([k, v]) => ({ key: k, movements: v.length })),
    imbalance,
    unapplied: unapplied.map((o) => ({ id: String(o._id), state: o.state, error: o.lastError })),
  }, null, 1));
  L(`\nwritten: ${JSON_OUT}`);
}

await mongoose.disconnect();
L('\ndone — nothing was written to the database.');
