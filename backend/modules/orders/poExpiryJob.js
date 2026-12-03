import Order from '../../models/Order.js';
import User from '../../models/User.js';
import AuditLog from '../../models/AuditLog.js';
import { sendEmail } from '../../utils/mailer.js';
import { bookingCc } from '../../utils/bookingRecipients.js';
import { notifyUser, notifyAdmins } from '../../utils/notify.js';
import { isPoGenerated, PO_DEADLINE_DAYS } from '../../utils/bookingLock.js';
import { runInTransaction } from '../../utils/transaction.js';
import { settleBooking, releasedAllocations, indentsReleased } from '../../utils/stockSettlement.js';
import { processAvailableIndents } from '../inventory/indentAvailability.service.js';
import { recordExternalStatusChange } from './bookingStatus.service.js';
import { bookingStatusOf } from '../../utils/bookingLifecycle.js';

/**
 * Settles the stock held by confirmed bookings.
 *
 * Confirming a booking moves units available → booked. They stay there until one
 * of two things happens:
 *
 *   PO raised            → the units are CONSUMED: permanently removed from
 *                          inventory (total and booked both drop).
 *   No PO within 7 days  → the booking is AUTO-CANCELLED and the units are
 *                          RELEASED back to availableForSale.
 *
 * Every row carries `stockState`, so this is idempotent — a second run cannot
 * double-release or double-deduct. Rows predating that field read as 'reserved'.
 */

// Re-exported for callers that already import it from the job.
export { PO_DEADLINE_DAYS };

const isReserved = (row) => (row.stockState ?? 'reserved') === 'reserved';

// The clock starts at the booking date, falling back to the row's creation time.
const bookingDateOf = (row) => row.date || row.orderTimestamp || row.createdAt;

const daysSince = (date) => (Date.now() - new Date(date).getTime()) / (24 * 60 * 60 * 1000);

const logSystemEvent = async (action, remarks, meta = null) => {
  try {
    await AuditLog.create({
      action,
      method: 'SYSTEM_JOB',
      endpoint: 'N/A',
      ipAddress: '127.0.0.1',
      userAgent: 'ERP BACKGROUND JOB',
      remarks,
      meta,
    });
  } catch (error) {
    console.error('[PO settlement audit error]', error);
  }
};

const cancellationEmail = ({ customerName, orderId, lines, bookingDate }) => {
  const cell = 'padding: 7px 12px; border-bottom: 1px solid #eee; font-size: 13px;';
  const head = 'padding: 7px 12px; background: #f4f6f8; color: #555; text-align: left; font-size: 12px; text-transform: uppercase; border-bottom: 2px solid #e3e7eb;';
  const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const rows = lines.map((l) => `
    <tr>
      <td style="${cell}"><strong>${esc(l.skuCode)}</strong></td>
      <td style="${cell} text-align: right;">${l.confirmedQty} pcs</td>
    </tr>`).join('');

  return `
    <p>Hi ${esc(customerName)},</p>
    <p>Your booking <strong>${esc(orderId)}</strong> has been
       <strong>automatically cancelled</strong> because no PO was raised against it
       within ${PO_DEADLINE_DAYS} days of the booking date
       (${new Date(bookingDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}).</p>

    <table style="border-collapse: collapse; margin: 16px 0; width: 100%;">
      <thead>
        <tr>
          <th style="${head}">SKU</th>
          <th style="${head} text-align: right;">Quantity Released</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>

    <p>The reserved quantities have been returned to available stock. You are welcome
       to place a fresh booking for anything you still need.</p>
    <p>Thank you.</p>
  `;
};

/**
 * @param {object} [opts]
 * @param {boolean} [opts.dryRun] Report what would change without writing.
 */
// One run at a time in this process. The schedule is hourly and a slow run can
// still be going when the next one fires; the second simply joins the first.
// Other processes (another server pointed at the same database) are made safe
// by settleBooking, which never settles a line twice.
let inFlight = null;

export const runPoSettlement = (opts = {}) => {
  if (inFlight) {
    console.log('[Job] PO settlement already running — this run joins it.');
    return inFlight;
  }
  inFlight = settleOnce(opts).finally(() => { inFlight = null; });
  return inFlight;
};

const settleOnce = async ({ dryRun = false } = {}) => {
  console.log(`[Job] Starting PO settlement checks${dryRun ? ' (DRY RUN)' : ''}...`);
  const result = { consumed: [], cancelled: [], skipped: 0 };

  // SKUs whose availability this run moved, in either direction. A release
  // hands units back and may make somebody's indent fulfillable; a consume
  // takes them away and must clear any "now available" notice already sent, so
  // a later restock is announced afresh. Collected across the whole run and
  // acted on once at the end — a SKU freed by two bookings is then judged
  // against the final figure rather than an intermediate one.
  const settledSkus = new Set();

  try {
    // Only rows whose stock is still sitting in 'reserved' need settling.
    const rows = await Order.find({
      status: { $ne: 'Cancelled' },
      $or: [{ stockState: 'reserved' }, { stockState: { $exists: false } }],
    });

    // Group into bookings — the PO, and the cancellation, apply per booking.
    const byBooking = new Map();
    for (const r of rows) {
      if (!isReserved(r)) continue;
      if (!byBooking.has(r.orderId)) byBooking.set(r.orderId, []);
      byBooking.get(r.orderId).push(r);
    }

    for (const [orderId, candidate] of byBooking) {
      const locked = candidate.some(isPoGenerated);
      const age = daysSince(bookingDateOf(candidate[0]));

      // ── PO raised → consume permanently ──────────────────────────────────
      if (locked) {
        let lines = candidate;
        if (!dryRun) {
          // Re-read and settled in one transaction, so a desk raising the PO at
          // the same moment cannot consume the same lines twice.
          const { settled } = await runInTransaction(
            (session) => settleBooking({
              orderId,
              action: 'consume',
              session,
              precheck: (fresh) => (fresh.some(isPoGenerated) ? null : 'no-po'),
              ctx: { workflow: 'po-settlement-consume', referenceType: 'booking', referenceId: orderId },
            }),
            { label: 'poSettlement' },
          );
          if (!settled.length) continue;
          lines = settled;
          lines.forEach((l) => settledSkus.add(l.skuCode));
          await logSystemEvent(
            'Booking Stock Consumed',
            `PO raised for ${orderId} — ${lines.reduce((n, l) => n + (l.confirmedQty || 0), 0)} unit(s) permanently deducted from inventory.`,
            { orderId, lines: lines.map((l) => ({ skuCode: l.skuCode, qty: l.confirmedQty })) },
          );
        }
        result.consumed.push({
          orderId,
          units: lines.reduce((n, l) => n + (l.confirmedQty || 0), 0),
          lines: lines.map((l) => ({ skuCode: l.skuCode, qty: l.confirmedQty })),
        });
        continue;
      }

      // ── No PO yet, still inside the window → leave alone ─────────────────
      // Elapsed time, not calendar days: 7 × 24 hours from the booking date.
      if (age < PO_DEADLINE_DAYS) {
        result.skipped++;
        continue;
      }

      // ── Deadline passed → cancel and release ─────────────────────────────
      let lines = candidate;
      const sumOf = (ls) => ls.reduce((n, l) => n + (l.confirmedQty || 0), 0);
      let units = sumOf(lines);
      if (!dryRun) {
        const now = new Date();
        // Read before the lines are rewritten to 'Cancelled'.
        const statusBeforeCancel = bookingStatusOf(candidate);
        // One transaction that re-reads the booking and re-checks the rules on
        // what it reads: a PO raised, or a cancellation made, since the list
        // above was read leaves the booking to whoever got there first. And a
        // second run of this job (another process, an overlapping schedule)
        // finds nothing still reserved, so stock is never released twice.
        const { settled, indentsClosed } = await runInTransaction(
          (session) => settleBooking({
            orderId,
            action: 'release',
            // Its open indent expires with it: no PO means the order is off.
            closeIndent: `Booking ${orderId} expired: no PO raised within ${PO_DEADLINE_DAYS} days`,
            session,
            precheck: (fresh) => {
              if (fresh.some(isPoGenerated)) return 'po-raised';
              if (daysSince(bookingDateOf(fresh[0])) < PO_DEADLINE_DAYS) return 'not-due';
              return null;
            },
            // `remarks` is DELIBERATELY not touched. It used to be rewritten to
            // "Auto-cancelled: no PO raised within 7 days. {original}", which
            // backdated the cancellation onto the booking's own note: the
            // Activity row for a booking confirmed on 18 Nov then read as
            // though it had been cancelled that afternoon, and the remark the
            // desk actually wrote was pushed out of view. The cancellation has
            // three fields of its own below, and the status change is its own
            // row on every screen that shows this — a second copy inside the
            // booking's note was never the record, only a confusing echo.
            set: (row) => ({
              status: 'Cancelled',
              autoCancelledAt: now,
              cancelledAt: now,
              cancellationReason: `No PO raised within ${PO_DEADLINE_DAYS} days`,
              ...releasedAllocations(row, now),
            }),
            ctx: {
              workflow: 'po-settlement-release',
              referenceType: 'booking',
              referenceId: orderId,
              reasonCode: 'REVERSAL',
            },
          }),
          { label: 'poSettlement' },
        );
        if (!settled.length) continue;
        lines = settled;
        units = sumOf(lines);
        lines.forEach((l) => settledSkus.add(l.skuCode));

        await logSystemEvent(
          'Booking Auto-Cancelled (No PO)',
          `Booking ${orderId} cancelled after ${PO_DEADLINE_DAYS} days without a PO. ${units} unit(s) returned to stock.`,
          {
            orderId,
            units,
            lines: lines.map((l) => ({ skuCode: l.skuCode, qty: l.confirmedQty })),
            // The stock-release record: why, when, and which indents the
            // released units had been allocated from.
            reason: `No PO raised within ${PO_DEADLINE_DAYS} days`,
            releasedAt: now,
            indents: indentsReleased(lines),
            indentsClosed: indentsClosed.map((i) => ({ skuCode: i.skuCode, indentNumber: i.indentNumber, quantity: i.quantity })),
          },
        );

        // The lifecycle timeline the customer sees must show why the booking
        // stopped. No actor — this is the settlement job, not a person.
        await recordExternalStatusChange({
          orderId,
          status: 'Cancelled',
          previousStatus: statusBeforeCancel,
          rows: lines,
          remarks: `Auto-cancelled: no PO raised within ${PO_DEADLINE_DAYS} days.`,
          changedAt: now,
        });

        // Tell the customer and the admins.
        const customer = lines[0].user ? await User.findById(lines[0].user).lean() : null;
        if (customer?._id) {
          notifyUser(customer._id, {
            title: 'Booking Auto-Cancelled',
            message: `Booking ${orderId} was cancelled — no PO was raised within ${PO_DEADLINE_DAYS} days. ${units} unit(s) returned to stock.`,
            type: 'order',
          });
        }
        notifyAdmins({
          title: 'Booking Auto-Cancelled (No PO)',
          message: `${orderId} (${lines[0].company || 'customer'}) cancelled after ${PO_DEADLINE_DAYS} days without a PO — ${units} unit(s) released.`,
          type: 'order',
        });

        const to = customer?.email || lines[0].emailId;
        if (to && customer?.preferences?.emailNotifications !== false) {
          await sendEmail(
            to,
            `Booking ${orderId} auto-cancelled — no PO raised`,
            cancellationEmail({
              customerName: customer?.user || customer?.company || lines[0].company || 'Customer',
              orderId,
              lines,
              bookingDate: bookingDateOf(lines[0]),
            }),
            // Copied to the staff member who placed the booking, if the desk did.
            { cc: bookingCc(customer, lines) },
          ).catch((e) => console.error('[poSettlement] email error', e));
        }
      }

      result.cancelled.push({ orderId, units, lines: lines.map((l) => ({ skuCode: l.skuCode, qty: l.confirmedQty })) });
    }

    // Units handed back by an auto-cancellation are real availability, so any
    // PO-less indent they now cover is booked automatically — the same thing
    // that happens when an admin adjusts stock up by hand. Runs last, after
    // every booking has been settled and saved, and never throws.
    //
    // This cannot re-book the indents these cancellations came from: an indent
    // is closed when its booking is raised, and cancelling the booking does not
    // reopen it. Only indents still waiting are eligible.
    if (!dryRun && settledSkus.size) {
      const auto = await processAvailableIndents([...settledSkus]);
      if (auto.bookings) {
        console.log(`[Job] PO settlement: released stock auto-booked `
          + `${auto.booked} indent line(s) into ${auto.bookings} booking(s).`);
      }
    }

    console.log(
      `[Job] PO settlement complete${dryRun ? ' (DRY RUN)' : ''}: ` +
      `${result.consumed.length} booking(s) consumed, ` +
      `${result.cancelled.length} auto-cancelled, ${result.skipped} still within the window.`,
    );
    return result;
  } catch (error) {
    console.error('[Job Error] PO settlement failed:', error);
    return result;
  }
};

export default runPoSettlement;
