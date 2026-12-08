#!/usr/bin/env node
/**
 * Expired-booking reconciliation — READ-ONLY, DRY RUN ONLY.
 *
 * WHAT IT ANSWERS
 * ---------------
 * When a confirmed booking passes its seven-day PO deadline, the settlement job
 * cancels it and releases its reserved units (modules/orders/poExpiryJob.js ->
 * utils/stockSettlement.js). Two writes have to happen for each line: the
 * PRODUCT DOCUMENT must give the units back, and the LEDGER must record that it
 * did. The first is authoritative and happens inside the transaction. The second
 * is best-effort and, on this deployment, has demonstrably been missed — the
 * dual-write breaker used to open partway through a multi-line booking and drop
 * the remaining postings in silence (see utils/dualWrite.js).
 *
 * The two failures look identical from a booking screen and are completely
 * different problems:
 *
 *   STOCK NOT RELEASED    the line says Cancelled but still holds its units.
 *                         Real inventory is wrong. Units are invisible to
 *                         customers and unsellable.
 *   MOVEMENT NOT RECORDED the units came back correctly; the ledger has no
 *                         row for it. Inventory is right, the HISTORY is
 *                         incomplete, and the Activity Log cannot show the
 *                         release it is telling you about.
 *
 * This separates them, because the first needs stock corrected and the second
 * must NOT have stock touched — "fixing" a recorded-but-not-missing release by
 * releasing again is how phantom stock gets minted (utils/stockLedger.js).
 *
 * IT ALSO CHECKS THE OTHER DIRECTION: bookings that were allowed a PO after
 * their deadline, and bookings sitting past the deadline right now that a desk
 * could still raise a PO against before the job next runs.
 *
 * THERE IS NO --apply. Every correction here is a judgement about real stock or
 * about history, and the brief is explicit that missing historical movements
 * must not be fabricated. This reports; a person decides.
 *
 * USAGE
 *   npm run expiry:audit
 *   node scripts/audit-expired-bookings.js --csv out.csv --json out.json
 *   node scripts/audit-expired-bookings.js --order BO-2026-000213
 */

import fs from 'node:fs';
import process from 'node:process';
import mongoose from 'mongoose';
import { sealDatabase, resolveUri, makeArgs } from './lib/guard.js';

const args = makeArgs();
const ONLY_ORDER = args.val('order');
const CSV_OUT = args.val('csv');
const JSON_OUT = args.val('json');

sealDatabase([]);

const DAY = 864e5;
const PO_DEADLINE_DAYS = 7;

/** A poNumber that means "not raised yet". */
const isPlaceholderPo = (po) => {
  const v = String(po ?? '').trim();
  return v === '' || v === '-';
};
const hasPo = (row) => Boolean(row?.poGeneratedAt) || !isPlaceholderPo(row?.poNumber);

const main = async () => {
  await mongoose.connect(resolveUri());
  const db = mongoose.connection.db;

  console.log('\nExpired bookings — reconciliation dry run');
  console.log('='.repeat(78));
  console.log('READ-ONLY. Nothing is written, no stock is released, no history invented.\n');

  // ── Every booking, grouped ────────────────────────────────────────────────
  const match = ONLY_ORDER ? { orderId: ONLY_ORDER } : {};
  const bookings = await db.collection('orders').aggregate([
    { $match: match },
    {
      $group: {
        _id: '$orderId',
        lines: {
          $push: {
            _id: '$_id', skuCode: '$skuCode', brand: '$brand',
            bookedQty: '$bookedQty', confirmedQty: '$confirmedQty', pendingQty: '$pendingQty',
            status: '$status', stockState: '$stockState', stockSettledAt: '$stockSettledAt',
            poNumber: '$poNumber', poGeneratedAt: '$poGeneratedAt',
            orderTimestamp: '$orderTimestamp', createdAt: '$createdAt',
            cancellationReason: '$cancellationReason',
          },
        },
      },
    },
  ], { allowDiskUse: true }).toArray();

  console.log(`Bookings in scope: ${bookings.length.toLocaleString('en-IN')}`);

  // ── Every RELEASE / ISSUE movement, by booking ────────────────────────────
  const moves = await db.collection('stockmovements').aggregate([
    { $match: { referenceType: { $in: ['booking', 'order'] }, ...(ONLY_ORDER ? { referenceId: ONLY_ORDER } : {}) } },
    {
      $group: {
        _id: { ref: '$referenceId', sku: '$skuCode', type: '$movementType' },
        qty: { $sum: '$quantity' },
        n: { $sum: 1 },
      },
    },
  ], { allowDiskUse: true }).toArray();

  /** orderId -> skuCode -> { RESERVE, RELEASE, ISSUE } */
  const byBooking = new Map();
  for (const m of moves) {
    const ref = m._id.ref;
    if (!byBooking.has(ref)) byBooking.set(ref, new Map());
    const skus = byBooking.get(ref);
    if (!skus.has(m._id.sku)) skus.set(m._id.sku, {});
    skus.get(m._id.sku)[m._id.type] = { qty: m.qty, n: m.n };
  }

  const findings = [];
  const counters = {
    expired: 0,
    stockNotReleased: 0,
    releaseNotRecorded: 0,
    poAfterExpiry: 0,
    pastDeadlineStillOpen: 0,
    duplicateRelease: 0,
    linesAffected: 0,
    unitsNotReleased: 0,
    unitsUnrecorded: 0,
  };

  const now = Date.now();

  for (const b of bookings) {
    const orderId = b._id;
    const lines = b.lines;
    const bookedAt = lines[0]?.orderTimestamp || lines[0]?.createdAt;
    const ageDays = bookedAt ? (now - new Date(bookedAt).getTime()) / DAY : null;
    const skus = byBooking.get(orderId) || new Map();

    const live = lines.filter((l) => l.status !== 'Cancelled');
    const cancelled = lines.filter((l) => l.status === 'Cancelled');
    const poRaised = lines.some(hasPo);

    /**
     * An EXPIRED booking, as the job writes one: every line cancelled, with the
     * deadline named in the reason. Matched on the reason rather than on the
     * status alone, so a desk cancellation is not counted as an expiry.
     */
    const expiredByJob = cancelled.length === lines.length
      && lines.some((l) => /no po|7 day|deadline/i.test(String(l.cancellationReason ?? '')));

    // ── PO raised against a booking that was already past its deadline ──────
    if (poRaised) {
      const poAt = lines.map((l) => l.poGeneratedAt).filter(Boolean).sort()[0];
      if (poAt && bookedAt) {
        const daysAtPo = (new Date(poAt).getTime() - new Date(bookedAt).getTime()) / DAY;
        if (daysAtPo > PO_DEADLINE_DAYS) {
          counters.poAfterExpiry += 1;
          findings.push({
            orderId, kind: 'PO_AFTER_DEADLINE', skuCode: '(booking)',
            detail: `PO raised ${daysAtPo.toFixed(1)} days after booking — past the ${PO_DEADLINE_DAYS}-day deadline`,
            units: 0, bookedAt, at: poAt,
          });
        }
      }
    }

    // ── Past the deadline, no PO, not yet cancelled ────────────────────────
    if (!poRaised && live.length > 0 && ageDays !== null && ageDays > PO_DEADLINE_DAYS) {
      counters.pastDeadlineStillOpen += 1;
      const held = live.reduce((n, l) => n + (l.confirmedQty || 0), 0);
      findings.push({
        orderId, kind: 'PAST_DEADLINE_STILL_OPEN', skuCode: '(booking)',
        detail: `${ageDays.toFixed(1)} days old, no PO, ${live.length} line(s) still live holding ${held} unit(s) — a PO can still be raised against it today`,
        units: held, bookedAt, at: null,
      });
    }

    if (!expiredByJob) continue;
    counters.expired += 1;

    for (const l of cancelled) {
      const qty = l.confirmedQty || 0;
      if (qty <= 0) continue;
      const mv = skus.get(l.skuCode) || {};
      const released = Math.abs(mv.RELEASE?.qty ?? 0);
      const releaseRows = mv.RELEASE?.n ?? 0;

      // STOCK NOT RELEASED: the line still claims to hold its units.
      if (['reserved', null, undefined].includes(l.stockState)) {
        counters.stockNotReleased += 1;
        counters.linesAffected += 1;
        counters.unitsNotReleased += qty;
        findings.push({
          orderId, kind: 'STOCK_NOT_RELEASED', skuCode: l.skuCode,
          detail: `line is Cancelled but stockState is "${l.stockState ?? 'unset'}" — ${qty} unit(s) may still be held`,
          units: qty, bookedAt, at: l.stockSettledAt ?? null,
        });
        continue;
      }

      // RELEASE NOT RECORDED: stock came back, the ledger has no row for it.
      if (l.stockState === 'released' && released < qty) {
        counters.releaseNotRecorded += 1;
        counters.linesAffected += 1;
        counters.unitsUnrecorded += qty - released;
        findings.push({
          orderId, kind: 'RELEASE_NOT_RECORDED', skuCode: l.skuCode,
          detail: `stock WAS released (stockState "released") but the ledger records ${released} of ${qty} unit(s) — history incomplete, inventory correct`,
          units: qty - released, bookedAt, at: l.stockSettledAt ?? null,
        });
      }

      // DUPLICATE: more units given back than the line ever held.
      if (released > qty) {
        counters.duplicateRelease += 1;
        counters.linesAffected += 1;
        findings.push({
          orderId, kind: 'DUPLICATE_RELEASE', skuCode: l.skuCode,
          detail: `ledger records ${released} unit(s) released across ${releaseRows} movement(s) for a line that held ${qty}`,
          units: released - qty, bookedAt, at: l.stockSettledAt ?? null,
        });
      }
    }
  }

  // ── Report ────────────────────────────────────────────────────────────────
  console.log(`Expired bookings (auto-cancelled, no PO): ${counters.expired.toLocaleString('en-IN')}\n`);

  console.log('FINDINGS');
  console.log('-'.repeat(78));
  console.log(`  Stock genuinely not released            : ${counters.stockNotReleased} line(s), ${counters.unitsNotReleased} unit(s)`);
  console.log('      ^ REAL inventory is wrong. Units are held by a cancelled booking.');
  console.log(`  Release happened, movement not recorded : ${counters.releaseNotRecorded} line(s), ${counters.unitsUnrecorded} unit(s)`);
  console.log('      ^ Inventory is CORRECT. The ledger is missing the row, so the');
  console.log('        Activity Log cannot show the release it reports in words.');
  console.log(`        DO NOT release these again — that would mint stock.`);
  console.log(`  Duplicate releases                      : ${counters.duplicateRelease} line(s)`);
  console.log(`  PO raised after the 7-day deadline      : ${counters.poAfterExpiry} booking(s)`);
  console.log(`  Past deadline, no PO, still open NOW    : ${counters.pastDeadlineStillOpen} booking(s)`);
  console.log('      ^ a PO can still be raised against these until the job runs.');

  const byKind = (k) => findings.filter((f) => f.kind === k);
  for (const kind of [
    'STOCK_NOT_RELEASED', 'DUPLICATE_RELEASE', 'PO_AFTER_DEADLINE',
    'PAST_DEADLINE_STILL_OPEN', 'RELEASE_NOT_RECORDED',
  ]) {
    const rows = byKind(kind);
    if (!rows.length) continue;
    console.log(`\n${kind} — ${rows.length} finding(s)${rows.length > 15 ? ' (first 15)' : ''}`);
    console.log('-'.repeat(78));
    for (const f of rows.slice(0, 15)) {
      console.log(`  ${f.orderId.padEnd(18)} ${String(f.skuCode).padEnd(16)} ${f.detail}`);
    }
  }

  if (CSV_OUT) {
    const cols = ['orderId', 'kind', 'skuCode', 'units', 'bookedAt', 'at', 'detail'];
    const esc = (v) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    fs.writeFileSync(CSV_OUT,
      [cols.join(','), ...findings.map((f) => cols.map((c) => esc(f[c])).join(','))].join('\n'));
    console.log(`\nCSV written: ${CSV_OUT} (${findings.length} findings)`);
  }
  if (JSON_OUT) {
    fs.writeFileSync(JSON_OUT, JSON.stringify({
      generatedAt: new Date().toISOString(), counters, findings,
    }, null, 2));
    console.log(`JSON written: ${JSON_OUT}`);
  }

  console.log('\nNothing was written to the database.\n');
  await mongoose.disconnect();
};

main().catch(async (e) => {
  console.error(`\nFAILED: ${e.message}`);
  await mongoose.disconnect().catch(() => {});
  process.exitCode = 1;
});
