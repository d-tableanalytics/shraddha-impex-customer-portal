/**
 * HOW A LINE'S QUANTITY IS SPLIT BETWEEN STOCK AND AN INDENT — once, for every
 * path that changes one.
 *
 * ===========================================================================
 * THE RULE
 * ===========================================================================
 *
 * A booking line is two numbers that must always add up to what the customer
 * asked for:
 *
 *     total = confirmed (held from stock) + indent (nobody has stock for it)
 *
 * and the ONLY thing that decides how a CHANGE to `total` is absorbed is the
 * direction of the change:
 *
 *   going UP     take what free stock allows, against the INCREASE only;
 *                whatever the shelf cannot cover joins the indent.
 *
 *   going DOWN   cancel INDENT FIRST, because an indent holds nothing; only
 *                once it is empty does the reduction release reserved units.
 *
 * ===========================================================================
 * WHY THE DIRECTION IS THE WHOLE RULE
 * ===========================================================================
 *
 * The desk's number is the line's TOTAL, and the previous implementation
 * re-derived the split from scratch on every save:
 *
 *     confirmed = min(newTotal, previousConfirmed + available)
 *
 * which is correct for a fresh booking and wrong for an amendment, in both
 * directions:
 *
 *   • REDUCING a line could RESERVE MORE STOCK. A line of 3 booked + 2 on
 *     indent, reduced to 4 while 10 units happened to be free, came back as 4
 *     booked + 0 indent: the desk took a unit off the order and the system
 *     answered by taking a unit off the shelf. Nobody asked for that, it moves
 *     stock on a request that was supposed to release some, and it silently
 *     takes a unit another customer could have had.
 *
 *   • INCREASING a line quietly filled an OLD indent from new stock. +3 units
 *     against 4 free gave 4 newly reserved, not 3 — the fourth went to a
 *     shortfall raised days earlier. Filling an indent from arriving stock is
 *     a real job, and it has an owner: the allocation service, which decides
 *     it against every waiting booking by date. Doing it as a side effect of
 *     an unrelated edit jumps that queue, in favour of whoever was edited last.
 *
 * Deciding on the DELTA keeps an amendment to what was actually amended. The
 * two orderings are not interchangeable and the difference is money: a release
 * that should not have happened is stock sold twice, and an indent cancelled
 * when units were free is a customer told to wait for goods that were there.
 *
 * ===========================================================================
 * THIS MODULE IS PURE ARITHMETIC
 * ===========================================================================
 *
 * No queries, no writes, no clamping against a stale figure it did not read.
 * `available` is passed in by the caller, which is the only party that can
 * read it inside the caller's own transaction — and the caller still applies
 * the move through utils/stockLedger.js, whose guarded `$inc` is what actually
 * prevents an oversell. This decides the INTENT; the ledger enforces it.
 *
 * A fresh confirmation is the same rule with nothing held yet
 * (`previousConfirmed` and `previousIndent` both 0), which reproduces
 * `confirmed = min(requested, available)` exactly — the arithmetic the
 * confirmation path already performs atomically. That equivalence is pinned in
 * tests/booking-allocation.test.js so the two can never drift.
 */

const whole = (n) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.trunc(v) : 0;
};

/**
 * Work out what a line should hold after a quantity change.
 *
 * @param {object} args
 * @param {number} args.previousConfirmed  units currently held from stock
 * @param {number} args.previousIndent     units currently on the open indent
 * @param {number} args.newTotal           the quantity the line must now carry
 * @param {number} args.available          free stock for this SKU, read live
 * @returns {{
 *   confirmed: number,       // what the line should hold from stock
 *   indent: number,          // what should sit on the indent
 *   reserved: number,        // units to take from the shelf (>= 0)
 *   released: number,        // units to give back to the shelf (>= 0)
 *   indentCancelled: number, // indent units withdrawn (>= 0)
 *   indentRaised: number,    // indent units added (>= 0)
 *   short: number,           // of an increase, what stock could not cover
 * }}
 */
export const allocateLineChange = ({
  previousConfirmed = 0,
  previousIndent = 0,
  newTotal = 0,
  available = 0,
} = {}) => {
  const heldNow = Math.max(0, whole(previousConfirmed));
  const indentNow = Math.max(0, whole(previousIndent));
  const target = Math.max(0, whole(newTotal));
  const free = Math.max(0, whole(available));

  const previousTotal = heldNow + indentNow;
  const delta = target - previousTotal;

  let confirmed;
  if (delta >= 0) {
    // Only the INCREASE is offered to the shelf. The existing indent is left
    // exactly as it is — see the note above on jumping the allocation queue.
    confirmed = heldNow + Math.min(delta, free);
  } else {
    // The indent absorbs as much of the reduction as it can, because it is
    // holding nothing: cancelling it costs no stock movement at all.
    const fromIndent = Math.min(-delta, indentNow);
    confirmed = heldNow - (-delta - fromIndent);
  }

  const indent = Math.max(0, target - confirmed);

  return {
    confirmed,
    indent,
    reserved: Math.max(0, confirmed - heldNow),
    released: Math.max(0, heldNow - confirmed),
    indentCancelled: Math.max(0, indentNow - indent),
    indentRaised: Math.max(0, indent - indentNow),
    short: delta > 0 ? Math.max(0, delta - Math.min(delta, free)) : 0,
  };
};

export default { allocateLineChange };
