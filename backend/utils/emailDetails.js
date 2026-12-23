/**
 * The "details" block of an email, and the plain-text messages admins write
 * around it in Admin → Email Settings.
 *
 * Every email the portal builds has two parts:
 *
 *   - its WORDING: the greeting, the opening line, the closing line; and
 *   - its DETAILS: the reference box, customer block and tables, built from
 *     the booking/indent itself.
 *
 * Each builder wraps its details in the two HTML comments below. An email
 * nobody edited has the markers removed and goes out byte-for-byte as before.
 * An edited email is the admin's plain-text message, with `{{details}}`
 * standing for everything between the markers.
 *
 * Dependency-free on purpose: the builders that import nothing else can use it.
 */

export const DETAILS_START = '<!--email-details-->';
export const DETAILS_END = '<!--/email-details-->';

/** The built HTML with the markers taken out: exactly what was sent before. */
export const stripDetailMarkers = (html) => String(html ?? '')
  .split(DETAILS_START).join('')
  .split(DETAILS_END).join('');

/**
 * Everything between the markers, in order (an email may mark more than one
 * section). `null` when the body has no markers, so the caller can fall back.
 */
export const extractDetails = (html) => {
  const text = String(html ?? '');
  const parts = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf(DETAILS_START, from);
    if (start === -1) break;
    const end = text.indexOf(DETAILS_END, start + DETAILS_START.length);
    if (end === -1) break;
    parts.push(text.slice(start + DETAILS_START.length, end));
    from = end + DETAILS_END.length;
  }
  return parts.length ? parts.join('\n') : null;
};

const escapeHtml = (v) => String(v ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const PLACEHOLDER = /\{\{\s*([a-zA-Z][\w]*)\s*\}\}/g;

/** Placeholders whose value is HTML the system built, inserted as-is. */
const RAW = new Set(['details', 'content']);

/**
 * Turn an admin's plain-text message into email HTML.
 *
 *   - A blank line starts a new paragraph; a single line break is kept.
 *   - `**words**` is bold.
 *   - `{{name}}` is filled from `context` and escaped. `{{details}}` (and the
 *     older `{{content}}`) is the system-built HTML and is inserted as-is, as
 *     its own block, never inside a <p>.
 *   - Everything the admin typed is escaped, so no HTML can be injected.
 */
export const renderPlainText = (text, context = {}) => {
  const source = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!source) return '';

  const inline = (s) => {
    // Escape the typed text first, then fill placeholders, then bold.
    let out = '';
    let last = 0;
    for (const m of s.matchAll(PLACEHOLDER)) {
      out += escapeHtml(s.slice(last, m.index));
      const value = context[m[1]];
      out += value === undefined || value === null ? '' : escapeHtml(String(value));
      last = m.index + m[0].length;
    }
    out += escapeHtml(s.slice(last));
    return out
      .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\n/g, '<br>');
  };

  const blocks = [];
  for (const para of source.split(/\n\s*\n/)) {
    // Split around raw placeholders so the system HTML stands on its own.
    const pieces = para.split(/(\{\{\s*(?:details|content)\s*\}\})/);
    for (const piece of pieces) {
      const raw = piece.match(/^\{\{\s*(details|content)\s*\}\}$/);
      if (raw) {
        if (RAW.has(raw[1]) && context[raw[1]]) blocks.push(String(context[raw[1]]));
        continue;
      }
      const trimmed = piece.trim();
      if (trimmed) blocks.push(`<p>${inline(trimmed)}</p>`);
    }
  }
  return `\n    ${blocks.join('\n    ')}\n  `;
};

export default { DETAILS_START, DETAILS_END, stripDetailMarkers, extractDetails, renderPlainText };
