/**
 * Admin → Email Settings (modules/email, utils/emailConfig.js, utils/mailer.js).
 *
 * The promise this feature makes: with nothing configured, every email goes
 * out exactly as before. An admin can then switch an email off, change its
 * subject/body/recipients, and change the global sender, Cc lists and shell —
 * but never switch off the sign-in code, never unblock a blocked address, and
 * never reach the screen without the administration.email_settings cell.
 *
 * nodemailer is mocked, so what would have gone over SMTP is captured whole.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { startTestMongo, stopTestMongo, clearCollections } from './helpers/mongo.js';

const sent = [];
mock.module('nodemailer', {
  exports: {
    default: {
      createTransport: () => ({
        sendMail: async (msg) => { sent.push(msg); return { messageId: `m${sent.length}` }; },
      }),
    },
  },
});

process.env.SMTP_HOST = 'smtp.test.local';
process.env.EMAIL_FROM = '"Booking Portal" <support@example.com>';

const { sendEmail } = await import('../utils/mailer.js');
const { COMPANY_CC, BLOCKED_RECIPIENTS, DEFAULT_RECIPIENTS } = await import('../utils/mailRecipients.js');
const { refreshEmailConfig, isEmailEnabled } = await import('../utils/emailConfig.js');
const { default: EmailTemplate } = await import('../models/EmailTemplate.js');
const { default: EmailSetting } = await import('../models/EmailSetting.js');
const { default: EmailConfigChange } = await import('../models/EmailConfigChange.js');
const { default: AuditLog } = await import('../models/AuditLog.js');
const ctl = await import('../modules/email/emailSettings.controller.js');
const { can, authorizeModule } = await import('../middlewares/rbac.js');
const { loadRoles } = await import('../utils/roleResolver.js');
const { stopEmailReports } = await import('../modules/email/reportScheduler.js');

const ADMIN = {
  _id: new mongoose.Types.ObjectId(), user: 'Super', email: 'super@example.com', role: 'Super Admin', permissions: ['*'],
};

before(async () => { await startTestMongo(); await loadRoles(); });
after(async () => {
  // Saving the Reports tab registers real cron jobs; they would keep the
  // process alive.
  stopEmailReports();
  // The RBAC denial below records its audit row without awaiting it.
  await new Promise((r) => setTimeout(r, 200));
  await stopTestMongo();
});
beforeEach(async () => {
  await clearCollections();
  sent.length = 0;
  await refreshEmailConfig();
});

const call = async (handler, req) => {
  const res = { statusCode: 200, payload: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.payload = b; return res; };
  res.set = () => res;
  let err = null;
  await handler({
    body: {}, params: {}, query: {}, headers: {}, method: 'POST', originalUrl: '/test', user: ADMIN, ...req,
  }, res, (e) => { err = e; });
  if (err) throw err;
  return res;
};

/** The exact shell utils/mailer.js wrapped every email in before this feature. */
const ORIGINAL_SHELL = (body) => `
        <div style="font-family: Arial, sans-serif; padding: 20px; color: #333;">
          <h2 style="color: #1a5b9e;">Shraddha Impex Portal Notification</h2>
          <div style="border-top: 2px solid #eee; padding-top: 15px; font-size: 14px; line-height: 1.6;">
            ${body}
          </div>
          <p style="margin-top: 30px; font-size: 12px; color: #777;">
            This is an automated email from the Shraddha Impex Portal. Please do not reply directly to this message.
          </p>
        </div>
      `;

describe('nothing configured = unchanged', () => {
  test('a keyed email goes out exactly as it did before the feature', async () => {
    const ok = await sendEmail('customer@example.com', 'Your Purchase Order #PO-1 has been raised', '<p>Body</p>', {
      cc: ['cc@example.com', ...COMPANY_CC],
      emailKey: 'po.raised',
      context: { customerName: 'A', poNumber: 'PO-1' },
    });
    assert.equal(ok, true);
    assert.equal(sent.length, 1);
    const [msg] = sent;
    assert.equal(msg.subject, 'Your Purchase Order #PO-1 has been raised');
    assert.equal(msg.html, ORIGINAL_SHELL('<p>Body</p>'));
    assert.equal(msg.from, '"Booking Portal" <support@example.com>');
    assert.deepEqual(msg.cc, ['cc@example.com', ...COMPANY_CC]);
  });

  test('every email key is enabled by default', async () => {
    for (const key of ['po.raised', 'booking.confirmed.support', 'auth.otp', 'report.historyWeekly']) {
      assert.equal(await isEmailEnabled(key), true, key);
    }
  });
});

describe('on / off', () => {
  test('a switched-off email is not sent, others still are', async () => {
    await call(ctl.updateTemplate, { params: { key: 'po.raised' }, body: { enabled: false } });
    assert.equal(await sendEmail('c@example.com', 'S', '<p>b</p>', { emailKey: 'po.raised' }), false);
    assert.equal(await sendEmail('c@example.com', 'S', '<p>b</p>', { emailKey: 'booking.confirmed' }), true);
    assert.equal(sent.length, 1);
  });

  test('the sign-in code cannot be switched off — not by its own switch, not by the master switch', async () => {
    const refused = await call(ctl.updateTemplate, { params: { key: 'auth.otp' }, body: { enabled: false } });
    assert.equal(refused.statusCode, 400);
    assert.match(refused.payload.message, /mandatory/);

    await call(ctl.updateSettings, { body: { masterEnabled: false } });
    assert.equal(await sendEmail('u@example.com', 'Your sign-in code', '<p>123456</p>', { emailKey: 'auth.otp' }), true);
    assert.equal(await sendEmail('u@example.com', 'S', '<p>b</p>', { emailKey: 'po.raised' }), false);
  });

  test('report emails are switched in the Reports tab, not by a template switch', async () => {
    const refused = await call(ctl.updateTemplate, { params: { key: 'report.historyWeekly' }, body: { enabled: false } });
    assert.equal(refused.statusCode, 400);
    assert.match(refused.payload.message, /Reports tab/);
  });
});

describe('templates', () => {
  test('subject and body overrides render placeholders, escaped, around {{content}}', async () => {
    const saved = await call(ctl.updateTemplate, {
      params: { key: 'po.raised' },
      body: {
        subject: 'PO {{poNumber}} for {{customerName}}',
        bodyHtml: '<p>Dear {{customerName}},</p>{{content}}<p>Regards</p>',
      },
    });
    assert.equal(saved.statusCode, 200);

    await sendEmail('c@example.com', 'default subject', '<table>lines</table>', {
      emailKey: 'po.raised', context: { customerName: 'A & <B>', poNumber: 'PO-9' },
    });
    assert.equal(sent[0].subject, 'PO PO-9 for A & <B>');
    assert.equal(sent[0].html, ORIGINAL_SHELL('<p>Dear A &amp; &lt;B&gt;,</p><table>lines</table><p>Regards</p>'));
  });

  test('scripts and event handlers are stripped on save; unknown placeholders are refused', async () => {
    const res = await call(ctl.updateTemplate, {
      params: { key: 'po.raised' },
      body: { bodyHtml: '<p onclick="x()">Hi</p><script>alert(1)</script>{{content}}' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.data.bodyHtml, '<p>Hi</p>{{content}}');

    const unknown = await call(ctl.updateTemplate, { params: { key: 'po.raised' }, body: { subject: 'x {{password}}' } });
    assert.equal(unknown.statusCode, 400);
    assert.match(unknown.payload.message, /\{\{password\}\}/);
  });

  test('the sign-in email must keep the code', async () => {
    const res = await call(ctl.updateTemplate, { params: { key: 'auth.otp' }, body: { bodyHtml: '<p>Hello</p>' } });
    assert.equal(res.statusCode, 400);
    assert.match(res.payload.message, /\{\{code\}\}/);
    const ok = await call(ctl.updateTemplate, { params: { key: 'auth.otp' }, body: { bodyHtml: '<p>Code: {{code}}</p>' } });
    assert.equal(ok.statusCode, 200);
  });

  test('reset restores the default wording and recipients but leaves the switch alone', async () => {
    await call(ctl.updateTemplate, {
      params: { key: 'po.raised' },
      body: { enabled: false, subject: 'Custom', recipients: { includeCompanyCc: false, extraCc: ['x@example.com'] } },
    });
    const res = await call(ctl.resetTemplate, { params: { key: 'po.raised' } });
    assert.equal(res.payload.data.subject, null);
    assert.equal(res.payload.data.includeCompanyCc, true);
    assert.deepEqual(res.payload.data.extraCc, []);
    assert.equal(res.payload.data.enabled, false);
  });

  test('preview renders the draft with sample data and the shell; nothing is sent', async () => {
    const res = await call(ctl.previewTemplate, {
      params: { key: 'po.raised' }, body: { subject: 'Hello {{customerName}}' },
    });
    assert.equal(res.payload.data.subject, 'Hello Sample Customer');
    assert.match(res.payload.data.html, /Shraddha Impex Portal Notification/);
    assert.equal(sent.length, 0);
  });

  test('a test email goes to the admin\'s own address only, marked [TEST], even when switched off', async () => {
    await call(ctl.updateTemplate, { params: { key: 'po.raised' }, body: { enabled: false } });
    const res = await call(ctl.sendTestEmail, { params: { key: 'po.raised' }, body: { to: 'someone-else@example.com' } });
    assert.equal(res.statusCode, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, ADMIN.email);
    assert.match(sent[0].subject, /^\[TEST\] /);
  });
});

describe('simple message (plain text)', () => {
  const MARKED = '<p>Hi A,</p><p>Your booking is confirmed.</p>'
    + '<!--email-details--><table>lines</table><!--/email-details--><p>Thank you.</p>';

  test('an unedited email has its details markers removed and is otherwise unchanged', async () => {
    await sendEmail('c@example.com', 'S', MARKED, { emailKey: 'booking.confirmed' });
    assert.equal(
      sent[0].html,
      ORIGINAL_SHELL('<p>Hi A,</p><p>Your booking is confirmed.</p><table>lines</table><p>Thank you.</p>'),
    );
  });

  test('the admin\'s message replaces the wording; [Details] keeps the system tables', async () => {
    const res = await call(ctl.updateTemplate, {
      params: { key: 'booking.confirmed' },
      body: { bodyText: 'Dear {{customerName}},\n\nYour order is **ready**.\nSee below:\n\n{{details}}\n\nRegards' },
    });
    assert.equal(res.statusCode, 200);
    assert.match(res.payload.data.bodyText, /Your order is \*\*ready\*\*/);

    await sendEmail('c@example.com', 'S', MARKED, {
      emailKey: 'booking.confirmed', context: { customerName: 'A & <B>' },
    });
    const html = sent[0].html;
    assert.match(html, /<p>Dear A &amp; &lt;B&gt;,<\/p>/);
    assert.match(html, /<p>Your order is <strong>ready<\/strong>\.<br>See below:<\/p>/);
    assert.match(html, /<table>lines<\/table>/);
    assert.match(html, /<p>Regards<\/p>/);
    assert.doesNotMatch(html, /Your booking is confirmed|email-details/);
  });

  test('typed HTML is shown as text, never run', async () => {
    await call(ctl.updateTemplate, {
      params: { key: 'booking.confirmed' }, body: { bodyText: '<script>alert(1)</script> hi\n\n{{details}}' },
    });
    await sendEmail('c@example.com', 'S', MARKED, { emailKey: 'booking.confirmed' });
    assert.match(sent[0].html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; hi/);
    assert.doesNotMatch(sent[0].html, /<script>/);
  });

  test('saving the standard message unchanged stores nothing; a message replaces an older HTML body', async () => {
    const detail = await call(ctl.getTemplate, { params: { key: 'po.raised' } });
    const standard = detail.payload.data.defaults.bodyText;
    assert.match(standard, /\{\{details\}\}/);
    assert.equal(detail.payload.data.labels.orderId, 'Booking ID');

    const same = await call(ctl.updateTemplate, { params: { key: 'po.raised' }, body: { bodyText: standard } });
    assert.equal(same.payload.data.bodyText, null);

    await call(ctl.updateTemplate, { params: { key: 'po.raised' }, body: { bodyHtml: '<p>old</p>{{content}}' } });
    const res = await call(ctl.updateTemplate, { params: { key: 'po.raised' }, body: { bodyText: 'New\n\n{{details}}' } });
    assert.equal(res.payload.data.bodyText, 'New\n\n{{details}}');
    assert.equal(res.payload.data.bodyHtml, null);

    const reset = await call(ctl.resetTemplate, { params: { key: 'po.raised' } });
    assert.equal(reset.payload.data.bodyText, null);
  });

  test('the sign-in message must keep the code', async () => {
    const res = await call(ctl.updateTemplate, { params: { key: 'auth.otp' }, body: { bodyText: 'Hello {{name}}' } });
    assert.equal(res.statusCode, 400);
    assert.match(res.payload.message, /sign-in code/);
    const ok = await call(ctl.updateTemplate, { params: { key: 'auth.otp' }, body: { bodyText: 'Your code: **{{code}}**' } });
    assert.equal(ok.statusCode, 200);
  });

  test('preview renders the message with the sample details', async () => {
    const res = await call(ctl.previewTemplate, {
      params: { key: 'booking.confirmed' }, body: { bodyText: 'Hello {{customerName}}\n\n{{details}}' },
    });
    assert.equal(res.statusCode, 200);
    assert.match(res.payload.data.html, /<p>Hello Sample Customer<\/p>/);
    assert.match(res.payload.data.html, /BO-2026-000123/);
    assert.doesNotMatch(res.payload.data.html, /Hi Sample Customer/);
  });
});

describe('recipients', () => {
  test('company Cc can be dropped from one email and extra Cc added; the blocklist still applies', async () => {
    const companyAddress = COMPANY_CC[0];
    const blocked = [...BLOCKED_RECIPIENTS][0];
    await call(ctl.updateTemplate, {
      params: { key: 'po.raised' },
      body: { recipients: { includeCompanyCc: false, extraCc: ['audit@example.com', blocked] } },
    });
    await sendEmail('c@example.com', 'S', '<p>b</p>', { emailKey: 'po.raised', cc: ['own@example.com', companyAddress] });
    assert.deepEqual(sent[0].cc, ['own@example.com', 'audit@example.com']);
  });

  test('global Cc and support lists replace the .env defaults; the blocklist only grows', async () => {
    await call(ctl.updateSettings, {
      body: { companyCc: ['records@example.com'], alwaysCc: [], supportTeam: ['help@example.com'], blocked: ['spam@example.com'] },
    });
    assert.deepEqual([...COMPANY_CC], ['records@example.com']);
    assert.equal(BLOCKED_RECIPIENTS.has('spam@example.com'), true);
    for (const floor of DEFAULT_RECIPIENTS.blocked) assert.equal(BLOCKED_RECIPIENTS.has(floor), true);

    // Back to defaults: null means "use .env".
    await call(ctl.updateSettings, { body: { companyCc: null, alwaysCc: null, supportTeam: null, blocked: [] } });
    assert.deepEqual([...COMPANY_CC].sort(), [...new Set([...DEFAULT_RECIPIENTS.companyCc, ...DEFAULT_RECIPIENTS.alwaysCc])].sort());
  });

  test('sender name and shell overrides apply; the From address stays EMAIL_FROM', async () => {
    await call(ctl.updateSettings, {
      body: { senderName: 'Shraddha Orders', shell: { headerTitle: 'Order update', brandColor: '#0f766e' } },
    });
    await sendEmail('c@example.com', 'S', '<p>b</p>', {});
    assert.equal(sent[0].from, '"Shraddha Orders" <support@example.com>');
    assert.match(sent[0].html, /<h2 style="color: #0f766e;">Order update<\/h2>/);
  });

  test('invalid addresses are refused', async () => {
    const res = await call(ctl.updateSettings, { body: { companyCc: ['not-an-email'] } });
    assert.equal(res.statusCode, 400);
  });
});

describe('reports', () => {
  test('an invalid schedule is refused; a valid one is stored and shown as effective', async () => {
    const badCron = await call(ctl.updateReports, { body: { history: { cron: 'every monday' } } });
    assert.equal(badCron.statusCode, 400);

    const ok = await call(ctl.updateReports, {
      body: { history: { cron: '15 9 * * 2', to: 'reports@example.com', timezone: 'Asia/Kolkata' } },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.payload.data.history.effective.cron, '15 9 * * 2');
    assert.equal(ok.payload.data.history.effective.to, 'reports@example.com');
  });
});

describe('history and audit', () => {
  test('every change is recorded in the history and the audit log, newest first', async () => {
    await call(ctl.updateTemplate, { params: { key: 'po.raised' }, body: { enabled: false } });
    await call(ctl.updateTemplate, { params: { key: 'po.raised' }, body: { enabled: true } });
    await call(ctl.updateSettings, { body: { senderName: 'X' } });

    const res = await call(ctl.getHistory, { query: {} });
    assert.deepEqual(res.payload.data.map((r) => r.action), ['update', 'enable', 'disable']);
    assert.equal(res.payload.data[2].actorName, 'Super');
    assert.equal(await EmailConfigChange.countDocuments(), 3);
    assert.equal(await AuditLog.countDocuments({ action: 'Email Settings Updated' }), 3);

    const onlyPo = await call(ctl.getHistory, { query: { key: 'po.raised' } });
    assert.equal(onlyPo.payload.data.length, 2);
  });

  test('a stale save is refused rather than overwriting someone else\'s change', async () => {
    await call(ctl.updateTemplate, { params: { key: 'po.raised' }, body: { subject: 'A' } });
    const stale = await call(ctl.updateTemplate, { params: { key: 'po.raised' }, body: { subject: 'B', expectedVersion: 0 } });
    assert.equal(stale.statusCode, 409);
    assert.equal((await EmailTemplate.findOne({ key: 'po.raised' }).lean()).subject, 'A');
  });

  test('the overview never returns SMTP credentials', async () => {
    process.env.SMTP_PASS = 'super-secret';
    process.env.SMTP_USER = 'smtp-user@example.com';
    const res = await call(ctl.getOverview, { method: 'GET' });
    const text = JSON.stringify(res.payload);
    assert.equal(text.includes('super-secret'), false);
    assert.equal(text.includes('smtp-user@example.com'), false);
    assert.equal(res.payload.data.smtp.configured, true);
    assert.equal(res.payload.data.emails.length > 20, true);
    assert.equal(await EmailSetting.countDocuments(), 0, 'reading creates nothing');
  });
});

describe('RBAC', () => {
  const sales = { _id: new mongoose.Types.ObjectId(), role: 'Sales', status: 'Active' };
  const viewer = {
    _id: new mongoose.Types.ObjectId(), role: 'Sales', status: 'Active', accessMode: 'user',
    userGrants: [{ module: 'administration', submodule: 'email_settings', actions: ['view'] }],
  };

  test('Super Admin has view and edit; a role without the cell has neither', () => {
    assert.equal(can(ADMIN, 'administration', 'email_settings', 'view'), true);
    assert.equal(can(ADMIN, 'administration', 'email_settings', 'edit'), true);
    assert.equal(can(sales, 'administration', 'email_settings', 'view'), false);
    assert.equal(can(sales, 'administration', 'email_settings', 'edit'), false);
  });

  test('a View-only grant reads but cannot change', async () => {
    assert.equal(can(viewer, 'administration', 'email_settings', 'view'), true);
    assert.equal(can(viewer, 'administration', 'email_settings', 'edit'), false);

    const guard = authorizeModule('administration', 'email_settings', 'edit');
    const res = { statusCode: 200, payload: null };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.payload = b; return res; };
    let passed = false;
    await guard({ user: viewer, method: 'PUT', originalUrl: '/api/v1/email-settings/settings', headers: {} }, res, () => { passed = true; });
    assert.equal(passed, false);
    assert.equal(res.statusCode, 403);
  });
});
