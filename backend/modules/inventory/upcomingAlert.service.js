import UpcomingShipment, { OPEN_SHIPMENT_STATUSES, outstandingOf } from '../../models/UpcomingShipment.js';
import InventoryAlert from '../../models/InventoryAlert.js';
import { raiseAlert, clearAlert, loadRules } from './alert.service.js';
import { istDayStart } from '../../utils/businessDay.js';

/**
 * Overdue inbound shipments — the RED row on Upcoming Stock (Module M8).
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS A SWEEP AND NOT A SUBSCRIPTION
 * ---------------------------------------------------------------------------
 *
 * Every other alert in this system is raised from the event bus: a count was
 * submitted, a booking oversold, a projection ran. Something HAPPENED, and the
 * module it happened in announced it.
 *
 * Nothing happens when a shipment becomes late. The ETA is a date on a row and
 * the row does not change — yesterday it was in the future and today it is in
 * the past, with no write, no request and nobody logged in. There is no event
 * to subscribe to, so there is nothing for `alert.subscriber.js` to bind, and
 * this is the one condition that has to be gone looking for.
 *
 * That is also exactly why the feature was reported as "implemented but not
 * working": `statusFor()` in upcomingStock.service.js returns 'Delayed' and the
 * screen paints it red, but that string is computed during a GET and thrown
 * away. Nothing ever observed the crossing.
 *
 * ---------------------------------------------------------------------------
 * WHERE "IT TURNED RED" IS ACTUALLY STORED
 * ---------------------------------------------------------------------------
 *
 * In the alert itself, and nowhere else. No `wasOverdue` flag was added to
 * UpcomingShipment, because the alert engine already persists precisely this:
 * one ACTIVE alert per dedupe key, so the FIRST sweep that finds a shipment
 * late creates (that is the transition, and the only moment mail goes out) and
 * every later sweep touches. A second flag would be a second opinion about the
 * same fact, and the two would drift the first time one was written and the
 * other was not.
 *
 * The inverse matters as much: a shipment that arrives, is cancelled, or has
 * its ETA pushed into the future must have its alert CLEARED, or it can never
 * raise a fresh one if it falls behind again. `clearAlert` unsets `active`
 * rather than flipping a boolean, which frees the partial unique index — so a
 * later delay is a genuinely new alert with its own timestamps, not a
 * resurrection that would lose the difference between "still late" and "late
 * again".
 *
 * ---------------------------------------------------------------------------
 * COST
 * ---------------------------------------------------------------------------
 *
 * Two indexed reads and at most one alert write per late shipment, once a day.
 * The open set is small by nature — these are containers in transit, not
 * catalogue rows — so this does not need batching the way the health sweep
 * does.
 */

/** A shipment with a known ETA that has passed, still open, still owed units. */
const isOverdue = (shipment, today) =>
  shipment.eta != null
  && istDayStart(shipment.eta).getTime() < today
  && outstandingOf(shipment) > 0;

const describe = (shipment, daysLate) => {
  const ref = shipment.shipmentRef ? ` on ${shipment.shipmentRef}` : '';
  const supplier = shipment.supplier ? ` from ${shipment.supplier}` : '';
  return {
    title: `${shipment.skuCode} is ${daysLate} day${daysLate === 1 ? '' : 's'} overdue`,
    message:
      `${outstandingOf(shipment)} unit(s) of ${shipment.skuCode}${ref}${supplier} were expected on `
      + `${istDayStart(shipment.eta).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })} `
      + `and have not been received. The shipment shows as Delayed on Upcoming Stock. `
      + `Confirm the revised arrival date with the supplier, or update the ETA so planning reflects it.`,
  };
};

/**
 * Sweep every open inbound shipment and reconcile its overdue alert.
 *
 * Never throws — it runs from a cron with nobody watching, and a thrown error
 * there is an unhandled rejection that takes the process down (BR-57).
 *
 * @param {object} [options]
 * @param {Date}   [options.now]  injectable clock, so a test can place "today"
 *                                either side of an ETA without touching data.
 * @returns {Promise<{raised:number, touched:number, cleared:number, scanned:number, failed:number}>}
 */
export const sweepOverdueShipments = async ({ now = new Date() } = {}) => {
  const summary = { scanned: 0, raised: 0, touched: 0, cleared: 0, failed: 0 };

  try {
    const today = istDayStart(now).getTime();
    const rule = (await loadRules())('SHIPMENT_OVERDUE');

    const open = await UpcomingShipment.find({ status: { $in: OPEN_SHIPMENT_STATUSES } })
      .select('skuCode brand shipmentRef supplier eta orderedQty receivedQty cancelledQty status')
      .lean();
    summary.scanned = open.length;

    const stillLate = new Set();

    for (const shipment of open) {
      if (!isOverdue(shipment, today)) continue;
      stillLate.add(String(shipment._id));

      const daysLate = Math.round((today - istDayStart(shipment.eta).getTime()) / 86_400_000);
      const { title, message } = describe(shipment, daysLate);

      const result = await raiseAlert({
        alertType: 'SHIPMENT_OVERDUE',
        skuCode: shipment.skuCode,
        brand: shipment.brand,
        title,
        message,
        triggerSource: 'upcoming-stock',
        relatedEntityType: 'upcomingShipment',
        // In the dedupe key, so two late shipments of the SAME SKU — a real
        // case when a supplier splits an order across containers — are two
        // alerts rather than one that silently represents both.
        relatedEntityId: String(shipment._id),
        metadata: {
          daysLate,
          eta: shipment.eta,
          outstanding: outstandingOf(shipment),
          shipmentRef: shipment.shipmentRef,
          supplier: shipment.supplier,
        },
        rule,
      });

      if (!result.ok) summary.failed += 1;
      else if (result.action === 'created') summary.raised += 1;
      else summary.touched += 1;
    }

    /*
      Clear what is no longer late.

      Driven from the ACTIVE ALERTS rather than from the shipment list, because
      the cases that matter are the ones that have left that list: a shipment
      received in full is no longer `Open`, so iterating open shipments alone
      would strand its alert active forever — and a stranded active alert is
      precisely what would stop the next genuine delay from mailing.
    */
    const active = await InventoryAlert.find({ alertType: 'SHIPMENT_OVERDUE', active: true })
      .select('skuCode brand relatedEntityId')
      .lean();

    for (const alert of active) {
      if (stillLate.has(String(alert.relatedEntityId))) continue;
      const { ok } = await clearAlert({
        alertType: 'SHIPMENT_OVERDUE',
        skuCode: alert.skuCode,
        brand: alert.brand,
        relatedEntityId: alert.relatedEntityId,
        note: 'Shipment received, cancelled, or its expected arrival date was revised.',
      });
      if (ok) summary.cleared += 1;
      else summary.failed += 1;
    }

    console.log(
      `[UpcomingAlerts] Swept ${summary.scanned} open shipment(s): `
      + `${summary.raised} raised, ${summary.touched} still late, ${summary.cleared} cleared`
      + (summary.failed ? `, ${summary.failed} failed` : ''),
    );
  } catch (error) {
    summary.failed += 1;
    console.error('[UpcomingAlerts] Sweep failed:', error.message);
  }

  return summary;
};

export default { sweepOverdueShipments };
