import mongoose from 'mongoose';
import { Product } from '../models/Product.js';

/**
 * THE CURRENT MSIL CODE, FOR RECORDS THAT CARRY A STALE COPY OF IT.
 *
 * ===========================================================================
 * THE PROBLEM
 * ===========================================================================
 *
 * `Product.msilCode` is the Inventory Master's answer to "what Maruti part
 * number does this SKU answer to", and it is EDITABLE (see
 * inventory.controller.js — the clash check, and registerMsilCode afterwards).
 *
 * Every operational record that mentions an MSIL code holds a COPY, stamped at
 * the moment the record was written:
 *
 *   Order.msilCode        stamped by the confirmation
 *   Reservation.msilCode  stamped by the confirmation
 *
 * So editing a code in the Inventory Master moved the master and left every
 * booking, indent, PO, delivery schedule, report and export quoting the code
 * the SKU answered to on the day it was ordered. The customer's own paperwork
 * then disagrees with ours on the one field they reconcile by.
 *
 * `utils/bookingFields.js` has said for a while what the fix has to be:
 *
 *     msilCode: 'Derived from the product master, not a booking-level fact.'
 *
 * This module is that derivation, done at READ TIME.
 *
 * ===========================================================================
 * WHY READ TIME AND NOT A MIGRATION
 * ===========================================================================
 *
 * A bulk update would have to run again after every subsequent edit, and would
 * rewrite rows an auditor expects to be immutable. Resolving on the way out
 * costs ONE batched query per response and is correct for ever after — the next
 * edit is live the moment it is saved, on old records and new ones alike.
 *
 * NOTHING HERE WRITES. The stored value stays exactly where it is, which is
 * what keeps the historical record and the already-issued document intact.
 *
 * ===========================================================================
 * WHAT IS DELIBERATELY *NOT* RESOLVED
 * ===========================================================================
 *
 *   • the audit trail (AuditLog)      — it records what was said at the time
 *   • the stock ledger (StockMovement) — immutable by definition
 *   • import jobs and their rows       — a record of the sheet as submitted
 *   • documents already sent           — bytes that have left the building
 *
 * Operational views and NEWLY generated documents resolve; history does not.
 *
 * ===========================================================================
 * THE KEY
 * ===========================================================================
 *
 * By `productId` where the record has one (Reservation does) — that is the
 * stable identity, and it survives a SKU being re-coded as well as an MSIL code
 * being changed.
 *
 * By `skuCode::brand` otherwise (Order has no productId). SKU code and brand
 * together are the product's business key — `{ brand: 1, skuCode: 1 }` is the
 * unique index on the collection — and neither of them is what an MSIL edit
 * changes, so the pair is stable across exactly the edit this module is for.
 *
 * ===========================================================================
 * ABSENT KEY vs NULL VALUE
 * ===========================================================================
 *
 * The map holds `null` for a product that EXISTS with no MSIL code — an admin
 * who CLEARED a code — and holds no key at all for a product the lookup could
 * not resolve (deleted, or a legacy row whose SKU no longer exists).
 *
 * The two are different facts and `??` would collapse them: a cleared code
 * would go on showing the stamped value for ever, which is the stale reading
 * this module exists to end. So every reader uses `has()`, exactly as
 * `currentBoxNumbers()` already does for box numbers — absent key means fall
 * back to the stamp, present key means trust the master, null included.
 */

/** The composite key for a record with no product id. */
export const msilKey = (skuCode, brand) => `${skuCode}::${brand}`;

const isObjectId = (v) => mongoose.isValidObjectId(v);

/**
 * Current MSIL codes for a set of records, in ONE query.
 *
 * Accepts anything carrying `skuCode` (+ `brand`) and/or `productId`. Order
 * rows, Reservation documents and the neutral line shapes built from either all
 * work, so a caller never has to normalise before asking.
 *
 * @param {object[]} records
 * @returns {Promise<Map<string, string|null>>} keyed by BOTH `String(productId)`
 *          and `skuCode::brand` for every product found, so either lookup hits.
 */
export const currentMsilCodes = async (records = []) => {
  const map = new Map();
  if (!Array.isArray(records) || records.length === 0) return map;

  const skus = new Set();
  const ids = new Set();
  for (const r of records) {
    if (!r) continue;
    if (r.skuCode) skus.add(r.skuCode);
    const pid = r.productId ?? r.product;
    if (pid && isObjectId(pid)) ids.add(String(pid));
  }
  if (skus.size === 0 && ids.size === 0) return map;

  // One $or rather than two round trips. The sets overlap heavily in practice
  // (a reservation's productId resolves to the same document its skuCode does),
  // and a single query lets the overlap cost nothing.
  const or = [];
  if (skus.size) or.push({ skuCode: { $in: [...skus] } });
  if (ids.size) or.push({ _id: { $in: [...ids] } });

  const products = await Product.find({ $or: or }, 'skuCode brand msilCode').lean();

  /*
   * A BARE `skuCode` KEY TOO — but only when it is unambiguous.
   *
   * Some records have neither a product id nor a brand: a line the desk REMOVED
   * from a booking survives only in the audit trail, which records the code and
   * nothing else. The bare key is the only way to resolve those.
   *
   * The same SKU code can exist under more than one brand, though, and they are
   * different products with different MSIL codes. Answering such a lookup with
   * whichever one the query returned first would put another brand's Maruti
   * number on a customer's document, which is worse than showing the stamp. So
   * a code claimed by two products is REMOVED from the map entirely — an absent
   * key means "could not resolve", and the caller falls back, which is right.
   */
  const bare = new Map();
  for (const p of products) {
    const code = p.msilCode || null;
    map.set(String(p._id), code);
    if (!p.skuCode) continue;
    map.set(msilKey(p.skuCode, p.brand), code);
    bare.set(p.skuCode, bare.has(p.skuCode) ? AMBIGUOUS : code);
  }
  for (const [skuCode, code] of bare) {
    if (code !== AMBIGUOUS) map.set(skuCode, code);
  }
  return map;
};

/** Sentinel for a SKU code two brands both claim. Never stored in the map. */
const AMBIGUOUS = Symbol('ambiguous');

/**
 * This record's MSIL code as the master holds it NOW, or its stamped value when
 * the master cannot answer.
 *
 * @param {Map} map      from currentMsilCodes()
 * @param {object} record  anything with skuCode/brand and/or productId
 * @param {string|null} [stamped]  the stored value; read off the record when
 *        not given, which is what every caller wants.
 */
export const resolveMsil = (map, record, stamped = undefined) => {
  const fallback = stamped === undefined ? (record?.msilCode || null) : (stamped || null);
  if (!map || !record) return fallback;

  const pid = record.productId ?? record.product;
  if (pid && map.has(String(pid))) return map.get(String(pid));

  if (record.skuCode) {
    const key = msilKey(record.skuCode, record.brand);
    if (map.has(key)) return map.get(key);
    // No brand on the record (or a brand the master disagrees with): fall back
    // to the bare SKU key, which is only present when one product claims it.
    if (map.has(record.skuCode)) return map.get(record.skuCode);
  }

  return fallback;
};

/**
 * The one-call form: fetch the map and hand back a resolver bound to it.
 *
 * For the many call sites that resolve one set of rows once. A caller shaping
 * several collections from one page of data should call `currentMsilCodes`
 * itself and share the map, so the page still costs one query.
 *
 * @returns {Promise<(record: object, stamped?: string|null) => string|null>}
 */
export const msilResolverFor = async (records = []) => {
  const map = await currentMsilCodes(records);
  return (record, stamped) => resolveMsil(map, record, stamped);
};

/**
 * Re-stamp a list of records with the master's current MSIL code.
 *
 * For the endpoints that serve ORDER ROWS more or less as they are stored —
 * Booking History on both portals — where there is no shaping function to put
 * the resolution inside.
 *
 * RETURNS PLAIN OBJECTS, always. The input may be hydrated Mongoose documents,
 * and assigning a schema path on one marks it dirty for a save that is never
 * going to come; copying sidesteps that and matches what the redaction helpers
 * in this codebase already do (see utils/boxNoVisibility.js).
 *
 * One query for the whole list, so it stays safe to call on a page response.
 *
 * @param {object[]} records
 * @returns {Promise<object[]>}
 */
export const stampCurrentMsil = async (records = []) => {
  if (!Array.isArray(records) || records.length === 0) return records;
  const map = await currentMsilCodes(records);
  if (map.size === 0) return records;
  return records.map((r) => {
    if (!r || typeof r !== 'object') return r;
    const o = typeof r.toObject === 'function' ? r.toObject() : { ...r };
    o.msilCode = resolveMsil(map, o);
    return o;
  });
};

export default {
  msilKey, currentMsilCodes, resolveMsil, msilResolverFor, stampCurrentMsil,
};
