import { readInventoryReportConfig } from '../../config/inventoryReport.js';
import {
  claimReportRun, describeRefusal, sendReportWithRetries, alertReportFailure, listRunsOfType,
} from '../../utils/reportRun.js';
import { gatherInventoryHealthReport, occurrenceOf } from './inventoryReport.service.js';
import {
  buildInventoryHealthXlsx, buildInventoryHealthPdf, buildInventoryHealthEmail,
} from './inventoryReport.render.js';

/**
 * The weekly inventory health report, end to end.
 *
 *   claim the week → gather → render → email → record the outcome
 *
 * THE CLAIM COMES FIRST, and it is the part worth reading twice. Every attempt
 * at a given week derives the same `runKey`, and claiming is an INSERT of that
 * key against a unique index — so a second attempt loses on the index rather
 * than on a check-then-act two processes can both pass. That is what makes
 * "the same weekly report is not accidentally sent multiple times" a property
 * of the database rather than a hope about timing.
 *
 * There are more ways to get a second attempt than there look to be: PM2
 * restarting the process across the scheduled minute, a deploy landing on it, an
 * operator running the manual script on the same day, two instances if this is
 * ever scaled out. None are exotic and all are covered by the same one line.
 *
 * The claim, the send-with-retries and the failure alert live in
 * utils/reportRun.js, shared with the weekly booking & indent history report:
 * one implementation of a concurrency guard is one place to get it right.
 *
 * NOTHING HERE THROWS AT ITS CALLER. The cron has nobody to catch for it, and an
 * unhandled rejection in a detached job takes the whole process down under this
 * app's `unhandledRejection` handler — a failed spreadsheet would restart the
 * portal. Every path returns a result object instead, and every failure is on
 * the run record.
 */

const TAG = '[InventoryReport]';
const REPORT_TYPE = 'weekly-inventory-health';

/**
 * Run the report for whichever week `now` falls in.
 *
 * @returns {{ ok: boolean, status: string, reason?: string, runKey: string, summary?: object }}
 */
export const runWeeklyInventoryReport = async ({
  now = new Date(),
  trigger = 'schedule',
  triggeredBy = null,
  force = false,
  config = readInventoryReportConfig(),
} = {}) => {
  const started = Date.now();

  if (config.problems.length) {
    // Refusing to run on a bad configuration is the point of validating it; the
    // alternative is a run that fails halfway and leaves a half-written record.
    console.error(`${TAG} Refusing to run — configuration is invalid:`);
    for (const p of config.problems) console.error(`${TAG}   • ${p}`);
    return { ok: false, status: 'Failed', reason: 'invalid-config', errors: config.problems };
  }

  const occurrence = occurrenceOf(now, config.timezone);
  const runKey = `${REPORT_TYPE}:${occurrence.label}`;

  let claim;
  try {
    claim = await claimReportRun({
      reportType: REPORT_TYPE, runKey, periodLabel: occurrence.label, trigger, triggeredBy, force,
    });
  } catch (error) {
    console.error(`${TAG} Could not claim ${runKey}: ${error.message}`);
    return { ok: false, status: 'Failed', reason: 'claim-failed', runKey, errors: [error.message] };
  }

  if (!claim.claimed) {
    // Not an error. This is the guard doing its job, and saying so plainly is
    // what makes the log readable when a restart lands on the scheduled minute.
    console.log(`${TAG} ${occurrence.label} not run — ${describeRefusal(claim)}.`);
    return { ok: true, status: 'Skipped', reason: claim.reason, runKey, run: claim.run };
  }

  const { run } = claim;
  console.log(`${TAG} ${occurrence.label} starting (${trigger}${claim.retry ? ', retry' : ''}).`);

  try {
    // ── Gather ────────────────────────────────────────────────────────────
    const report = await gatherInventoryHealthReport({
      brands: config.brands,
      thresholdOverrides: config.thresholdOverrides,
      timezone: config.timezone,
      generatedAt: now,
    });

    run.summary = {
      total: report.summary.total,
      healthy: report.summary.healthy,
      low: report.summary.low,
      critical: report.summary.critical,
      outOfStock: report.summary.outOfStock,
      overstock: report.summary.overstock,
      unknown: report.summary.unknown,
    };
    console.log(
      `${TAG} ${occurrence.label}: ${report.summary.total} product(s) — `
      + `${report.summary.outOfStock} out of stock, ${report.summary.critical} critical, `
      + `${report.summary.low} low, ${report.summary.healthy} healthy.`,
    );

    // ── Render ────────────────────────────────────────────────────────────
    // One format failing does not sink the run: a PDF that will not draw is no
    // reason to withhold the spreadsheet, and the email says what it has.
    const attachments = [];
    for (const format of config.formats) {
      try {
        const built = format === 'xlsx'
          ? await buildInventoryHealthXlsx(report)
          : await buildInventoryHealthPdf(report);
        attachments.push(built);
      } catch (error) {
        const message = `Could not generate the ${format.toUpperCase()}: ${error.message}`;
        console.error(`${TAG} ${message}`);
        run.failures.push(message);
      }
    }

    if (attachments.length === 0) {
      throw new Error(
        `No attachment could be generated in ${config.formats.join(' or ')} format.`,
      );
    }

    run.attachments = attachments.map((a) => ({
      fileName: a.fileName, format: a.format, bytes: a.content.length,
    }));

    // ── Send ──────────────────────────────────────────────────────────────
    const subject = `Weekly Inventory Health Report – ${occurrence.label} `
      + `(${report.occurrence.weekStart.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })})`;

    run.recipients = [config.to];
    run.cc = config.cc;

    const delivery = await sendReportWithRetries({
      to: config.to,
      cc: config.cc,
      subject,
      html: buildInventoryHealthEmail(report, attachments),
      attachments: attachments.map((a) => ({
        filename: a.fileName, content: a.content, contentType: a.contentType,
      })),
      maxAttempts: config.maxEmailAttempts,
      run,
      tag: TAG,
      emailKey: 'report.inventoryWeekly',
      context: { periodLabel: occurrence.label },
    });

    run.durationMs = Date.now() - started;
    run.finishedAt = new Date();

    if (!delivery.sent) {
      run.status = 'Failed';
      await run.save();
      console.error(`${TAG} ${occurrence.label} FAILED after ${delivery.attempts} send attempt(s).`);
      await alertReportFailure({
      alertTo: config.alertTo,
      subject: `ACTION NEEDED: weekly inventory report failed — ${occurrence.label}`,
      reportName: 'weekly inventory health report',
      periodLabel: occurrence.label,
      retryCommand: 'node scripts/send-inventory-report.js --force',
      errors: run.failures,
      tag: TAG,
    });
      return {
        ok: false, status: 'Failed', reason: 'email-failed', runKey,
        summary: report.summary, errors: run.failures,
      };
    }

    run.status = 'Completed';
    run.emailedAt = new Date();
    await run.save();

    console.log(
      `${TAG} ${occurrence.label} sent to ${config.to}`
      + `${config.cc.length ? ` (cc ${config.cc.join(', ')})` : ''} — `
      + `${attachments.map((a) => `${a.fileName} ${Math.round(a.content.length / 1024)}KB`).join(', ')}`
      + ` in ${(run.durationMs / 1000).toFixed(1)}s.`,
    );

    return {
      ok: true, status: 'Completed', runKey,
      summary: report.summary,
      attachments: run.attachments,
    };
  } catch (error) {
    // Anything the steps above did not handle themselves: a database that went
    // away, a rendering library throwing, a bug. Recorded, alerted, and NOT
    // rethrown — see the note at the top about unhandledRejection.
    const message = error?.message || String(error);
    console.error(`${TAG} ${occurrence.label} failed: ${message}`);
    run.failures.push(message);
    run.status = 'Failed';
    run.finishedAt = new Date();
    run.durationMs = Date.now() - started;
    await run.save().catch((e) => console.error(`${TAG} Could not even record the failure: ${e.message}`));
    await alertReportFailure({
      alertTo: config.alertTo,
      subject: `ACTION NEEDED: weekly inventory report failed — ${occurrence.label}`,
      reportName: 'weekly inventory health report',
      periodLabel: occurrence.label,
      retryCommand: 'node scripts/send-inventory-report.js --force',
      errors: run.failures,
      tag: TAG,
    });
    return { ok: false, status: 'Failed', reason: 'error', runKey, errors: run.failures };
  }
};

/** The most recent runs, newest first — for the log and for a retry decision. */
export const listReportRuns = async ({ limit = 20 } = {}) =>
  listRunsOfType(REPORT_TYPE, { limit });

export default { runWeeklyInventoryReport, listReportRuns };
