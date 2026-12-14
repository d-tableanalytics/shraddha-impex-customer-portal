/**
 * THE INVARIANT THE OTHER INVARIANT CANNOT SEE.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY
 * ─────────────────────────────────────────────────────────────────────────
 *
 * The database validator (scripts/lib/stockValidator.js) enforces
 *
 *     availableForSale + bookedQuantity === totalAvailableQuantity
 *
 * and nothing else. That is a statement about three numbers on ONE document,
 * and it is true of every inconsistency D8 produced: a legacy booking wrote
 * `confirmedQty: 0` while moving twelve real units into `bookedQuantity`, and
 * the identity above went on holding perfectly while twelve units became
 * unsellable for ever.
 *
 * The missing relationship is BETWEEN collections:
 *
 *     bookedQuantity  ===  Σ confirmedQty of every live reserved booking line
 *
 * Everything else follows from it. A line's units are either reserved (held,
 * counted in `bookedQuantity`), consumed (gone, counted in neither), released
 * (returned), or cancelled (never counted). Dispatched and delivered lines are
 * consumed, so they drop out of the sum — which is why a shipped line cannot
 * be reduced (see utils/shippedQuantity.js) and also why it does not appear
 * here.
 *
 * `scripts/lib/reconcileCore.js` already models this as the "commitment
 * register" and classifies a mismatch as BOOKED_CORRUPTED. It is a script
 * somebody has to remember to run. This file is the same question asked as a
 * pure function, so it can be asserted in the test suite after every
 * lifecycle scenario rather than discovered months later.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT THIS IS NOT
 * ─────────────────────────────────────────────────────────────────────────
 *
 * It REPORTS. It never writes, never corrects, never schedules anything and is
 * not wired into startup or any job. A number being wrong is a question for a
 * person: silently overwriting a stock figure to make an assertion pass is how
 * the discrepancies this is meant to surface get buried.
 */

/** A line still holding stock: reserved, and not cancelled. */
export const isLiveReservation = (row) => {
  if (!row) return false;
  if (row.status === 'Cancelled') return false;
  const state = row.stockState ?? 'reserved';
  return state === 'reserved';
};

const whole = (n) => {
  const v = Math.trunc(Number(n));
  return Number.isFinite(v) ? v : 0;
};

const keyOf = (brand, skuCode) => `${brand ?? ''}::${skuCode ?? ''}`;

/**
 * What every live booking line says is reserved, per brand and SKU.
 *
 * @param {Array} orders plain Order rows
 * @returns {Map<string, {brand, skuCode, committed, lines}>}
 */
export const commitmentRegister = (orders = []) => {
  const register = new Map();
  for (const row of orders) {
    if (!isLiveReservation(row)) continue;
    const key = keyOf(row.brand, row.skuCode);
    const entry = register.get(key)
      || { brand: row.brand ?? null, skuCode: row.skuCode ?? null, committed: 0, lines: [] };
    entry.committed += Math.max(0, whole(row.confirmedQty));
    entry.lines.push({ orderId: row.orderId, qty: Math.max(0, whole(row.confirmedQty)) });
    register.set(key, entry);
  }
  return register;
};

/**
 * Every way a SKU's stock figures can be wrong, including the ways the
 * database validator cannot express.
 *
 * Pure. Give it plain product documents and plain Order rows; it returns a
 * list of findings and decides nothing.
 *
 * @returns {Array<{brand, skuCode, kind, message, …}>} empty when all is well
 */
export const auditStockIntegrity = ({ products = [], orders = [] } = {}) => {
  const register = commitmentRegister(orders);
  const findings = [];
  const seen = new Set();

  for (const p of products) {
    const key = keyOf(p.brand, p.skuCode);
    seen.add(key);
    const total = whole(p.totalAvailableQuantity);
    const booked = whole(p.bookedQuantity);
    const available = whole(p.availableForSale);
    const entry = register.get(key);
    const committed = entry ? entry.committed : 0;

    if (available < 0 || booked < 0 || total < 0) {
      findings.push({
        brand: p.brand, skuCode: p.skuCode, kind: 'NEGATIVE_COUNTER',
        message: `A stock counter is negative (total ${total}, booked ${booked}, available ${available}).`,
        total, booked, available,
      });
    }

    if (available + booked !== total) {
      findings.push({
        brand: p.brand, skuCode: p.skuCode, kind: 'IDENTITY_BROKEN',
        message: `available + booked !== total (${available} + ${booked} !== ${total}).`,
        total, booked, available,
      });
    }

    /**
     * THE D8 CHECK. Stock is held that no live booking line claims — or a
     * booking claims stock the product does not show as held. Either way a
     * number is lying, and the identity above cannot tell.
     */
    if (booked !== committed) {
      findings.push({
        brand: p.brand, skuCode: p.skuCode, kind: 'COMMITMENT_MISMATCH',
        message: booked > committed
          ? `${booked - committed} unit(s) are booked that no live booking line claims. `
            + 'Stock is held against nothing and cannot be released by any settlement path.'
          : `Live booking lines claim ${committed - booked} unit(s) more than the product shows as booked.`,
        booked,
        committed,
        lines: entry ? entry.lines : [],
      });
    }
  }

  // A booking claiming a SKU that has no product row at all.
  for (const [key, entry] of register) {
    if (seen.has(key) || entry.committed === 0) continue;
    findings.push({
      brand: entry.brand, skuCode: entry.skuCode, kind: 'ORPHANED_COMMITMENT',
      message: `Booking lines claim ${entry.committed} unit(s) of a SKU with no product record.`,
      booked: 0, committed: entry.committed, lines: entry.lines,
    });
  }

  return findings;
};

/** A one-line summary for a test failure message or a report. */
export const describeFindings = (findings = []) => (
  findings.length === 0
    ? 'stock integrity: no findings'
    : findings.map((f) => `[${f.kind}] ${f.brand}/${f.skuCode}: ${f.message}`).join('\n')
);

export default {
  isLiveReservation, commitmentRegister, auditStockIntegrity, describeFindings,
};
