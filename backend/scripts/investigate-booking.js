#!/usr/bin/env node
/**
 * Forensic trace of ONE booking against every store that should know about it.
 *
 * STRICTLY READ-ONLY. The write seal (scripts/lib/guard.js) is installed with
 * no writable collections before any connection is opened, so every mutating
 * driver call throws. There is no --apply mode.
 *
 * USAGE
 *   node scripts/investigate-booking.js --order BO-2026-000240
 *   node scripts/investigate-booking.js --order BO-2026-000240 --sku 14300G-14
 */
import process from 'node:process';
import mongoose from 'mongoose';
import { sealDatabase, resolveUri, makeArgs } from './lib/guard.js';

const args = makeArgs();
const ORDER = args.val('order');
const SKU = args.val('sku') || null;
if (!ORDER) { console.error('--order is required'); process.exit(1); }

sealDatabase();

const line = (s = '') => console.log(s);
const head = (t) => { line(); line('='.repeat(78)); line(t); line('='.repeat(78)); };
const j = (o) => JSON.stringify(o, null, 1);

await mongoose.connect(resolveUri());
line(`connected read-only  •  order=${ORDER}${SKU ? `  sku=${SKU}` : ''}`);

const db = mongoose.connection.db;
const col = (n) => db.collection(n);
const names = (await db.listCollections().toArray()).map((c) => c.name);
line(`collections present: ${names.length}`);

// ── 1. Order rows (the booking lines) ──────────────────────────────────────
head('1. ORDER ROWS (booking lines)');
const orders = await col('orders').find({ orderId: ORDER }).toArray();
line(`rows: ${orders.length}`);
for (const o of orders) {
  line(j({
    _id: String(o._id), skuCode: o.skuCode, brand: o.brand, status: o.status,
    bookedQty: o.bookedQty, requestedQty: o.requestedQty,
    confirmedQty: o.confirmedQty, pendingQty: o.pendingQty,
    stockState: o.stockState, stockSettledAt: o.stockSettledAt,
    date: o.date, createdAt: o.createdAt, updatedAt: o.updatedAt,
    poNumber: o.poNumber, poGeneratedAt: o.poGeneratedAt,
    company: o.company, user: String(o.user ?? ''),
    createdByName: o.createdByName, createdByRole: o.createdByRole,
    allocations: (o.allocations || []).map((a) => ({
      seq: a.seq, quantity: a.quantity, indentNumber: a.indentNumber,
      at: a.at, status: a.status,
    })),
  }));
}
const skus = [...new Set(orders.map((o) => o.skuCode))];
const targetSkus = SKU ? [SKU] : skus;

// ── 2. Reservations (selection list + indent) ──────────────────────────────
head('2. RESERVATIONS');
const indentNumber = ORDER.replace(/^[A-Z]+-/, 'PI-');
const res = await col('reservations').find({
  $or: [{ indentNumber }, { poNumber: ORDER }],
}).toArray();
line(`indent number would be: ${indentNumber}`);
line(`rows: ${res.length}`);
for (const r of res) {
  line(j({
    reservationId: r.reservationId, skuCode: r.skuCode, quantity: r.quantity,
    status: r.status, indentNumber: r.indentNumber, poNumber: r.poNumber,
    reservationDate: r.reservationDate, expiryDate: r.expiryDate,
    expiredAt: r.expiredAt, confirmedAt: r.confirmedAt,
    customerId: String(r.customerId ?? ''), createdAt: r.createdAt, updatedAt: r.updatedAt,
  }));
}

// ── 3. Stock movements referencing this booking ────────────────────────────
head('3. STOCK MOVEMENTS (the ledger)');
const mv = await col('stockmovements').find({
  $or: [
    { referenceId: ORDER }, { referenceId: indentNumber },
    { 'meta.orderId': ORDER }, { batchId: ORDER },
  ],
}).sort({ effectiveDate: 1 }).toArray();
line(`rows referencing this booking: ${mv.length}`);
for (const m of mv) {
  line(j({
    transactionId: m.transactionId, skuCode: m.skuCode,
    movementClass: m.movementClass, movementType: m.movementType,
    quantity: m.quantity, beforeQuantity: m.beforeQuantity, afterQuantity: m.afterQuantity,
    referenceType: m.referenceType, referenceId: m.referenceId,
    effectiveDate: m.effectiveDate, postedAt: m.postedAt,
    actorType: m.actorType, user: String(m.user ?? ''), reasonCode: m.reasonCode,
  }));
}

// ── 4. Outbox rows ─────────────────────────────────────────────────────────
head('4. STOCK OUTBOX (durable intent)');
const ob = await col('stockoutboxes').find({
  $or: [{ 'payload.referenceId': ORDER }, { 'payload.referenceId': indentNumber }],
}).sort({ createdAt: 1 }).toArray();
line(`rows: ${ob.length}`);
for (const o of ob) {
  line(j({
    _id: String(o._id), state: o.state, attempts: o.attempts, lastError: o.lastError,
    skuCode: o.payload?.skuCode, workflow: o.payload?.workflow,
    referenceId: o.payload?.referenceId, effectiveDate: o.payload?.effectiveDate,
    movements: o.payload?.movements,
    createdAt: o.createdAt, nextAttemptAt: o.nextAttemptAt,
  }));
}

// ── 5. Audit log ───────────────────────────────────────────────────────────
head('5. AUDIT LOG');
const au = await col('auditlogs').find({
  $or: [
    { 'meta.orderId': ORDER }, { entityId: ORDER }, { 'meta.reference': ORDER },
    { description: { $regex: ORDER } },
  ],
}).sort({ createdAt: 1 }).toArray();
line(`rows: ${au.length}`);
for (const a of au) {
  line(j({
    action: a.action, entityType: a.entityType, entityId: a.entityId,
    description: a.description, userName: a.userName, userRole: a.userRole,
    createdAt: a.createdAt, meta: a.meta,
  }));
}

// ── 6. Booking status events ───────────────────────────────────────────────
head('6. BOOKING STATUS EVENTS');
const ev = await col('bookingstatusevents').find({ orderId: ORDER })
  .sort({ changedAt: 1 }).toArray();
line(`rows: ${ev.length}`);
for (const e of ev) {
  line(j({
    status: e.status, previousStatus: e.previousStatus, changedAt: e.changedAt,
    changedByName: e.changedByName, changedByRole: e.changedByRole,
    lineItemCount: e.lineItemCount, remarks: e.remarks,
  }));
}

// ── 7. The product document now, and its whole ledger ──────────────────────
for (const sku of targetSkus) {
  head(`7. PRODUCT + FULL LEDGER FOR ${sku}`);
  for (const cn of names.filter((n) => /^products/i.test(n))) {
    const p = await col(cn).findOne({ skuCode: sku });
    if (!p) continue;
    line(`collection ${cn}:`);
    line(j({
      _id: String(p._id), skuCode: p.skuCode, brand: p.brand,
      availableForSale: p.availableForSale, bookedQuantity: p.bookedQuantity,
      totalAvailableQuantity: p.totalAvailableQuantity, updatedAt: p.updatedAt,
    }));
  }
  const all = await col('stockmovements').find({ skuCode: sku })
    .sort({ effectiveDate: 1, _id: 1 }).toArray();
  line(`total ledger movements for this SKU: ${all.length}`);
  for (const m of all) {
    line(` ${String(m.effectiveDate?.toISOString?.() ?? m.effectiveDate).slice(0, 19)}`
      + ` ${String(m.movementClass).padEnd(10)} ${String(m.movementType).padEnd(11)}`
      + ` qty=${String(m.quantity).padStart(6)}`
      + ` ${String(m.beforeQuantity).padStart(6)}→${String(m.afterQuantity).padEnd(6)}`
      + ` ref=${m.referenceType}:${m.referenceId}`);
  }
  const obs = await col('stockoutboxes').countDocuments({ 'payload.skuCode': sku });
  const obp = await col('stockoutboxes').countDocuments({ 'payload.skuCode': sku, state: { $ne: 'applied' } });
  line(`outbox rows for this SKU: ${obs} (not applied: ${obp})`);
}

await mongoose.disconnect();
line('\ndone — nothing was written.');
