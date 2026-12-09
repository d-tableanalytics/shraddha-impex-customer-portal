/**
 * Turn the alert EMAIL channel on or off, per alert type.
 *
 *   node scripts/alert-email.js                       # show every rule
 *   node scripts/alert-email.js --off SHIPMENT_OVERDUE
 *   node scripts/alert-email.js --on  SHIPMENT_OVERDUE
 *   node scripts/alert-email.js --off-all             # panic switch
 *
 * ---------------------------------------------------------------------------
 * WHY THIS EXISTS AS A SCRIPT
 * ---------------------------------------------------------------------------
 *
 * `PUT /api/v1/inventory/alerts/rules/:alertType` already accepts
 * `emailEnabled`, and the rules table in InventoryAlerts.jsx has a checkbox
 * for it. But THAT SCREEN IS NOT ROUTED — it is exported and imported by
 * nothing, which the module documentation records as deliberate ("the alerts
 * page exists in code but is not routed"). So in the running product there is
 * no button anybody can press.
 *
 * That is an uncomfortable place to leave a feature that sends mail to people.
 * The question that matters is not "how do we switch it on" — the seed does
 * that — it is "it is sending mail somebody does not want, how do we stop it
 * in the next two minutes, without a deploy". Until the screen is routed, this
 * is the answer, and it needs no credentials beyond the ones the server
 * already runs with.
 *
 * It changes ONE field. It cannot enable a rule, change who is notified, alter
 * a threshold or raise an alert — all of which belong to the rules API, where
 * they are audited against a signed-in user.
 */

import 'dotenv/config';
import mongoose from 'mongoose';

import { connectDatabase } from '../config/database.js';
import AlertRule from '../models/AlertRule.js';
import { ALERT_TYPES, ALERT_TYPE_NAMES } from '../models/InventoryAlert.js';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? null : (args[i + 1] ?? true);
};

const ON = flag('--on');
const OFF = flag('--off');
const OFF_ALL = args.includes('--off-all');

const show = async () => {
  const rules = await AlertRule.find({}).lean();
  const byType = new Map(rules.map((r) => [r.alertType, r]));

  console.log('\n  EMAIL  DELIVERY   ALERT TYPE                     NOTIFIES');
  console.log('  ' + '─'.repeat(78));
  for (const type of ALERT_TYPE_NAMES) {
    const r = byType.get(type);
    const on = r?.emailEnabled === true;
    // An email-enabled rule that is not `immediate` would never send, because
    // mail is dispatched from inside the immediate branch. Worth flagging
    // rather than printing a tick that means nothing.
    const inert = on && r?.delivery !== 'immediate';
    console.log(
      `  ${on ? (inert ? ' ⚠  ' : ' ✉  ') : '    '}  `
      + `${(r?.delivery || 'digest').padEnd(10)} ${type.padEnd(30)} `
      + `${(r?.notifyRoles || []).join(', ') || '—'}`,
    );
    if (inert) console.log(`        ↑ email is on but delivery is "${r.delivery}" — nothing will be sent.`);
  }
  console.log('');
};

const setEmail = async (type, value) => {
  if (!ALERT_TYPE_NAMES.includes(type)) {
    console.error(`\n  "${type}" is not an alert type. Known types:\n   ${ALERT_TYPE_NAMES.join('\n   ')}\n`);
    process.exitCode = 1;
    return;
  }
  const before = await AlertRule.findOne({ alertType: type }).lean();
  if (!before) {
    console.error(`\n  No rule row for ${type} yet — it is seeded on the next server boot.\n`);
    process.exitCode = 1;
    return;
  }

  await AlertRule.updateOne({ alertType: type }, { $set: { emailEnabled: value } });
  console.log(
    `\n  ${ALERT_TYPES[type].label}: email ${before.emailEnabled ? 'on' : 'off'} → ${value ? 'ON' : 'OFF'}`,
  );
  if (value && before.delivery !== 'immediate') {
    console.log(`  ⚠ delivery is "${before.delivery}" — mail is only sent for "immediate" rules.`);
  }
  console.log('');
};

const run = async () => {
  await connectDatabase();

  if (OFF_ALL) {
    const { modifiedCount } = await AlertRule.updateMany(
      { emailEnabled: true },
      { $set: { emailEnabled: false } },
    );
    console.log(`\n  Email switched OFF on ${modifiedCount} rule(s). Nothing else was changed.\n`);
  } else if (typeof ON === 'string') {
    await setEmail(ON, true);
  } else if (typeof OFF === 'string') {
    await setEmail(OFF, false);
  } else {
    await show();
  }

  await mongoose.disconnect();
};

run().catch((error) => {
  console.error('[alert-email] failed:', error.message);
  process.exit(1);
});
