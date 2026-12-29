import mongoose from 'mongoose';

import EmailSetting from '../models/EmailSetting.js';
import EmailTemplate from '../models/EmailTemplate.js';
import { currentPortal } from '../config/portal.js';
import { getCatalogEntry } from './emailCatalog.js';
import { applyRecipientOverrides } from './mailRecipients.js';
import { extractDetails, renderPlainText, stripDetailMarkers } from './emailDetails.js';

/**
 * Admin → Email Settings at send time.
 *
 * The rule that keeps today's behaviour intact: NOTHING STORED = NOTHING
 * CHANGES. Every lookup here falls back to what .env and the code already say,
 * and any failure to read the settings (database down, a script run without a
 * connection) falls back the same way — an email is never lost because its
 * settings could not be read, and never held up waiting for them.
 *
 * Kept OUT of utils/mailer.js on purpose: many tests replace mailer.js with a
 * one-function mock, and call sites that need `isEmailEnabled` must not break
 * when they do.
 */

const CACHE_MS = 30 * 1000;

export { renderPlainText, stripDetailMarkers, extractDetails };

export const DEFAULT_SHELL = Object.freeze({
  headerTitle: 'Shraddha Impex Portal Notification',
  footerText: 'This is an automated email from the Shraddha Impex Portal. Please do not reply directly to this message.',
  brandColor: '#1a5b9e',
});

const EMPTY = Object.freeze({ settings: null, templates: new Map() });

let cache = null;
let cacheAt = 0;
let inflight = null;

const portal = () => currentPortal();

const connected = () => mongoose.connection?.readyState === 1;

/**
 * The stored settings and templates, cached briefly. Returns the EMPTY config
 * (= pure defaults) when there is no database connection — a query against a
 * disconnected Mongoose would buffer for ten seconds instead of failing.
 */
export const loadEmailConfig = async ({ force = false } = {}) => {
  if (!connected()) return EMPTY;
  if (!force && cache && Date.now() - cacheAt < CACHE_MS) return cache;
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      const [settings, rows] = await Promise.all([
        EmailSetting.findOne({ portal: portal() }).lean(),
        EmailTemplate.find({ portal: portal() }).lean(),
      ]);
      cache = { settings: settings || null, templates: new Map(rows.map((r) => [r.key, r])) };
      cacheAt = Date.now();
      applyRecipientOverrides({
        companyCc: settings?.companyCc ?? null,
        alwaysCc: settings?.alwaysCc ?? null,
        supportTeam: settings?.supportTeam ?? null,
        blocked: settings?.blocked ?? [],
      });
      return cache;
    } catch (err) {
      console.error('[EmailConfig] Could not read email settings — using defaults:', err.message);
      return cache || EMPTY;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
};

/** Drop the cache and re-read now, so a save takes effect on the next email. */
export const refreshEmailConfig = async () => {
  cache = null;
  cacheAt = 0;
  return loadEmailConfig({ force: true });
};

/**
 * Is this email switched on? Locked emails (the sign-in code) always are.
 * Call sites that record whether an email was sent ask this first, so a
 * switched-off email is logged as "skipped", not as a failed send.
 */
/**
 * Emails that no on/off switch in the Notifications list can stop: the locked
 * sign-in code, and the scheduled reports, which are switched on and off (and
 * scheduled) in the Reports tab so a run is never recorded as sent when it
 * was not.
 */
export const isAlwaysOn = (key) => {
  const entry = getCatalogEntry(key);
  return Boolean(entry?.locked || entry?.controlledBy === 'reports');
};

export const isEmailEnabled = async (key) => {
  if (!key) return true;
  if (isAlwaysOn(key)) return true;
  const { settings, templates } = await loadEmailConfig();
  if (settings && settings.masterEnabled === false) return false;
  return templates.get(key)?.enabled !== false;
};

// ── Rendering ────────────────────────────────────────────────────────────

const escapeHtml = (v) => String(v ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const PLACEHOLDER = /\{\{\s*([a-zA-Z][\w]*)\s*\}\}/g;

/**
 * Fill `{{name}}` placeholders. In an HTML body every value is escaped except
 * `content`, which is the system-built body and already HTML. In a subject
 * nothing is HTML, and line breaks are flattened. Unknown names become empty.
 */
export const renderTemplate = (text, context = {}, { html = false } = {}) =>
  String(text ?? '').replace(PLACEHOLDER, (_, name) => {
    const value = context[name];
    if (value === undefined || value === null) return '';
    if (!html) return String(value).replace(/[\r\n]+/g, ' ');
    if (name === 'content' || name === 'details') return String(value);
    return escapeHtml(value);
  });

/** Placeholder names a template uses, in order of first use. */
export const placeholdersIn = (text) => [...new Set(
  [...String(text ?? '').matchAll(PLACEHOLDER)].map((m) => m[1]),
)];

/**
 * Strip what has no business in an email an administrator typed: scripts,
 * embedded documents, forms, event handlers and javascript: URLs. Deliberately
 * conservative — formatting, tables, links and inline styles are kept.
 */
export const sanitizeEmailHtml = (input) => {
  let html = String(input ?? '');
  html = html.replace(/<!--[\s\S]*?-->/g, '');
  html = html.replace(/<(script|style|iframe|object|embed|form|textarea|select|button|link|meta|base|svg|math)\b[\s\S]*?<\/\1\s*>/gi, '');
  html = html.replace(/<\/?(script|style|iframe|object|embed|form|input|textarea|select|button|link|meta|base|svg|math)\b[^>]*>/gi, '');
  html = html.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  html = html.replace(/\s(href|src|action|formaction|background)\s*=\s*("|')\s*(javascript|vbscript|data):[^"']*\2/gi, ' $1="#"');
  html = html.replace(/\s(href|src|action|formaction|background)\s*=\s*(javascript|vbscript|data):[^\s>]*/gi, ' $1="#"');
  html = html.replace(/expression\s*\(/gi, '');
  return html;
};

/**
 * Everything the mailer needs to send ONE email under the admin's settings.
 * `subject` and `html` are what the calling module built — the default.
 */
export const resolveEmail = async ({ key, subject, html, context = {} }) => {
  const config = await loadEmailConfig();
  const { settings, templates } = config;
  const template = key ? templates.get(key) : null;

  let skip = null;
  if (key && !isAlwaysOn(key)) {
    if (settings && settings.masterEnabled === false) skip = 'all emails are switched off in Email Settings';
    else if (template?.enabled === false) skip = 'this email is switched off in Email Settings';
  }

  // The built body without its details markers is exactly what was always
  // sent. `details` is the marked part alone (the tables); a body with no
  // markers offers the whole thing.
  const standard = stripDetailMarkers(html);
  const details = extractDetails(html) ?? standard;
  const ctx = { ...context, defaultSubject: subject, content: standard, details };
  let body = standard;
  if (template?.bodyText) body = renderPlainText(template.bodyText, ctx);
  else if (template?.bodyHtml) body = renderTemplate(template.bodyHtml, ctx, { html: true });
  return {
    skip,
    subject: template?.subject ? renderTemplate(template.subject, ctx) : subject,
    html: body,
    includeCompanyCc: template?.recipients?.includeCompanyCc !== false,
    extraCc: template?.recipients?.extraCc || [],
    shell: shellFor(settings),
    senderName: settings?.senderName || null,
  };
};

export const shellFor = (settings) => ({
  headerTitle: settings?.shell?.headerTitle || DEFAULT_SHELL.headerTitle,
  footerText: settings?.shell?.footerText || DEFAULT_SHELL.footerText,
  brandColor: /^#[0-9a-fA-F]{3,8}$/.test(settings?.shell?.brandColor || '')
    ? settings.shell.brandColor
    : DEFAULT_SHELL.brandColor,
});

/**
 * The shell every email is wrapped in. With no override this produces exactly
 * the markup the mailer always produced.
 */
export const wrapInShell = (htmlBody, shell = DEFAULT_SHELL) => `
        <div style="font-family: Arial, sans-serif; padding: 20px; color: #333;">
          <h2 style="color: ${shell.brandColor};">${escapeHtml(shell.headerTitle)}</h2>
          <div style="border-top: 2px solid #eee; padding-top: 15px; font-size: 14px; line-height: 1.6;">
            ${htmlBody}
          </div>
          <p style="margin-top: 30px; font-size: 12px; color: #777;">
            ${escapeHtml(shell.footerText)}
          </p>
        </div>
      `;

/**
 * The From line. The ADDRESS always comes from EMAIL_FROM (the SMTP account may
 * only send as itself); an admin can change only the display name.
 */
export const fromLine = (senderName, envFrom = process.env.EMAIL_FROM) => {
  const fallback = '"Shraddha Impex Portal" <no-reply@example.com>';
  const base = envFrom || fallback;
  if (!senderName) return base;
  const address = (base.match(/<([^>]+)>/) || [null, base.trim()])[1];
  return `"${String(senderName).replace(/["\r\n<>]/g, '').trim()}" <${address}>`;
};

// ── Reports ──────────────────────────────────────────────────────────────

/**
 * The report settings as the .env variables the report config readers already
 * understand, so the admin's values go through exactly the same validation.
 * Only fields the admin set are present; everything else stays .env.
 */
export const reportEnvOverrides = (settings) => {
  const out = {};
  const put = (prefix, r) => {
    if (!r) return;
    if (r.enabled !== null && r.enabled !== undefined) out[`${prefix}_ENABLED`] = r.enabled ? 'true' : 'false';
    if (r.cron) out[`${prefix}_CRON`] = r.cron;
    if (r.timezone) out[`${prefix}_TIMEZONE`] = r.timezone;
    if (r.to) out[`${prefix}_TO`] = r.to;
    if (Array.isArray(r.cc)) out[`${prefix}_CC`] = r.cc.join(',');
    if (r.alertTo) out[`${prefix}_ALERT_TO`] = r.alertTo;
    if (r.format) out[`${prefix}_FORMAT`] = r.format;
  };
  put('INVENTORY_REPORT', settings?.reports?.inventory);
  put('HISTORY_REPORT', settings?.reports?.history);
  return out;
};

/** process.env with the admin's report settings laid over it. */
export const reportEnv = async () => {
  const { settings } = await loadEmailConfig();
  return { ...process.env, ...reportEnvOverrides(settings) };
};

export default {
  loadEmailConfig,
  refreshEmailConfig,
  isEmailEnabled,
  isAlwaysOn,
  renderTemplate,
  renderPlainText,
  placeholdersIn,
  sanitizeEmailHtml,
  resolveEmail,
  wrapInShell,
  fromLine,
  shellFor,
  reportEnvOverrides,
  reportEnv,
  DEFAULT_SHELL,
};
