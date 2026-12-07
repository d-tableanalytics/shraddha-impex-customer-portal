/**
 * ONE definition of the stock figures every screen displays.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * The same quantity was being answered from two stores, and the two disagreed
 * in front of the user:
 *
 *   Inventory Master  (/api/v1/inventory/items)  read `stockbalances`, the M3
 *                     projection folded from the movement ledger.
 *   Product Catalogue (/api/v1/products)         read the product document's
 *                     `availableForSale` / `totalAvailableQuantity`.
 *
 * A 4 Dec 2026 comparison across 8,577 live SKUs found 122 displaying different
 * availability on the two screens — 93 where the catalogue read LOW (1,693
 * units invisible to customers) and 29 where it read HIGH (2,942 units).
 *
 * WHY THE PRODUCT DOCUMENT WINS
 * -----------------------------
 * Not because it is tidier. Because of what the two numbers MEAN:
 *
 *   1. `availableForSale` is what the booking engine enforces. utils/
 *      stockLedger.js decrements this exact field, atomically and under a
 *      `$gte` guard, to grant a booking. A figure sourced from anywhere else
 *      can be refused at checkout; this one cannot. "Available" means
 *      BOOKABLE, which is the only promise a stock figure on a storefront is
 *      actually making.
 *
 *   2. It is the correct side where correctness is provable. Of the 122
 *      drifted SKUs, 48 are classified `ledger-incomplete` by
 *      scripts/reconcile-stock.js — the ledger is missing movements and the
 *      product document is right. On some of those the ledger computes to a
 *      NEGATIVE position (113.100-8TC: -358), which is not a stock level, it
 *      is a hole in the movement history. There is no SKU where the reverse is
 *      provable: the remaining 67 are `physical-ambiguous`, which means unknown
 *      until somebody counts the shelf, not "the ledger is right".
 *
 *   3. Reading it costs nothing and risks nothing. The figures are already on
 *      the document every caller has in hand, so there is no join, no second
 *      round trip, and — crucially — no write. The two previous attempts to
 *      reconcile these stores both wrote, and both caused incidents: see
 *      "minted stock out of nothing" (utils/stockLedger.js) and the seven
 *      units of a live booking voided on 21 Nov 2026 (balance.service.js).
 *
 * PARITY IS STRUCTURAL, NOT SYNCHRONISED. Both screens call this function, so
 * there is no longer a second number that COULD disagree. That is a stronger
 * guarantee than the two stores happening to match, which is all that held on
 * the 8,455 SKUs that did not drift.
 *
 * WHAT THIS DOES NOT DO. It makes the screens agree; it does not make the data
 * correct. 11 SKUs still violate the stock invariant outright (6 corrupted
 * booked counts, 3 negative fields, 2 phantom stock) and 67 still need a
 * physical count — see reports/stock-visibility-report-2026-12-04.md. The
 * ledger remains the source for the screens that are ABOUT the ledger: Stock
 * Ledger, Health, Adjustments, Counts and Reconciliation, which is where a
 * discrepancy is meant to be found and resolved.
 */

/**
 * The displayed stock position of one product.
 *
 * `available` is READ, not recomputed as `onHand - reserved`. On the 11 rows
 * where the stored invariant (`available + reserved === onHand`) is broken,
 * recomputing would produce a third number that disagrees with what a booking
 * will actually grant — which is the exact failure mode this file exists to
 * end. The stored field is what the booking guard tests, so the stored field is
 * what the screen shows.
 *
 * Accepts a lean document, a hydrated Mongoose document or an aggregation row;
 * a missing product reads as zero rather than throwing, because a caller
 * joining a code that no longer exists wants "none", not a 500.
 */
export const readStock = (product) => ({
  onHand: product?.totalAvailableQuantity ?? 0,
  reserved: product?.bookedQuantity ?? 0,
  available: product?.availableForSale ?? 0,
  inTransit: product?.inTransitQty ?? 0,
});

/**
 * The same figures under the field names the CATALOGUE's client already reads
 * (frontend/src/services/products.js mapProduct).
 *
 * The catalogue returns product rows whole, so these names are already present
 * and already correct. Routing them through here anyway is deliberate: it means
 * the catalogue and the Inventory master are provably reading one function, so
 * a future change to the definition cannot reach one screen and miss the other.
 *
 * Returns a copy. Nothing is persisted.
 */
export const withCatalogueStock = (row) => {
  if (!row || typeof row !== 'object') return row;
  const source = typeof row.toObject === 'function' ? row.toObject() : row;
  const { onHand, reserved, available, inTransit } = readStock(source);
  return {
    ...source,
    totalAvailableQuantity: onHand,
    bookedQuantity: reserved,
    availableForSale: available,
    inTransitQty: inTransit,
  };
};

/** The catalogue overlay, for a page of rows. */
export const withCatalogueStockAll = (rows) => (rows || []).map(withCatalogueStock);

export default { readStock, withCatalogueStock, withCatalogueStockAll };
