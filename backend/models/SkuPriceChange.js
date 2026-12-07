import mongoose from 'mongoose';
import { PRICE_TYPE_KEYS } from '../config/pricing.js';

/**
 * The price schedule's history: one row per TIER whose figure changed.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS A COLLECTION, WHEN THE SKU ACTIVITY LOG IS A PROJECTION
 * ---------------------------------------------------------------------------
 *
 * The SKU Activity Log is deliberately derived rather than stored (see the note
 * at the top of modules/inventory/activity.service.js): every stock change
 * already funnels through the ledger, so a second write path would be twelve
 * call sites to miss and a third number able to disagree with the other two.
 *
 * Prices have no such funnel to derive from. `Product.prices` holds the CURRENT
 * four figures and nothing else — it is overwritten in place, so the moment a
 * price changes the previous one ceases to exist anywhere in the system. There
 * is no document to reconstruct "₹1,250 → ₹1,300" from, and no amount of
 * cleverness will recover a figure that was overwritten. A written record is
 * the only way to answer the question at all.
 *
 * The cost that made deriving right for stock does not apply here either: there
 * are exactly TWO places that write a price — updateSkuPricing (the Inventory
 * Master dialog) and processSkuPricing (the SKU Pricing import) — and both live
 * in modules/inventory/skuPricing.service.js, a few lines apart. Both write
 * their history inside the same transaction as the price itself, so a row here
 * and the figure on the product cannot disagree.
 *
 * ---------------------------------------------------------------------------
 * WHY NOT THE SHARED AUDIT LOG, WHICH ALREADY RECORDS THESE CHANGES
 * ---------------------------------------------------------------------------
 *
 * AuditLog already carries a 'SKU Pricing Updated' entry naming WHICH tiers
 * moved — and deliberately NOT the amounts. The audit collection is shared with
 * the Employee Portal, whose HRMS audit screen shows every entry's remarks and
 * meta to HR roles that hold no pricing permission at all. Putting the figures
 * there would publish the price schedule to its readers, which §20 (warehouse
 * and HR must not see pricing) forbids.
 *
 * So the amounts live here instead, in a collection nothing outside the pricing
 * permission reads. The audit entry stays exactly as it was — it is the
 * tamper-evident record that a change happened; this is the commercial detail
 * behind it. Neither replaces the other.
 *
 * ---------------------------------------------------------------------------
 * ONE ROW PER TIER, NOT PER SAVE
 * ---------------------------------------------------------------------------
 *
 * A save that changes Trader and End User writes two rows. "Previous price" and
 * "updated price" are then single values on a single row rather than a map a
 * reader has to unpack, which is what lets the Activity Log render a price
 * change with the same shape as every other row, and the export give it three
 * plain columns.
 *
 * APPEND-ONLY. Nothing updates or deletes a row here. A price set back to what
 * it was is a second row, not an erasure of the first.
 */
const skuPriceChangeSchema = new mongoose.Schema(
  {
    skuCode: { type: String, required: true },
    brand: { type: String, required: true },

    /** The price type, as keyed under Product.prices. See config/pricing.js. */
    tier: { type: String, required: true, enum: PRICE_TYPE_KEYS },

    /**
     * INR per piece, before and after.
     *
     * null is NOT zero and the two must never be conflated: null means "no
     * price on file", which is what makes a picklist say so instead of quoting
     * a free line. So `null -> 250` is a price being ADDED to a tier that had
     * none, and `250 -> null` is one being removed. Both are real events and
     * both are recorded; neither is a figure of zero.
     */
    previousPrice: { type: Number, default: null, min: 0 },
    newPrice: { type: Number, default: null, min: 0 },

    /**
     * Who made the change.
     *
     * The id is the reference; the name is a SNAPSHOT taken at the time. A
     * history row has to keep saying who changed a price after that person is
     * renamed, archived or deleted — a populate that comes back null would
     * quietly turn an attributed change into an anonymous one.
     */
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    userName: { type: String, default: null },
    userRole: { type: String, default: null },

    /** Which path wrote it, so a bulk import is distinguishable from a dialog. */
    source: {
      type: String,
      enum: ['inventory-master', 'sku-pricing-import'],
      default: 'inventory-master',
    },
    /** The import job, where there was one. Null for a single-SKU save. */
    jobId: { type: String, default: null },
  },
  // `createdAt` IS the timestamp of the change — the write happens in the same
  // transaction as the price itself. `updatedAt` is carried but never moves:
  // the collection is append-only.
  { timestamps: true, collection: 'skupricechanges' },
);

// The two reads this exists for: one SKU's history (the Activity Log, newest
// first) and the brand-scoped cross-SKU feed. Both are always date-ordered, so
// the sort rides inside the index rather than being done in memory.
skuPriceChangeSchema.index({ skuCode: 1, createdAt: -1 });
skuPriceChangeSchema.index({ brand: 1, createdAt: -1 });

export const SkuPriceChange = mongoose.models.SkuPriceChange
  || mongoose.model('SkuPriceChange', skuPriceChangeSchema);

export default SkuPriceChange;
