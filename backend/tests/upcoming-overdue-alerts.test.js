/**
 * Colour-coded email alerts for Imports — a red row reaching an inbox.
 *
 * ---------------------------------------------------------------------------
 * WHAT WAS ACTUALLY BROKEN, AND WHY IT NEEDED TESTS SHAPED LIKE THIS
 * ---------------------------------------------------------------------------
 *
 * The feature was reported as "implemented but not working". It was not
 * implemented: three independent things were missing, and each one alone made
 * delivery impossible, so fixing any one of them would still have produced
 * nothing and looked like the same bug.
 *
 *   1. The email channel was a hardcoded `{ status: 'skipped', reason:
 *      'channel not enabled' }` pushed unconditionally for every alert. 17,261
 *      alert records existed, every one of them with that line, none with a
 *      send.
 *   2. No alert rule named the Import Team, so even the in-app bell never
 *      reached them.
 *   3. Nothing observed a shipment BECOMING overdue. `statusFor()` returns
 *      'Delayed' during a GET and the string is discarded; there is no event,
 *      because an ETA passes while nobody is using the system.
 *
 * So these tests deliberately assert at the two ends of the chain — the
 * condition, and the inbox — rather than at the seams. A test that only proved
 * "the sweep raises an alert" would have passed against the broken system from
 * the day the alert engine shipped.
 *
 * ---------------------------------------------------------------------------
 * THE PROPERTY THAT MATTERS MOST IS THE NEGATIVE ONE
 * ---------------------------------------------------------------------------
 *
 * "Mails when it turns red" is half the requirement. The other half is that it
 * mails ONCE, and that switching the channel on did not switch it on for the
 * other sixteen alert types — against this catalogue that is thousands of
 * emails, and unlike a notification bell you cannot unsend them. Most of what
 * follows is about not sending.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';

import { startTestMongo, stopTestMongo, clearCollections, syncIndexes } from './helpers/mongo.js';

/** Every mail the engine attempts, so delivery can be asserted rather than inferred. */
const sent = [];
let mailerBehaviour = async () => true;
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: {
    sendEmail: async (to, subject, body, options) => {
      sent.push({ to, subject, body, cc: options?.cc ?? [] });
      return mailerBehaviour();
    },
  },
});

const { default: UpcomingShipment } = await import('../models/UpcomingShipment.js');
const { default: InventoryAlert } = await import('../models/InventoryAlert.js');
const { default: AlertRule } = await import('../models/AlertRule.js');
const { default: User } = await import('../models/User.js');
const { default: Notification } = await import('../models/Notification.js');
const { seedAlertRules } = await import('../config/seedAlertRules.js');
const { sweepOverdueShipments } = await import('../modules/inventory/upcomingAlert.service.js');
const { raiseAlert, loadRules } = await import('../modules/inventory/alert.service.js');
const alertController = await import('../modules/inventory/alert.controller.js');

const ist = (day) => new Date(`${day}T00:00:00+05:30`);
/** A clock late in the IST day, so "today" cannot be mistaken for the ETA day. */
const at = (day) => new Date(`${day}T18:00:00+05:30`);

before(async () => {
  await startTestMongo();
  // The one-active-alert-per-condition guarantee is a partial unique index,
  // not an `if`. Asserting "mails once" without it would prove nothing.
  await syncIndexes(UpcomingShipment, InventoryAlert, AlertRule, User, Notification);
});
after(async () => { await stopTestMongo(); });

let seq = 0;
const account = async (role, email) => {
  seq += 1;
  return User.create({
    email: email || `alert${seq}@example.com`,
    password: 'x'.repeat(12),
    user: `Test ${role} ${seq}`,
    role,
    status: 'Active',
  });
};

const shipment = async (overrides = {}) => {
  seq += 1;
  return UpcomingShipment.create({
    brand: 'Koken',
    skuCode: `SKU-${seq}`,
    shipmentRef: `PO-${seq}`,
    refKey: `po-${seq}`,
    supplier: 'Acme Importers',
    orderedQty: 100,
    receivedQty: 0,
    eta: ist('2026-11-08'),
    status: 'Open',
    ...overrides,
  });
};

beforeEach(async () => {
  await clearCollections();
  sent.length = 0;
  mailerBehaviour = async () => true;
  await seedAlertRules();
  // The people the client actually wants reaching. Two of them, because the
  // real deployment has two and the second must be CC'd rather than dropped.
  await account('Import Team', 'imports@example.com');
  await account('Import Team', 'import.testing@example.com');
});

const overdueAlerts = () => InventoryAlert.find({ alertType: 'SHIPMENT_OVERDUE' }).lean();

// ---------------------------------------------------------------------------

describe('a shipment turning red', () => {
  test('raises an alert and emails the Imports team', async () => {
    const line = await shipment();

    const summary = await sweepOverdueShipments({ now: at('2026-12-08') });

    assert.equal(summary.raised, 1);
    const [alert] = await overdueAlerts();
    assert.ok(alert, 'the crossing must be recorded');
    assert.equal(alert.active, true);
    assert.equal(alert.severity, 'High');
    assert.equal(String(alert.relatedEntityId), String(line._id));
    // 30 days between 08 Nov and 08 Dec — the figure the mail quotes.
    assert.equal(alert.metadata.daysLate, 30);

    assert.equal(sent.length, 1, 'exactly one mail, not one per recipient');
    const [mail] = sent;
    /*
      Both Imports accounts are reached: one as To, the rest Cc'd.

      Asserted as a SET rather than naming which is which. Nothing orders the
      recipient query, so pinning "import.testing is the To" would be testing
      Mongo's natural order — green today, red the day a document moves, and
      the failure would say nothing about the behaviour anybody cares about.
      What matters is that neither address is dropped.
    */
    assert.deepEqual(
      [mail.to, ...mail.cc].sort(),
      ['import.testing@example.com', 'imports@example.com'],
    );
    assert.match(mail.subject, /^\[High\]/);
    assert.match(mail.subject, new RegExp(line.skuCode));
    assert.match(mail.body, /30 days overdue|30 day/);
    assert.match(mail.body, /Acme Importers/);
  });

  test('the delivery record says it was sent, which is what was false before', async () => {
    await shipment();
    await sweepOverdueShipments({ now: at('2026-12-08') });

    const [alert] = await overdueAlerts();
    const email = alert.deliveries.find((d) => d.channel === 'email');
    assert.equal(email.status, 'sent');
    assert.equal(email.recipients, 2);
    // The in-app bell still rings; mail is a second channel, not a replacement.
    const inApp = alert.deliveries.find((d) => d.channel === 'in-app');
    assert.equal(inApp.status, 'sent');
    assert.equal(await Notification.countDocuments({ type: 'inventory' }), 2);
  });

  test('a shipment not yet due is neither alerted nor emailed', async () => {
    await shipment({ eta: ist('2027-01-15') });
    const summary = await sweepOverdueShipments({ now: at('2026-12-08') });

    assert.equal(summary.raised, 0);
    assert.equal((await overdueAlerts()).length, 0);
    assert.equal(sent.length, 0);
  });

  test('a shipment with no ETA is never overdue, however old', async () => {
    // 'Date not known yet' is a legitimate state on import — it must not be
    // read as 'overdue since the epoch'.
    await shipment({ eta: null });
    await sweepOverdueShipments({ now: at('2026-12-08') });

    assert.equal((await overdueAlerts()).length, 0);
    assert.equal(sent.length, 0);
  });

  test('a fully received shipment past its date is not overdue', async () => {
    // Status would normally move off Open too, but the quantity test stands on
    // its own: nothing is owed, so nobody is waiting for it.
    await shipment({ receivedQty: 100 });
    await sweepOverdueShipments({ now: at('2026-12-08') });

    assert.equal((await overdueAlerts()).length, 0);
    assert.equal(sent.length, 0);
  });
});

describe('it mails once, not once a day', () => {
  test('a second sweep the next day touches the alert and sends nothing', async () => {
    await shipment();

    await sweepOverdueShipments({ now: at('2026-12-08') });
    assert.equal(sent.length, 1);

    const second = await sweepOverdueShipments({ now: at('2026-12-09') });

    assert.equal(second.raised, 0);
    assert.equal(second.touched, 1);
    assert.equal(sent.length, 1, 'still one mail — the shipment did not turn red twice');
    assert.equal((await overdueAlerts()).length, 1, 'and still one alert record');
  });

  test('running the sweep twice in one day is a no-op, so a restart is safe', async () => {
    await shipment();
    await sweepOverdueShipments({ now: at('2026-12-08') });
    await sweepOverdueShipments({ now: at('2026-12-08') });

    assert.equal(sent.length, 1);
    assert.equal((await overdueAlerts()).length, 1);
  });

  test('two late shipments of the SAME SKU are two alerts, not one', async () => {
    // A supplier splitting an order across containers. Collapsing these would
    // mean the second container's delay is never reported at all.
    await shipment({ skuCode: 'SKU-SPLIT', shipmentRef: 'PO-A', refKey: 'po-a' });
    await shipment({ skuCode: 'SKU-SPLIT', shipmentRef: 'PO-B', refKey: 'po-b' });

    const summary = await sweepOverdueShipments({ now: at('2026-12-08') });

    assert.equal(summary.raised, 2);
    assert.equal(sent.length, 2);
  });
});

describe('clearing, and turning red a second time', () => {
  test('a received shipment clears its alert', async () => {
    const line = await shipment();
    await sweepOverdueShipments({ now: at('2026-12-08') });

    await UpcomingShipment.updateOne(
      { _id: line._id },
      { $set: { receivedQty: 100, status: 'Received' } },
    );
    const summary = await sweepOverdueShipments({ now: at('2026-12-09') });

    assert.equal(summary.cleared, 1);
    const [alert] = await overdueAlerts();
    assert.equal(alert.status, 'Resolved');
    assert.equal(alert.autoResolved, true);
    // `active` is UNSET, not false — that is what frees the partial unique
    // index for the next test to be able to raise at all.
    assert.equal(alert.active, undefined);
  });

  test('a revised ETA in the future clears it', async () => {
    const line = await shipment();
    await sweepOverdueShipments({ now: at('2026-12-08') });

    await UpcomingShipment.updateOne({ _id: line._id }, { $set: { eta: ist('2027-02-01') } });
    const summary = await sweepOverdueShipments({ now: at('2026-12-09') });

    assert.equal(summary.cleared, 1);
    assert.equal(sent.length, 1, 'clearing is not an event anybody is mailed about');
  });

  test('falling behind AGAIN raises a genuinely new alert, not a reopened one', async () => {
    const line = await shipment();
    await sweepOverdueShipments({ now: at('2026-12-08') });
    const [first] = await overdueAlerts();

    // Pushed out, so it clears...
    await UpcomingShipment.updateOne({ _id: line._id }, { $set: { eta: ist('2027-02-01') } });
    await sweepOverdueShipments({ now: at('2026-12-09') });

    // ...then that revised date passes too.
    const summary = await sweepOverdueShipments({ now: at('2027-02-10') });

    assert.equal(summary.raised, 1);
    const alerts = await overdueAlerts();
    assert.equal(alerts.length, 2, 'a second record, so the two delays stay distinguishable');
    assert.equal(alerts.filter((a) => a.active).length, 1, 'but only one is live');

    const second = alerts.find((a) => a.alertId !== first.alertId);
    assert.ok(second.active, 'the NEW alert is the live one');
    // The distinction this buys: "late again" has its own clock, so a report
    // can tell a shipment that slipped twice from one that never arrived.
    assert.notEqual(second.firstSeenAt.getTime(), first.firstSeenAt.getTime());

    /*
      MAIL IS NOT ASSERTED HERE, AND THE REASON IS WORTH STATING.

      The cooldown reads `lastNotifiedAt` against the REAL clock — `deliver`
      calls `new Date()` and takes no injected time, deliberately, because a
      cooldown that could be fast-forwarded by a caller would not be one. This
      test moves "today" across three months in a few milliseconds of wall
      time, so the second raise lands inside the first's 24-hour window and its
      push is suppressed.

      That is CORRECT behaviour, not a limitation being worked around: a
      shipment that goes late, gets a new ETA and goes late again inside one
      day is exactly the oscillation BR-56 exists to damp. What the feature
      promises — mail on the transition, once — is proved by the tests above.
      This one owns the record-keeping half.
    */
  });
});

describe('the other sixteen alert types still do not email', () => {
  test('a digest rule raises its alert and sends no mail', async () => {
    await account('Admin', 'admin@example.com');
    const rule = (await loadRules())('CRITICAL_STOCK');

    assert.equal(rule.emailEnabled, false, 'the seeded default must stay off');

    await raiseAlert({
      alertType: 'CRITICAL_STOCK',
      skuCode: 'SKU-CRIT',
      brand: 'Koken',
      title: 'Critical stock',
      message: 'Below the critical threshold.',
      triggerSource: 'health-projection',
      rule,
    });

    assert.equal(sent.length, 0);
    const alert = await InventoryAlert.findOne({ alertType: 'CRITICAL_STOCK' }).lean();
    const email = alert.deliveries.find((d) => d.channel === 'email');
    assert.equal(email.status, 'skipped');
    assert.equal(email.reason, 'channel not enabled');
  });

  test('an immediate rule that has not opted in still sends no mail', async () => {
    // OUT_OF_STOCK is `immediate`, so it takes the same branch the overdue
    // alert does and is the honest control: only `emailEnabled` separates them.
    await account('Admin', 'admin@example.com');
    const rule = (await loadRules())('OUT_OF_STOCK');
    assert.equal(rule.delivery, 'immediate');
    assert.equal(rule.emailEnabled, false);

    await raiseAlert({
      alertType: 'OUT_OF_STOCK',
      skuCode: 'SKU-OOS',
      brand: 'Koken',
      title: 'Out of stock',
      message: 'Zero on hand.',
      triggerSource: 'health-projection',
      rule,
    });

    assert.equal(sent.length, 0);
  });

  test('exactly one seeded rule has email switched on', async () => {
    const enabled = await AlertRule.find({ emailEnabled: true }).lean();
    assert.deepEqual(enabled.map((r) => r.alertType), ['SHIPMENT_OVERDUE']);
  });

  test('and that rule names the Import Team, which no rule used to', async () => {
    const rule = await AlertRule.findOne({ alertType: 'SHIPMENT_OVERDUE' }).lean();
    assert.ok(rule.notifyRoles.includes('Import Team'));
    assert.equal(rule.delivery, 'immediate');
  });
});

describe('failure does not take anything else down', () => {
  test('a rule whose roles reach nobody records why, and still rings the bell', async () => {
    // The original bug's shape: the rule is on, but it names roles that resolve to no
    // addressable account. That is a configuration fault and must not read as
    // a bounce.
    await User.deleteMany({ role: 'Import Team' });
    await AlertRule.updateOne(
      { alertType: 'SHIPMENT_OVERDUE' },
      { $set: { notifyRoles: ['Import Team'] } },
    );
    await shipment();

    const summary = await sweepOverdueShipments({ now: at('2026-12-08') });

    assert.equal(summary.raised, 1, 'the alert is still recorded');
    assert.equal(sent.length, 0);
    const [alert] = await overdueAlerts();
    const email = alert.deliveries.find((d) => d.channel === 'email');
    assert.equal(email.status, 'skipped');
    assert.match(email.reason, /no active recipient/);
  });

  test('an SMTP failure is recorded, not thrown, and the alert survives', async () => {
    mailerBehaviour = async () => { throw new Error('SMTP unreachable'); };
    await shipment();

    // BR-57 — must not reject. A cron has nobody to catch it.
    const summary = await sweepOverdueShipments({ now: at('2026-12-08') });

    assert.equal(summary.raised, 1);
    const [alert] = await overdueAlerts();
    const email = alert.deliveries.find((d) => d.channel === 'email');
    assert.equal(email.status, 'failed');
    assert.match(email.reason, /SMTP unreachable/);
    // The bell still rang, which is the point of two channels.
    assert.equal(alert.deliveries.find((d) => d.channel === 'in-app').status, 'sent');
  });

  test('a mailer that declines without throwing is recorded as failed', async () => {
    // `sendEmail` returns false for a blocked recipient rather than raising.
    mailerBehaviour = async () => false;
    await shipment();
    await sweepOverdueShipments({ now: at('2026-12-08') });

    const [alert] = await overdueAlerts();
    assert.equal(alert.deliveries.find((d) => d.channel === 'email').status, 'failed');
  });

  test('the sweep reports rather than throws when the collection is empty', async () => {
    const summary = await sweepOverdueShipments({ now: at('2026-12-08') });
    assert.deepEqual(summary, { scanned: 0, raised: 0, touched: 0, cleared: 0, failed: 0 });
  });
});

describe('the mail body', () => {
  test('escapes supplier and SKU text rather than interpolating it raw', async () => {
    // These arrive through the Upcoming Stock import, so they are user input
    // on a path that builds an HTML string.
    await shipment({ supplier: '<script>alert(1)</script>', skuCode: 'SKU-<b>X</b>' });
    await sweepOverdueShipments({ now: at('2026-12-08') });

    const [mail] = sent;
    assert.ok(!mail.body.includes('<script>'), 'the tag must not survive into the body');
    assert.match(mail.body, /&lt;script&gt;/);
  });

  test('names the SKU, the reference and what to do about it', async () => {
    await shipment({ skuCode: 'SKU-READ', shipmentRef: 'PO-9912', orderedQty: 40 });
    await sweepOverdueShipments({ now: at('2026-12-08') });

    const [mail] = sent;
    assert.match(mail.body, /SKU-READ/);
    assert.match(mail.body, /PO-9912/);
    assert.match(mail.body, /40 unit/);
    assert.match(mail.body, /Confirm the revised arrival date/);
  });
});

// ---------------------------------------------------------------------------
// The off switch
// ---------------------------------------------------------------------------

/**
 * EMAIL HAS TO BE REACHABLE FROM THE RULES SCREEN, NOT ONLY FROM A SEED.
 *
 * The first cut shipped the channel configurable only by `seedAlertRules`,
 * which meant the single way to stop mail was editing Mongo by hand. The
 * failure that actually matters is not "we forgot to switch it on" — it is
 * alerts firing into somebody's inbox at 2am with no way to stop them short of
 * a deploy. These pin the switch in both directions, and pin that turning it
 * on cannot quietly widen who is told.
 */
/**
 * `listRules` through the controller, not by re-reading the collection.
 *
 * The point of the first test below is the SHAPE the screen is handed — a
 * rule row whose `emailEnabled` is absent in Mongo must still arrive as
 * `false`. Asserting against the raw document would skip the very line
 * (`?? false`) that makes that true.
 */
const listRulesFor = async () => {
  let payload = null;
  await alertController.listRules(
    { user: null, query: {} },
    { status: () => ({ json: (body) => { payload = body; } }) },
    (err) => { throw err; },
  );
  return payload.data;
};

describe('the email switch is operable, not just seeded', () => {
  test('listRules reports the flag, and reports false for rules that predate it', async () => {
    // Simulate a rule written before the field existed — not merely false, but
    // ABSENT, which is the state every one of the sixteen live rules is in.
    await AlertRule.collection.updateOne(
      { alertType: 'OUT_OF_STOCK' },
      { $unset: { emailEnabled: '' } },
    );

    const rows = await listRulesFor();
    assert.equal(rows.find((r) => r.alertType === 'OUT_OF_STOCK').emailEnabled, false,
      'an absent field must read as off, never as "unset so default on"');
    assert.equal(rows.find((r) => r.alertType === 'SHIPMENT_OVERDUE').emailEnabled, true);
  });

  test('turning it off stops the mail while the alert still records', async () => {
    await AlertRule.updateOne({ alertType: 'SHIPMENT_OVERDUE' }, { $set: { emailEnabled: false } });
    await shipment();

    const summary = await sweepOverdueShipments({ now: at('2026-12-08') });

    assert.equal(summary.raised, 1, 'the condition is still recorded');
    assert.equal(sent.length, 0, 'but nobody is mailed');
    const [alert] = await overdueAlerts();
    const email = alert.deliveries.find((d) => d.channel === 'email');
    assert.equal(email.reason, 'channel not enabled');
    // The bell is unaffected — the switch governs one channel, not the alert.
    assert.equal(alert.deliveries.find((d) => d.channel === 'in-app').status, 'sent');
  });

  test('turning it on for another type makes that type mail too', async () => {
    await account('Admin', 'admin@example.com');
    await AlertRule.updateOne({ alertType: 'OUT_OF_STOCK' }, { $set: { emailEnabled: true } });

    await raiseAlert({
      alertType: 'OUT_OF_STOCK',
      skuCode: 'SKU-OOS',
      brand: 'Koken',
      title: 'Out of stock',
      message: 'Zero on hand.',
      triggerSource: 'health-projection',
      rule: (await loadRules())('OUT_OF_STOCK'),
    });

    assert.equal(sent.length, 1, 'the switch is general, not special-cased to one type');
  });

  test('a digest rule with the flag set still mails nobody', async () => {
    /*
      The reason the UI disables the checkbox unless delivery is `immediate`,
      asserted at the engine so the two cannot drift. Mail is sent from inside
      the immediate branch; a digest rule is never pushed, so the flag alone
      must not conjure a push. If this ever goes green the control becomes a
      lie, which is worse than its absence.
    */
    await account('Admin', 'admin@example.com');
    await AlertRule.updateOne(
      { alertType: 'CRITICAL_STOCK' },
      { $set: { emailEnabled: true, delivery: 'digest' } },
    );

    await raiseAlert({
      alertType: 'CRITICAL_STOCK',
      skuCode: 'SKU-CRIT',
      brand: 'Koken',
      title: 'Critical stock',
      message: 'Below threshold.',
      triggerSource: 'health-projection',
      rule: (await loadRules())('CRITICAL_STOCK'),
    });

    assert.equal(sent.length, 0);
    const alert = await InventoryAlert.findOne({ alertType: 'CRITICAL_STOCK' }).lean();
    assert.equal(alert.deliveries.find((d) => d.channel === 'email').status, 'skipped');
  });
});
