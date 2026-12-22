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
