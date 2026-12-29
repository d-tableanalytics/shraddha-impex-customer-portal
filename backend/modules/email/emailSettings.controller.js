import cron from 'node-cron';

import EmailSetting from '../../models/EmailSetting.js';
import EmailTemplate from '../../models/EmailTemplate.js';
import EmailConfigChange from '../../models/EmailConfigChange.js';
import { currentPortal } from '../../config/portal.js';
import { recordAudit } from '../../utils/auditLog.js';
import { sendEmail } from '../../utils/mailer.js';
import { DEFAULT_RECIPIENTS } from '../../utils/mailRecipients.js';
import {
  EMAIL_CATALOG, EMAIL_GROUPS, getCatalogEntry, PLACEHOLDER_LABELS,
} from '../../utils/emailCatalog.js';
import { extractDetails, renderPlainText, stripDetailMarkers } from '../../utils/emailDetails.js';
import {
  refreshEmailConfig, renderTemplate, placeholdersIn, sanitizeEmailHtml, shellFor, wrapInShell,
  fromLine, DEFAULT_SHELL, isAlwaysOn, reportEnvOverrides,
} from '../../utils/emailConfig.js';
import { readInventoryReportConfig } from '../../config/inventoryReport.js';
import { readHistoryReportConfig } from '../../config/historyReport.js';
import { scheduleEmailReports } from './reportScheduler.js';

/**
 * Admin → Email Settings (Customer Portal).
 *
 * Reads need administration.email_settings.view; every write, reset and test
 * send needs .edit (see emailSettings.routes.js). Every write is validated
 * here, recorded in AuditLog AND in EmailConfigChange (the history this screen
 * shows), and takes effect on the next email — the cache is refreshed on save.
 *
 * SMTP credentials never pass through here: the overview reports only whether
 * SMTP is configured, its host and port, and the From address.
 */

const portal = () => currentPortal();

const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const HEX_RE = /^#[0-9a-fA-F]{3,8}$/;
const MAX_SUBJECT = 300;
const MAX_BODY = 100 * 1024;
const MAX_TEXT = 20 * 1024;
const REPORT_FORMATS = ['xlsx', 'pdf', 'both'];

const bad = (res, message, extra = {}) => res.status(400).json({ success: false, message, ...extra });

const actorName = (user) => user?.user || user?.name || user?.email || 'Unknown';

/** A list of addresses from an array or a comma/newline separated string. */
const parseEmails = (value, label, errors) => {
  if (value === null) return null;
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[,;\n]/);
  const cleaned = [...new Set(list.map((a) => String(a ?? '').trim()).filter(Boolean))];
  const invalid = cleaned.filter((a) => !EMAIL_RE.test(a));
  if (invalid.length) errors.push(`${label}: not a valid email address — ${invalid.join(', ')}.`);
  return cleaned;
};

const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const logChange = async (req, { target, key = null, action, summary, before, after }) => {
  await EmailConfigChange.create({
    portal: portal(),
    target,
    key,
    action,
    summary,
    before: before ?? null,
    after: after ?? null,
    actor: req.user?._id || null,
    actorName: actorName(req.user),
  });
  await recordAudit(req.user, 'Email Settings Updated', summary, req, {
    meta: { target, key, action, before: before ?? null, after: after ?? null },
  });
};

const smtpStatus = () => {
  const host = process.env.SMTP_HOST || '';
  const configured = Boolean(host) && host !== 'smtp.example.com';
  const from = process.env.EMAIL_FROM || '';
  return {
    configured,
    host: configured ? host : null,
    port: configured ? Number(process.env.SMTP_PORT || 587) : null,
    fromAddress: (from.match(/<([^>]+)>/) || [null, from.trim() || null])[1],
    fromName: (from.match(/^\s*"?([^"<]+?)"?\s*</) || [null, null])[1],
    note: 'SMTP host, user and password are read from the server .env file and are never stored or shown here.',
  };
};

const storedSettings = async () => EmailSetting.findOne({ portal: portal() }).lean();

/** Stored value + the default it falls back to, for the General tab. */
const describeSettings = (s) => ({
  masterEnabled: s?.masterEnabled !== false,
  senderName: s?.senderName ?? null,
  companyCc: s?.companyCc ?? null,
  alwaysCc: s?.alwaysCc ?? null,
  supportTeam: s?.supportTeam ?? null,
  blocked: s?.blocked ?? [],
  shell: {
    headerTitle: s?.shell?.headerTitle ?? null,
    footerText: s?.shell?.footerText ?? null,
    brandColor: s?.shell?.brandColor ?? null,
  },
  version: s?.version ?? 0,
  updatedAt: s?.updatedAt ?? null,
});

const describeReports = (s) => {
  const env = { ...process.env, ...reportEnvOverrides(s) };
  const pick = (cfg, stored) => ({
    effective: {
      enabled: cfg.enabled,
      cron: cfg.schedule,
      timezone: cfg.timezone,
      to: cfg.to,
      cc: cfg.cc,
      alertTo: cfg.alertTo,
      format: cfg.format,
      usable: cfg.usable,
      problems: cfg.problems,
    },
    stored: {
      enabled: stored?.enabled ?? null,
      cron: stored?.cron ?? null,
      timezone: stored?.timezone ?? null,
      to: stored?.to ?? null,
      cc: stored?.cc ?? null,
      alertTo: stored?.alertTo ?? null,
      format: stored?.format ?? null,
    },
  });
  return {
    inventory: pick(readInventoryReportConfig(env), s?.reports?.inventory),
    history: pick(readHistoryReportConfig(env), s?.reports?.history),
  };
};

const describeEmail = (entry, tpl) => ({
  key: entry.key,
  label: entry.label,
  group: entry.group,
  audience: entry.audience,
  trigger: entry.trigger,
  recipients: entry.recipients,
  locked: Boolean(entry.locked),
  controlledBy: entry.controlledBy || null,
  placeholders: entry.placeholders,
  enabled: isAlwaysOn(entry.key) ? true : tpl?.enabled !== false,
  customized: Boolean(tpl?.subject || tpl?.bodyText || tpl?.bodyHtml),
  includeCompanyCc: tpl?.recipients?.includeCompanyCc !== false,
  extraCc: tpl?.recipients?.extraCc || [],
  version: tpl?.version ?? 0,
  updatedAt: tpl?.updatedAt ?? null,
});

// ── GET / ────────────────────────────────────────────────────────────────

export const getOverview = async (req, res, next) => {
  try {
    const [settings, templates] = await Promise.all([
      storedSettings(),
      EmailTemplate.find({ portal: portal() }).lean(),
    ]);
    const byKey = new Map(templates.map((t) => [t.key, t]));
    res.status(200).json({
      success: true,
      data: {
        portal: portal(),
        groups: EMAIL_GROUPS,
        emails: EMAIL_CATALOG.map((e) => describeEmail(e, byKey.get(e.key))),
        settings: describeSettings(settings),
        defaults: {
          companyCc: [...DEFAULT_RECIPIENTS.companyCc],
          alwaysCc: [...DEFAULT_RECIPIENTS.alwaysCc],
          supportTeam: [...DEFAULT_RECIPIENTS.supportTeam],
          blockedFloor: [...DEFAULT_RECIPIENTS.blocked],
          shell: { ...DEFAULT_SHELL },
          senderName: smtpStatus().fromName,
        },
        reports: describeReports(settings),
        smtp: smtpStatus(),
      },
    });
  } catch (error) {
    next(error);
  }
};

// ── PUT /settings ────────────────────────────────────────────────────────

export const updateSettings = async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = [];
    const current = await storedSettings();

    if (body.expectedVersion !== undefined && Number(body.expectedVersion) !== (current?.version ?? 0)) {
      return res.status(409).json({
        success: false,
        message: 'Someone else changed the email settings since you opened them. Reload and try again.',
      });
    }

    const draft = describeSettings(current);
    delete draft.version;
    delete draft.updatedAt;

    if ('masterEnabled' in body) {
      if (typeof body.masterEnabled !== 'boolean') errors.push('masterEnabled must be true or false.');
      else draft.masterEnabled = body.masterEnabled;
    }
    if ('senderName' in body) {
      const v = body.senderName === null ? null : String(body.senderName ?? '').trim();
      if (v && v.length > 80) errors.push('Sender name must be 80 characters or fewer.');
      else if (v && /["<>\r\n]/.test(v)) errors.push('Sender name cannot contain quotes, angle brackets or line breaks.');
      else draft.senderName = v || null;
    }
    for (const [field, label] of [
      ['companyCc', 'Company Cc'], ['alwaysCc', 'Always Cc'], ['supportTeam', 'Support team'], ['blocked', 'Blocked addresses'],
    ]) {
      if (!(field in body)) continue;
      const list = parseEmails(body[field], label, errors);
      draft[field] = field === 'blocked' ? (list || []) : list;
    }
    if (Array.isArray(draft.supportTeam) && draft.supportTeam.length === 0) {
      errors.push('Support team needs at least one address, or reset it to the default.');
    }
    if (body.shell && typeof body.shell === 'object') {
      const s = body.shell;
      if ('headerTitle' in s) {
        const v = s.headerTitle === null ? null : String(s.headerTitle ?? '').trim();
        if (v && v.length > 120) errors.push('Header title must be 120 characters or fewer.');
        else draft.shell.headerTitle = v || null;
      }
      if ('footerText' in s) {
        const v = s.footerText === null ? null : String(s.footerText ?? '').trim();
        if (v && v.length > 500) errors.push('Footer text must be 500 characters or fewer.');
        else draft.shell.footerText = v || null;
      }
      if ('brandColor' in s) {
        const v = s.brandColor === null ? null : String(s.brandColor ?? '').trim();
        if (v && !HEX_RE.test(v)) errors.push('Brand colour must be a hex colour such as #1a5b9e.');
        else draft.shell.brandColor = v || null;
      }
    }

    if (errors.length) return bad(res, errors.join(' '), { errors });

    const before = describeSettings(current);
    delete before.version;
    delete before.updatedAt;
    if (sameJson(before, draft)) {
      return res.status(200).json({ success: true, data: describeSettings(current), unchanged: true });
    }

    const saved = await EmailSetting.findOneAndUpdate(
      { portal: portal() },
      {
        $set: {
          masterEnabled: draft.masterEnabled,
          senderName: draft.senderName,
          companyCc: draft.companyCc,
          alwaysCc: draft.alwaysCc,
          supportTeam: draft.supportTeam,
          blocked: draft.blocked,
          shell: draft.shell,
          updatedBy: req.user?._id || null,
        },
        $inc: { version: 1 },
        $setOnInsert: { portal: portal() },
      },
      { new: true, upsert: true, lean: true },
    );
    await refreshEmailConfig();

    const changed = Object.keys(draft).filter((k) => !sameJson(before[k], draft[k]));
    await logChange(req, {
      target: 'settings',
      action: 'masterEnabled' in body && before.masterEnabled !== draft.masterEnabled
        ? (draft.masterEnabled ? 'enable' : 'disable')
        : 'update',
      summary: `Email settings updated: ${changed.join(', ')}.`,
      before: Object.fromEntries(changed.map((k) => [k, before[k]])),
      after: Object.fromEntries(changed.map((k) => [k, draft[k]])),
    });

    res.status(200).json({ success: true, data: describeSettings(saved) });
  } catch (error) {
    next(error);
  }
};

// ── PUT /reports ─────────────────────────────────────────────────────────

const validTimezone = (tz) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

export const updateReports = async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = [];
    const current = await storedSettings();
    const nextReports = {
      inventory: { ...describeReports(current).inventory.stored },
      history: { ...describeReports(current).history.stored },
    };

    for (const name of ['inventory', 'history']) {
      const input = body[name];
      if (!input || typeof input !== 'object') continue;
      const label = name === 'inventory' ? 'Inventory report' : 'History report';
      const r = nextReports[name];

      if ('enabled' in input) {
        if (input.enabled !== null && typeof input.enabled !== 'boolean') errors.push(`${label}: enabled must be true, false or null.`);
        else r.enabled = input.enabled;
      }
      if ('cron' in input) {
        const v = input.cron === null ? null : String(input.cron ?? '').trim();
        if (v && !cron.validate(v)) errors.push(`${label}: "${v}" is not a valid schedule (five fields, e.g. "0 8 * * 1").`);
        else r.cron = v || null;
      }
      if ('timezone' in input) {
        const v = input.timezone === null ? null : String(input.timezone ?? '').trim();
        if (v && !validTimezone(v)) errors.push(`${label}: "${v}" is not a known time zone.`);
        else r.timezone = v || null;
      }
      for (const field of ['to', 'alertTo']) {
        if (!(field in input)) continue;
        const v = input[field] === null ? null : String(input[field] ?? '').trim();
        if (v && !EMAIL_RE.test(v)) errors.push(`${label}: ${field === 'to' ? 'To' : 'Failure alert'} is not a valid email address.`);
        else r[field] = v || null;
      }
      if ('cc' in input) r.cc = parseEmails(input.cc, `${label} Cc`, errors);
      if ('format' in input) {
        const v = input.format === null ? null : String(input.format ?? '').trim();
        if (v && !REPORT_FORMATS.includes(v)) errors.push(`${label}: format must be xlsx, pdf or both.`);
        else r.format = v || null;
      }
    }

    if (errors.length) return bad(res, errors.join(' '), { errors });

    // Validated exactly as the report job will read it, so a combination that
    // passes here cannot fail at 08:00 on Monday.
    const preview = describeReports({ reports: nextReports });
    const problems = [
      ...preview.inventory.effective.problems.map((p) => `Inventory report: ${p}`),
      ...preview.history.effective.problems.map((p) => `History report: ${p}`),
    ];
    if (problems.length) return bad(res, problems.join(' '), { errors: problems });

    const before = describeReports(current);
    if (sameJson({ i: before.inventory.stored, h: before.history.stored }, { i: nextReports.inventory, h: nextReports.history })) {
      return res.status(200).json({ success: true, data: before, unchanged: true });
    }

    const saved = await EmailSetting.findOneAndUpdate(
      { portal: portal() },
      {
        $set: { reports: nextReports, updatedBy: req.user?._id || null },
        $inc: { version: 1 },
        $setOnInsert: { portal: portal() },
      },
      { new: true, upsert: true, lean: true },
    );
    await refreshEmailConfig();
    await scheduleEmailReports({ describe: false });

    await logChange(req, {
      target: 'reports',
      action: 'update',
      summary: 'Report schedules and recipients updated.',
      before: { inventory: before.inventory.stored, history: before.history.stored },
      after: nextReports,
    });

    res.status(200).json({ success: true, data: describeReports(saved) });
  } catch (error) {
    next(error);
  }
};

// ── Templates ────────────────────────────────────────────────────────────

const findEntry = (req, res) => {
  const entry = getCatalogEntry(String(req.params.key || ''));
  if (!entry) {
    res.status(404).json({ success: false, message: 'Unknown email.' });
    return null;
  }
  return entry;
};

const FIELD_NAMES = {
  enabled: 'on/off', subject: 'subject', bodyText: 'message', bodyHtml: 'HTML body', recipients: 'recipients',
};

const ALWAYS_ALLOWED = ['content', 'defaultSubject', 'details'];

/** Same text, ignoring how lines and spaces were typed. */
const sameText = (a, b) => String(a ?? '').replace(/\s+/g, ' ').trim() === String(b ?? '').replace(/\s+/g, ' ').trim();

/**
 * Validate a subject/body draft for one email.
 * Returns only the fields it was given: { subject?, bodyText?, bodyHtml? }.
 */
const validateDraft = (entry, { subject, bodyText, bodyHtml }, errors) => {
  const allowed = new Set([...entry.placeholders, ...ALWAYS_ALLOWED]);
  const out = {};

  if (subject !== undefined) {
    const v = subject === null ? null : String(subject).trim();
    if (v && v.length > MAX_SUBJECT) errors.push(`Subject must be ${MAX_SUBJECT} characters or fewer.`);
    if (v && /[\r\n]/.test(v)) errors.push('Subject must be a single line.');
    const unknown = placeholdersIn(v).filter((p) => !allowed.has(p) || p === 'content' || p === 'details');
    if (unknown.length) errors.push(`Subject uses fields this email does not have: ${unknown.map((p) => `{{${p}}}`).join(', ')}.`);
    out.subject = v || null;
  }

  if (bodyText !== undefined) {
    let v = bodyText === null ? null : String(bodyText).replace(/\r\n?/g, '\n').trim();
    if (v && v.length > MAX_TEXT) errors.push('The message is too long (20,000 characters maximum).');
    const unknown = placeholdersIn(v).filter((p) => !allowed.has(p));
    if (unknown.length) errors.push(`The message uses fields this email does not have: ${unknown.map((p) => `{{${p}}}`).join(', ')}.`);
    // The sign-in code must stay in the sign-in email, or nobody can sign in.
    if (entry.key === 'auth.otp' && v && !/\{\{\s*(code|details|content)\s*\}\}/.test(v)) {
      errors.push('The sign-in email must include the sign-in code ([Details] or [Sign-in code]), or users will not receive their code.');
    }
    // The standard message, unchanged, IS the default: store nothing.
    if (v && sameText(v, entry.defaultText)) v = null;
    out.bodyText = v || null;
  }

  if (bodyHtml !== undefined) {
    let v = bodyHtml === null ? null : String(bodyHtml);
    if (v && v.length > MAX_BODY) errors.push('Body is too large (100 KB maximum).');
    v = v ? sanitizeEmailHtml(v).trim() : null;
    const unknown = placeholdersIn(v).filter((p) => !allowed.has(p));
    if (unknown.length) errors.push(`Body uses placeholders this email does not have: ${unknown.map((p) => `{{${p}}}`).join(', ')}.`);
    // The sign-in code must stay in the sign-in email, or nobody can sign in.
    if (entry.key === 'auth.otp' && v && !/\{\{\s*(code|content)\s*\}\}/.test(v)) {
      errors.push('The sign-in email must include {{code}} (or {{content}}), or users will not receive their code.');
    }
    out.bodyHtml = v || null;
  }
  return out;
};

const templateDetail = (entry, tpl) => ({
  ...describeEmail(entry, tpl),
  subject: tpl?.subject ?? null,
  bodyText: tpl?.bodyText ?? null,
  bodyHtml: tpl?.bodyHtml ?? null,
  defaults: {
    subject: '{{defaultSubject}}',
    // The standard message in plain words, as the simple editor shows it.
    bodyText: entry.defaultText,
    bodyHtml: '{{content}}',
  },
  // Friendly names for the fields, e.g. orderId → "Booking ID".
  labels: Object.fromEntries(
    [...entry.placeholders, 'details', 'defaultSubject']
      .map((p) => [p, PLACEHOLDER_LABELS[p] || p]),
  ),
  sample: { subject: entry.sample.subject },
});

export const getTemplate = async (req, res, next) => {
  try {
    const entry = findEntry(req, res);
    if (!entry) return undefined;
    const tpl = await EmailTemplate.findOne({ portal: portal(), key: entry.key }).lean();
    return res.status(200).json({ success: true, data: templateDetail(entry, tpl) });
  } catch (error) {
    return next(error);
  }
};

export const updateTemplate = async (req, res, next) => {
  try {
    const entry = findEntry(req, res);
    if (!entry) return undefined;
    const body = req.body || {};
    const errors = [];
    const current = await EmailTemplate.findOne({ portal: portal(), key: entry.key }).lean();

    if (body.expectedVersion !== undefined && Number(body.expectedVersion) !== (current?.version ?? 0)) {
      return res.status(409).json({
        success: false,
        message: 'Someone else changed this email since you opened it. Reload and try again.',
      });
    }

    const draft = {
      enabled: current?.enabled !== false,
      subject: current?.subject ?? null,
      bodyText: current?.bodyText ?? null,
      bodyHtml: current?.bodyHtml ?? null,
      recipients: {
        includeCompanyCc: current?.recipients?.includeCompanyCc !== false,
        extraCc: current?.recipients?.extraCc || [],
      },
    };

    if ('enabled' in body) {
      if (typeof body.enabled !== 'boolean') errors.push('enabled must be true or false.');
      else if (body.enabled === false && entry.locked) errors.push(`"${entry.label}" is mandatory and cannot be switched off.`);
      else if (body.enabled === false && entry.controlledBy === 'reports') errors.push(`"${entry.label}" is switched on and off in the Reports tab.`);
      else draft.enabled = body.enabled;
    }
    Object.assign(draft, validateDraft(entry, {
      subject: body.subject, bodyText: body.bodyText, bodyHtml: body.bodyHtml,
    }, errors));
    // validateDraft only returns the fields it was given; restore the others.
    if (body.subject === undefined) draft.subject = current?.subject ?? null;
    if (body.bodyText === undefined) draft.bodyText = current?.bodyText ?? null;
    if (body.bodyHtml === undefined) draft.bodyHtml = current?.bodyHtml ?? null;
    // A message saved in the simple editor replaces any older HTML body.
    if (body.bodyText !== undefined) draft.bodyHtml = null;
    // `{{defaultSubject}}` / `{{content}}` alone ARE the defaults: store nothing.
    if (draft.subject && draft.subject.replace(/\s/g, '') === '{{defaultSubject}}') draft.subject = null;
    if (draft.bodyHtml && draft.bodyHtml.replace(/\s/g, '') === '{{content}}') draft.bodyHtml = null;

    if (body.recipients && typeof body.recipients === 'object') {
      if ('includeCompanyCc' in body.recipients) {
        if (typeof body.recipients.includeCompanyCc !== 'boolean') errors.push('includeCompanyCc must be true or false.');
        else draft.recipients.includeCompanyCc = body.recipients.includeCompanyCc;
      }
      if ('extraCc' in body.recipients) {
        draft.recipients.extraCc = parseEmails(body.recipients.extraCc ?? [], 'Extra Cc', errors) || [];
        if (draft.recipients.extraCc.length > 20) errors.push('Extra Cc can hold at most 20 addresses.');
      }
    }

    if (errors.length) return bad(res, errors.join(' '), { errors });

    const before = {
      enabled: current?.enabled !== false,
      subject: current?.subject ?? null,
      bodyText: current?.bodyText ?? null,
      bodyHtml: current?.bodyHtml ?? null,
      recipients: {
        includeCompanyCc: current?.recipients?.includeCompanyCc !== false,
        extraCc: current?.recipients?.extraCc || [],
      },
    };
    if (sameJson(before, draft)) {
      return res.status(200).json({ success: true, data: templateDetail(entry, current), unchanged: true });
    }

    const saved = await EmailTemplate.findOneAndUpdate(
      { portal: portal(), key: entry.key },
      {
        $set: { ...draft, updatedBy: req.user?._id || null },
        $inc: { version: 1 },
        $setOnInsert: { portal: portal(), key: entry.key },
      },
      { new: true, upsert: true, lean: true },
    );
    await refreshEmailConfig();

    const changed = Object.keys(draft).filter((k) => !sameJson(before[k], draft[k]));
    const onlyToggle = changed.length === 1 && changed[0] === 'enabled';
    await logChange(req, {
      target: 'template',
      key: entry.key,
      action: onlyToggle ? (draft.enabled ? 'enable' : 'disable') : 'update',
      summary: onlyToggle
        ? `"${entry.label}" email switched ${draft.enabled ? 'on' : 'off'}.`
        : `"${entry.label}" email updated: ${changed.map((k) => FIELD_NAMES[k] || k).join(', ')}.`,
      before: Object.fromEntries(changed.map((k) => [k, before[k]])),
      after: Object.fromEntries(changed.map((k) => [k, draft[k]])),
    });

    return res.status(200).json({ success: true, data: templateDetail(entry, saved) });
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /templates/:key/reset — back to the system's own subject, body and
 * recipients. The on/off switch is left as it is: resetting the wording is not
 * a decision to start (or stop) sending.
 */
export const resetTemplate = async (req, res, next) => {
  try {
    const entry = findEntry(req, res);
    if (!entry) return undefined;
    const current = await EmailTemplate.findOne({ portal: portal(), key: entry.key }).lean();
    const customised = current && (current.subject || current.bodyText || current.bodyHtml
      || current.recipients?.includeCompanyCc === false || current.recipients?.extraCc?.length);
    if (!customised) {
      return res.status(200).json({ success: true, data: templateDetail(entry, current), unchanged: true });
    }

    const saved = await EmailTemplate.findOneAndUpdate(
      { portal: portal(), key: entry.key },
      {
        $set: {
          subject: null,
          bodyText: null,
          bodyHtml: null,
          recipients: { includeCompanyCc: true, extraCc: [] },
          updatedBy: req.user?._id || null,
        },
        $inc: { version: 1 },
      },
      { new: true, lean: true },
    );
    await refreshEmailConfig();

    await logChange(req, {
      target: 'template',
      key: entry.key,
      action: 'reset',
      summary: `"${entry.label}" email reset to the default wording and recipients.`,
      before: {
        subject: current.subject, bodyText: current.bodyText ?? null, bodyHtml: current.bodyHtml, recipients: current.recipients,
      },
      after: { subject: null, bodyText: null, bodyHtml: null, recipients: { includeCompanyCc: true, extraCc: [] } },
    });

    return res.status(200).json({ success: true, data: templateDetail(entry, saved) });
  } catch (error) {
    return next(error);
  }
};

/**
 * Render a draft (or the stored template, or the default) with the email's
 * sample data. Shared by Preview and Send test, so the test email is exactly
 * what the preview showed.
 */
const renderDraft = async (entry, body = {}) => {
  const errors = [];
  const tpl = await EmailTemplate.findOne({ portal: portal(), key: entry.key }).lean();
  // A draft from the simple editor replaces the stored message and any older
  // HTML body, exactly as saving it would.
  const textGiven = body.bodyText !== undefined;
  const draft = validateDraft(entry, {
    subject: body.subject !== undefined ? body.subject : (tpl?.subject ?? null),
    bodyText: textGiven ? body.bodyText : (tpl?.bodyText ?? null),
    bodyHtml: textGiven ? null : body.bodyHtml !== undefined ? body.bodyHtml : (tpl?.bodyHtml ?? null),
  }, errors);
  if (errors.length) return { errors };

  const standard = stripDetailMarkers(entry.sample.body);
  const ctx = {
    ...entry.sample.context,
    defaultSubject: entry.sample.subject,
    content: standard,
    details: extractDetails(entry.sample.body) ?? standard,
  };
  const subject = draft.subject ? renderTemplate(draft.subject, ctx) : entry.sample.subject;
  const inner = draft.bodyText
    ? renderPlainText(draft.bodyText, ctx)
    : draft.bodyHtml ? renderTemplate(draft.bodyHtml, ctx, { html: true }) : standard;
  const settings = await storedSettings();
  return { subject, inner, settings };
};

export const previewTemplate = async (req, res, next) => {
  try {
    const entry = findEntry(req, res);
    if (!entry) return undefined;
    const out = await renderDraft(entry, req.body || {});
    if (out.errors) return bad(res, out.errors.join(' '), { errors: out.errors });
    return res.status(200).json({
      success: true,
      data: {
        subject: out.subject,
        from: fromLine(out.settings?.senderName || null),
        html: wrapInShell(out.inner, shellFor(out.settings)),
      },
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /templates/:key/test — the preview, sent to the signed-in admin's OWN
 * address only (so this cannot be used to mail anybody else). Sent even if the
 * email is switched off; marked [TEST] in the subject.
 */
export const sendTestEmail = async (req, res, next) => {
  try {
    const entry = findEntry(req, res);
    if (!entry) return undefined;
    const to = req.user?.email;
    if (!to) return bad(res, 'Your account has no email address to send the test to.');

    const out = await renderDraft(entry, req.body || {});
    if (out.errors) return bad(res, out.errors.join(' '), { errors: out.errors });

    // No emailKey: the draft is already rendered, and a test must not be
    // stopped by the switch it is being used to check. Shell and sender name
    // from the settings still apply, exactly as on a real send.
    const sent = await sendEmail(to, `[TEST] ${out.subject}`, out.inner, { ignoreDisabled: true });

    await logChange(req, {
      target: 'template',
      key: entry.key,
      action: 'test',
      summary: `Test of "${entry.label}" email ${sent ? 'sent' : 'FAILED'} to ${to}.`,
      before: null,
      after: { to, sent },
    });

    if (!sent) {
      return res.status(502).json({
        success: false,
        message: 'The test email could not be sent. Check the SMTP settings in the server .env file.',
      });
    }
    return res.status(200).json({ success: true, data: { to, subject: `[TEST] ${out.subject}` } });
  } catch (error) {
    return next(error);
  }
};

// ── GET /history ─────────────────────────────────────────────────────────

export const getHistory = async (req, res, next) => {
  try {
    const filter = { portal: portal() };
    const key = typeof req.query.key === 'string' ? req.query.key.trim() : '';
    if (key) {
      if (!getCatalogEntry(key)) return bad(res, 'Unknown email.');
      filter.key = key;
    }
    const target = typeof req.query.target === 'string' ? req.query.target.trim() : '';
    if (target) {
      if (!['settings', 'reports', 'template'].includes(target)) return bad(res, 'Unknown history target.');
      filter.target = target;
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const rows = await EmailConfigChange.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
    return res.status(200).json({
      success: true,
      data: rows.map((r) => ({
        id: String(r._id),
        target: r.target,
        key: r.key,
        label: r.key ? getCatalogEntry(r.key)?.label || r.key : null,
        action: r.action,
        summary: r.summary,
        before: r.before,
        after: r.after,
        actorName: r.actorName,
        at: r.createdAt,
      })),
    });
  } catch (error) {
    return next(error);
  }
};

export default {
  getOverview, updateSettings, updateReports, getTemplate, updateTemplate, resetTemplate,
  previewTemplate, sendTestEmail, getHistory,
};
