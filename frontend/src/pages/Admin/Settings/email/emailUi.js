/** Small helpers shared by the Email Settings screens. */

/** "a@x.com, b@y.com" (or new lines / semicolons) → ["a@x.com", "b@y.com"]. */
export const parseList = (text) => [
  ...new Set(String(text ?? "").split(/[,;\n]/).map((s) => s.trim()).filter(Boolean)),
];

/** ["a", "b"] → "a, b"; null / [] → "". */
export const joinList = (list) => (Array.isArray(list) ? list.join(", ") : "");

/** A timestamp as "22 Dec 2026, 10:41". */
export const formatWhen = (value) => {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-IN", {
    day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
  });
};

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Stored text → what the editor shows: "{{customerName}}" → "[Customer name]".
 * `labels` maps field names to their friendly names (from the server).
 */
export const toFriendly = (text, labels = {}) =>
  String(text ?? "").replace(/\{\{\s*([a-zA-Z]\w*)\s*\}\}/g, (whole, name) =>
    (labels[name] ? `[${labels[name]}]` : whole));

/**
 * What the editor shows → stored text: "[Customer name]" → "{{customerName}}".
 * Case and spacing inside the brackets do not matter; a bracket that is not a
 * field name is left as ordinary text.
 */
export const fromFriendly = (text, labels = {}) => {
  const byLabel = new Map(
    Object.entries(labels).map(([name, label]) => [String(label).trim().toLowerCase().replace(/\s+/g, " "), name]),
  );
  if (!byLabel.size) return String(text ?? "");
  const pattern = new RegExp(
    `\\[\\s*(${[...byLabel.keys()].map((l) => escapeRegExp(l).replace(/ /g, "\\s+")).join("|")})\\s*\\]`,
    "gi",
  );
  return String(text ?? "").replace(pattern, (_, label) =>
    `{{${byLabel.get(label.trim().toLowerCase().replace(/\s+/g, " "))}}}`);
};
