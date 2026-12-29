import StockMovement, { MOVEMENT_CLASS } from '../../models/StockMovement.js';
import StockBatch from '../../models/StockBatch.js';
import Reservation from '../../models/Reservation.js';
import { Product } from '../../models/Product.js';
import User from '../../models/User.js';
import { getSkuBalance } from './balance.service.js';
import { buildStockTrail, getSkuPosition, EMPTY_TRAIL } from '../../utils/stockTrail.js';
import { correlate, claimsStockMovement } from '../../utils/activityCorrelation.js';

const loadBookingModels = async () => ({
  Order: (await import('../../models/Order.js')).default,
  BookingStatusEvent: (await import('../../models/BookingStatusEvent.js')).default,
});


/**
 * SKU activity log — the ledger said in the words a client uses.
 *
 * WHY THIS IS A PROJECTION, NOT A NEW COLLECTION
 * ----------------------------------------------
 * Every inventory-related transaction in this system already funnels through
 * exactly two places:
 *
 *   utils/stockLedger.js → dualWrite → StockMovement   (anything that moves stock)
 *   Reservation documents                              (indents, which move nothing)
 *
 * So a second write path — "also append a row to sku_activity" — would add
 * twelve new call sites to miss, would start empty on the day it shipped, and
 * would be a third number able to disagree with the other two. Deriving the log
 * instead means it is complete back to the first movement ever posted, it can
 * never drift, and no booking workflow gains a line of code it could fail in.
 *
 * WHAT THE LEDGER CANNOT TELL YOU
 * -------------------------------
 * An indent holds no stock, so raising one posts no movement. The same is true
 * of a booking request still sitting in the customer's selection list. Both are
 * real activity against a SKU and both are read straight off the Reservation
 * collection here, with `affectsStock: false` so nothing pretends a quantity
 * changed.
 *
 * THE BEFORE/AFTER TRAP
 * ---------------------
 * A RESERVE/RELEASE movement's beforeQuantity/afterQuantity are the BOOKED
 * count, not the on-hand count (see models/StockMovement.js — allocation and
 * physical balances are deliberately separate). Rendering those two numbers
 * under a column called "Stock" is what makes a confirmed booking look like
 * stock arrived. Every record below therefore carries `balanceKind`, and the
 * screens label the pair by what it actually counts.
 */

// ─── The vocabulary ──────────────────────────────────────────────────────────
/**
 * The five labels the brief asked for, plus the two the ledger genuinely has
 * that none of them covers. These are what a row SAYS; `activityType` below is
 * the finer key the filters use.
 */
export const ACTIVITY_LABELS = Object.freeze({
  STOCK_IN: 'Stock In',
  STOCK_OUT: 'Stock Out',
  BOOKING: 'Booking',
  INDENT: 'Indent',
  ADJUSTMENT: 'Adjustment',
  STOCK_COUNT: 'Stock Count',
  REVERSAL: 'Reversal',
  // Not a stock event at all — the price schedule on the product master. It
  // earns a place on this screen because "why is this SKU being quoted at a
  // different rate than last month" is a question about the item's history,
  // and this is the screen that answers those.
  PRICE_UPDATE: 'Price Update',
});

/**
 * Direction drives the visual indicator, and it is deliberately five values
 * rather than the sign of a number.
 *
 * `in`/`out` mean goods physically moved. `allocate`/`release` mean they did
 * not — the same units are still in the building, they are merely spoken for.
 * Collapsing those into + and − is exactly the confusion this work exists to
 * fix.
 */
export const DIRECTIONS = Object.freeze({
  IN: 'in', OUT: 'out', ALLOCATE: 'allocate', RELEASE: 'release', NONE: 'none',
});

/**
 * Movement type → what happened, in client language.
 *
 * `verb` completes the sentence "<n> Units <verb>". Types whose direction
 * depends on the sign of the quantity carry no verb and are phrased by
 * `describeMovement` instead.
 */
const FROM_MOVEMENT = {
  OPENING:      { activityType: 'OPENING',           label: 'STOCK_IN',    direction: 'in',       verb: 'OPENING' },
  RECEIPT:      { activityType: 'STOCK_IN',          label: 'STOCK_IN',    direction: 'in',       verb: 'Received' },
  TRANSFER_IN:  { activityType: 'TRANSFER_IN',       label: 'STOCK_IN',    direction: 'in',       verb: 'Transferred in' },
  ISSUE:        { activityType: 'STOCK_OUT',         label: 'STOCK_OUT',   direction: 'out',      verb: 'Issued' },
  TRANSFER_OUT: { activityType: 'TRANSFER_OUT',      label: 'STOCK_OUT',   direction: 'out',      verb: 'Transferred out' },
  ADJUSTMENT:   { activityType: 'ADJUSTMENT',        label: 'ADJUSTMENT',  direction: null,       verb: null },
  COUNT:        { activityType: 'STOCK_COUNT',       label: 'STOCK_COUNT', direction: null,       verb: null },
  RESERVE:      { activityType: 'BOOKING_CONFIRMED', label: 'BOOKING',     direction: 'allocate', verb: null },
  RELEASE:      { activityType: 'BOOKING_RELEASED',  label: 'BOOKING',     direction: 'release',  verb: null },
  REVERSAL:     { activityType: 'REVERSAL',          label: 'REVERSAL',    direction: null,       verb: null },
};

/**
 * The full filter list the screens offer. Built from the two sources rather
 * than hand-listed, so a movement type added to the model shows up here.
 */
export const ACTIVITY_TYPES = Object.freeze([
  ...Object.entries(FROM_MOVEMENT).map(([movementType, m]) => ({
    type: m.activityType,
    label: ACTIVITY_LABELS[m.label],
    source: 'ledger',
    movementType,
  })),
  { type: 'BOOKING_PENDING', label: 'Booking Pending', source: 'indent', movementType: null },
  { type: 'INDENT_RAISED', label: 'Indent Raised', source: 'indent', movementType: null },
  { type: 'SELECTION_CLOSED', label: 'Selection List Closed', source: 'indent', movementType: null },
  { type: 'BOOKING_CREATED', label: 'Booking Created', source: 'booking', movementType: null },
  { type: 'PO_RAISED', label: 'PO Raised', source: 'booking', movementType: null },
  { type: 'STATUS_CHANGED', label: 'Status Changed', source: 'booking', movementType: null },
  { type: 'AUDIT_EVENT', label: 'Recorded Action', source: 'audit', movementType: null },
  { type: 'OVERSOLD_EXCEPTION', label: 'Oversold Exception', source: 'exception', movementType: null },
  // Offered as a filter only to a reader who may see prices — the controller
  // drops it from the list otherwise, so nobody is given an option that can
  // only ever come back empty.
  { type: 'PRICE_UPDATED', label: ACTIVITY_LABELS.PRICE_UPDATE, source: 'pricing', movementType: null, pricing: true },
]);

/**
 * The business-event types, as opposed to the ledger's stock movements.
 *
 * A booking is TWO things that happen at once: a commitment to a customer, and
 * a quantity of stock being set aside. The ledger records the second and has
 * no vocabulary for the first — it cannot say who the customer was, what they
 * asked for versus what they got, or that a PO was raised against it.
 *
 * So these are read from the booking documents themselves and carry
 * `affectsStock: false`. Nothing here pretends a quantity moved; the movement
 * that went with it is its own row, as it already was. Showing both is the
 * point: "Booking confirmed — 7 requested, 3 from stock, 4 to indent" next to
 * "3 Units set aside for a booking" is the sentence a person was missing.
 */
export const BOOKING_EVENT_TYPES = ['BOOKING_CREATED', 'PO_RAISED', 'STATUS_CHANGED'];

/** activityType → the movement types that produce it, for the type filter. */
const MOVEMENTS_FOR_TYPE = Object.entries(FROM_MOVEMENT).reduce((acc, [movementType, m]) => {
  (acc[m.activityType] ||= []).push(movementType);
  return acc;
}, {});

export const INDENT_TYPES = ['BOOKING_PENDING', 'INDENT_RAISED', 'SELECTION_CLOSED'];

/**
 * Workflow key → the action a person recognises.
 *
 * The workflow lives on the batch, not the movement, which is why the callers
 * below fetch batches for the page. It is worth the one extra indexed query:
 * "PO raised — stock issued" and "PO expired — stock released" produce the same
 * ISSUE/RELEASE movement types, and without it a client cannot tell them apart.
 */
const WORKFLOW_LABEL = {
  import: 'Inventory import',
  'stock-update': 'Stock updated by hand',
  'stock-adjustment': 'Stock adjustment',
  'stock-count': 'Stock count',
  'booking-confirm': 'Booking confirmed',
  'booking-cancel': 'Booking cancelled',
  'order-create': 'Booking created',
  'po-raise': 'PO raised',
  'po-settlement-release': 'PO expired — stock released',
  'po-settlement-consume': 'PO raised — stock issued',
  'po-expiry': 'PO expired',
  reserve: 'Stock reserved',
  release: 'Stock released',
  consume: 'Stock issued',
  deduct: 'Stock deducted',
  'adjust-consumed': 'Booking quantity amended',
  'sales-desk-edit': 'Sales desk edit',
  'indent-allocation': 'Indent stock allocated',
  'indent-allocation-rollback': 'Indent allocation rolled back',
  'indent-allocation-cancel': 'Indent allocation cancelled',
  'indent-reassign-release': 'Indent reassigned',
  'indent-auto-book': 'Indent converted to a booking',
  'indent-auto-book-rollback': 'Indent conversion rolled back',
  reversal: 'Reversal',
  // Remediation workflows (Phases 3 and 4). Without these the rows produced by
  // a backfill or a reconciliation would read as "—", which is exactly the
  // kind of unexplained entry this screen exists to stop.
  'ledger-backfill': 'Ledger backfill — movement recorded after the fact',
  'stock-reconciliation': 'Stock reconciliation correction',
};

export const workflowLabel = (w) => WORKFLOW_LABEL[w] || null;

/** Reference type → the document a client would name. */
const REFERENCE_LABEL = {
  booking: 'Booking', order: 'Booking', reservation: 'Indent',
  receipt: 'Goods receipt', adjustment: 'Adjustment', count: 'Stock count',
  transfer: 'Transfer', import: 'Import', migration: 'Migration', system: 'System',
};

/**
 * How many matches a free-text filter may resolve to.
 *
 * A one-letter search would otherwise turn into an `$in` holding the entire
 * catalogue, which is a slow query pretending to be a filter. Capped, and the
 * screen tells the reader to narrow the term rather than silently showing a
 * slice of the matches as though it were all of them.
 */
const SEARCH_FANOUT = 500;

/** A user-typed string, made safe to put inside a RegExp. */
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const units = (n) => `${Math.abs(n).toLocaleString('en-IN')} Unit${Math.abs(n) === 1 ? '' : 's'}`;

/**
 * Who or what caused an activity: a person, a scheduled job, or the system
 * acting on its own.
 *
 * Derived from the workflow rather than stored, because the workflows already
 * say it unambiguously and a stored flag would be a second thing to keep in
 * step. An admin reading "released" needs to know whether somebody decided
 * that or the 7-day job did.
 */
const AUTOMATIC_WORKFLOWS = new Set([
  'po-settlement-release', 'po-settlement-consume', 'po-expiry',
  'indent-auto-book', 'indent-auto-book-rollback', 'auto-booking-to-allocation',
]);
const SYSTEM_WORKFLOWS = new Set([
  'ledger-backfill', 'stock-reconciliation', 'reversal',
]);

export const triggerOf = (workflowType, actorType) => {
  if (SYSTEM_WORKFLOWS.has(workflowType)) return 'system';
  if (AUTOMATIC_WORKFLOWS.has(workflowType)) return 'automatic';
  if (actorType === 'system') return 'automatic';
  return 'manual';
};
// ─── Movement → activity record ──────────────────────────────────────────────
/**
 * Turn one ledger movement into a self-explanatory activity record.
 *
 * Exported because the Stock Ledger screen renders the SAME sentences. Two
 * mappings would be two vocabularies, and the whole point of this work is that
 * a client reads one.
 *
 * @param {object} m        a lean StockMovement
 * @param {object} [extra]  { workflowType, productName }
 */
/**
 * THE SENTENCE THAT CAUSED THE "DOUBLE DEDUCTION" COMPLAINT.
 *
 * Raising a PO against a reserved booking calls consumeStock(), which posts two
 * movements in one batch (utils/stockLedger.js):
 *
 *     RELEASE  -5   the booking stops holding its units
 *     ISSUE    -5   the units leave the building
 *
 * Both are true and both must stay. But the RELEASE was described with ONE
 * fixed sentence -- "5 Units released back to available stock" -- whatever had
 * caused it. On a PO raise that sentence is simply false: the units were not
 * released back to anything, they were shipped. Printed directly above "5 Units
 * Issued", it read as five units returning and five more leaving, against a
 * booking that had already taken its five out days earlier. Three rows, one
 * real movement of availability, and a client reasonably concluded the system
 * was deducting stock twice.
 *
 * The movement type alone cannot say which happened -- a cancellation and a PO
 * raise post the SAME type. The WORKFLOW can, and it has been on the batch all
 * along (utils/dualWrite.js records it). So the sentence is chosen from the
 * pair, not from the type.
 *
 * Nothing stored changes. This is the ledger being read aloud correctly.
 */
const PO_WORKFLOWS = new Set(['po-raise', 'po-settlement-consume', 'consume']);
const INDENT_WORKFLOWS = new Set([
  'indent-allocation', 'indent-allocation-rollback', 'indent-allocation-cancel',
  'indent-reassign-release', 'indent-auto-book', 'indent-auto-book-rollback',
  'auto-booking-to-allocation',
]);

const reserveSentence = (qty, workflowType) => {
  if (INDENT_WORKFLOWS.has(workflowType)) return `${units(qty)} allocated to a Pending Indent`;
  if (workflowType === 'sales-desk-edit') return `${units(qty)} set aside — booking quantity increased`;
  return `${units(qty)} set aside for a booking`;
};

const releaseSentence = (qty, workflowType) => {
  // The PO case. "Not returned to available stock" is stated rather than
  // implied, because the previous wording had taught people to read it the
  // other way and a silent correction would leave the old reading in place.
  if (PO_WORKFLOWS.has(workflowType)) {
    return `${units(qty)} released from the booking and issued against the PO — not returned to available stock`;
  }
  if (workflowType === 'po-settlement-release' || workflowType === 'po-expiry') {
    return `${units(qty)} released back to available stock — no PO within 7 days`;
  }
  if (workflowType === 'booking-cancel') return `${units(qty)} released back to available stock — booking cancelled`;
  if (workflowType === 'sales-desk-edit') return `${units(qty)} released back to available stock — booking quantity reduced`;
  if (INDENT_WORKFLOWS.has(workflowType)) return `${units(qty)} released from a Pending Indent allocation`;
  return `${units(qty)} released back to available stock`;
};

/** A verb-driven sentence, with the PO case named where the verb is too bare. */
const movementSentence = (m, qty, verb, workflowType) => {
  if (m.movementType === 'ISSUE' && PO_WORKFLOWS.has(workflowType)) {
    return `${units(qty)} issued from the warehouse against the PO`;
  }
  return `${units(qty)} ${verb}`;
};

export const describeMovement = (m, extra = {}) => {
  const spec = FROM_MOVEMENT[m.movementType] || {
    activityType: m.movementType, label: 'ADJUSTMENT', direction: null, verb: null,
  };
  const qty = m.quantity ?? 0;
  const physical = m.movementClass === MOVEMENT_CLASS.PHYSICAL;

  // Signed types take their direction from the quantity; allocation types keep
  // theirs, because a RELEASE is negative yet nothing left the building.
  let direction = spec.direction;
  if (!direction) {
    if (!physical) direction = qty > 0 ? DIRECTIONS.ALLOCATE : DIRECTIONS.RELEASE;
    else direction = qty > 0 ? DIRECTIONS.IN : DIRECTIONS.OUT;
  }

  let description;
  if (spec.verb === 'OPENING') description = `${units(qty)} recorded as opening stock`;
  else if (spec.verb) description = movementSentence(m, qty, spec.verb, extra.workflowType);
  else if (m.movementType === 'RESERVE') description = reserveSentence(qty, extra.workflowType);
  else if (m.movementType === 'RELEASE') description = releaseSentence(qty, extra.workflowType);
  else if (m.movementType === 'COUNT') {
    description = qty > 0
      ? `Stock count found ${units(qty)} more than recorded`
      : `Stock count found ${units(qty)} fewer than recorded`;
  } else if (m.movementType === 'REVERSAL') {
    description = qty > 0 ? `${units(qty)} added back by a reversal` : `${units(qty)} removed by a reversal`;
  } else if (m.movementType === 'ADJUSTMENT' && extra.workflowType === 'adjust-consumed') {
    // NOT "added by adjustment". These units come back because a booking whose
    // PO had already taken them out was reduced or cancelled — nobody counted a
    // shelf. Calling it an adjustment sent people looking for a stock-take that
    // never happened.
    description = qty > 0
      ? `${units(qty)} returned to stock — booking reduced after its PO`
      : `${units(qty)} taken from stock — booking increased after its PO`;
  } else {
    description = qty > 0 ? `${units(qty)} added by adjustment` : `${units(qty)} removed by adjustment`;
  }

  return {
    id: m.transactionId,
    source: 'ledger',
    activityType: spec.activityType,
    movementType: m.movementType,
    label: ACTIVITY_LABELS[spec.label],
    direction,
    description,
    // What the action WAS, where the batch knows it. Null rather than a guess.
    action: extra.workflowType ? workflowLabel(extra.workflowType) : null,
    skuCode: m.skuCode,
    productName: extra.productName || null,
    brand: m.brand,
    locationCode: m.locationCode,
    quantity: qty,
    affectsStock: true,
    // Names the pair below, so "Booked 100 → 120" can never be read as stock.
    balanceKind: physical ? 'onHand' : 'booked',
    previousStock: m.beforeQuantity ?? null,
    updatedStock: m.afterQuantity ?? null,
    referenceType: m.referenceType || null,
    referenceLabel: m.referenceType ? (REFERENCE_LABEL[m.referenceType] || m.referenceType) : null,
    referenceNumber: m.referenceId || null,
    batchId: m.batchId,
    at: m.effectiveDate,
    postedAt: m.postedAt,
    backdated: Boolean(m.backdated),
    actor: m.actorType === 'system'
      ? { name: 'System', type: 'system' }
      : { name: m.user?.name || m.user?.user || m.user?.email || null, type: 'user' },
    reasonCode: m.reasonCode || null,
    remarks: m.note || null,
    trigger: triggerOf(extra.workflowType, m.actorType),
    // A movement is immutable once posted.
    derivedFrom: 'ledger',
    // The same shape every other source carries, so one renderer serves all.
    // A movement knows its reference and its own balance pair; it does not
    // know the customer, and nothing here invents one.
    details: {
      customer: extra.customerName ?? null,
      company: extra.company ?? null,
      actorRole: null,
      placedBy: null,
      requestedQty: null,
      confirmedQty: null,
      pendingQty: null,
      bookingId: m.referenceType === 'booking' || m.referenceType === 'order' ? m.referenceId : null,
      indentNumber: m.referenceType === 'reservation' ? m.referenceId : null,
      poNumber: null,
      reservationId: null,
      statusFrom: null,
      statusTo: null,
      sourceModule: extra.workflowType ? (workflowLabel(extra.workflowType) || extra.workflowType) : 'Stock ledger',
    },
  };
};

// ─── Reservation → activity record ───────────────────────────────────────────
/**
 * Which reservations are activity, and which are already in the ledger.
 *
 * AN INDENT is any reservation that was ever stamped with a PI- number. The
 * stamping is the event, so it stays in the log whatever became of the indent
 * afterwards — a cancelled indent was still raised, and a history that quietly
 * drops it is not a history.
 *
 * A PENDING BOOKING is a reservation sitting in a customer's selection list,
 * not yet confirmed: 'Draft' or 'Reserved'.
 *
 * Everything else — Confirmed, Completed, Processing, Expired, Cancelled, with
 * no indent number — is a reservation whose outcome the LEDGER already records
 * as a RESERVE movement. Letting those through is how a confirmed booking ended
 * up appearing twice, once correctly and once as "not yet confirmed".
 */
const PENDING_STATUSES = ['Draft', 'Reserved'];
const INDENT_OPEN_STATUSES = new Set(['Pending', 'Partially Confirmed']);

/** The Mongo shape of each, so the query and the rendering cannot disagree. */
export const RESERVATION_MATCH = Object.freeze({
  INDENT_RAISED: { indentNumber: { $ne: null } },
  BOOKING_PENDING: { indentNumber: null, status: { $in: PENDING_STATUSES } },
  /**
   * A selection-list line that was removed or expired without ever becoming a
   * booking.
   *
   * Previously invisible: the filter only admitted lines still pending, so a
   * customer who put 40 units in their list and took them out again left no
   * trace on this screen at all. It holds no stock either way, which is why it
   * was easy to leave out and why leaving it out was wrong — "nothing
   * happened" and "something happened that moved no stock" are different
   * answers to an admin asking what became of a SKU.
   */
  SELECTION_CLOSED: { indentNumber: null, status: { $in: ['Cancelled', 'Expired'] } },
});

/** What became of an indent, for the row that records its raising. */
const INDENT_OUTCOME = {
  Pending: 'awaiting stock',
  'Partially Confirmed': 'awaiting stock',
  Confirmed: 'since fulfilled',
  Completed: 'since fulfilled',
  Processing: 'being fulfilled',
  Expired: 'since expired',
  Cancelled: 'since cancelled',
};

/**
 * An indent, or a booking request still waiting to be confirmed.
 *
 * Neither moves stock, so `quantity` is what was ASKED FOR and `affectsStock`
 * is false. Showing a previous/updated pair here would be inventing a stock
 * change that never happened.
 */
export const describeReservation = (r, extra = {}) => {
  const isIndent = Boolean(r.indentNumber);

  // The indent came into being when the booking was confirmed, not when the
  // customer first added the line — confirmedAt where we have it, and the
  // document's own last write where we do not (status 'Pending' sets no
  // confirmedAt). reservationDate is the right answer for a pending request.
  const at = isIndent
    ? (r.confirmedAt || r.updatedAt || r.reservationDate || r.createdAt)
    : (r.reservationDate || r.createdAt);

  const outcome = INDENT_OUTCOME[r.status] || null;
  // A list line that was taken out or timed out, rather than one still open.
  const closed = !isIndent && ['Cancelled', 'Expired'].includes(r.status);

  return {
    id: `RES-${r.reservationId}`,
    source: 'indent',
    activityType: isIndent ? 'INDENT_RAISED' : (closed ? 'SELECTION_CLOSED' : 'BOOKING_PENDING'),
    movementType: null,
    label: isIndent ? ACTIVITY_LABELS.INDENT : ACTIVITY_LABELS.BOOKING,
    direction: DIRECTIONS.NONE,
    description: closed
      ? `${units(r.quantity)} removed from the selection list (${String(r.status).toLowerCase()})`
      : isIndent
      ? `${units(r.quantity)} indented${outcome ? ` — ${outcome}` : ''}`
      : `${units(r.quantity)} requested — booking not yet confirmed`,
    action: closed ? 'Selection list line closed' : (isIndent ? 'Indent raised' : 'Booking pending'),
    // True only while the indent is still open. The row records the RAISING,
    // which happened either way; this says whether it is still outstanding.
    open: isIndent ? INDENT_OPEN_STATUSES.has(r.status) : true,
    skuCode: r.skuCode,
    productName: extra.productName || null,
    brand: extra.brand || null,
    locationCode: null,
    quantity: r.quantity,
    // The flag the screens read before drawing a sign or a before/after pair.
    affectsStock: false,
    balanceKind: null,
    previousStock: null,
    updatedStock: null,
    referenceType: isIndent ? 'reservation' : 'booking',
    referenceLabel: isIndent ? 'Indent' : 'Booking request',
    referenceNumber: isIndent ? (r.indentNumber || r.reservationId) : r.reservationId,
    batchId: null,
    at,
    postedAt: r.updatedAt || at,
    backdated: false,
    actor: { name: extra.actorName || null, type: 'user' },
    reasonCode: null,
    remarks: r.cancellationReason || r.scheduleNote || null,
    status: r.status,
    trigger: r.autoBookedOrderId ? 'automatic' : 'manual',
    derivedFrom: 'current-document',
    details: {
      customer: extra.customerName ?? null,
      company: extra.company ?? null,
      actorRole: null,
      placedBy: extra.actorName || null,
      requestedQty: r.quantity ?? null,
      confirmedQty: null,
      pendingQty: isIndent ? (r.quantity ?? null) : null,
      bookingId: r.indentNumber ? String(r.indentNumber).replace(/^PI-/, 'BO-') : null,
      indentNumber: r.indentNumber || null,
      poNumber: r.poNumber && r.poNumber !== '-' ? r.poNumber : null,
      reservationId: r.reservationId,
      statusFrom: null,
      statusTo: r.status,
      sourceModule: isIndent ? 'Pending Indent' : 'Selection List',
    },
  };
};

// ─── Business events ─────────────────────────────────────────────────────────
/**
 * The details a stock movement cannot carry.
 *
 * Attached to every record as `details`, always the same shape, so a screen
 * can render it without knowing which source the row came from. Fields that
 * are genuinely unknown stay null — a booking placed before a field existed
 * does not get a plausible-looking value invented for it.
 */
const detailsOf = ({
  customer = null, company = null, actorRole = null, placedBy = null,
  requestedQty = null, confirmedQty = null, pendingQty = null,
  bookingId = null, indentNumber = null, poNumber = null, reservationId = null,
  statusFrom = null, statusTo = null, sourceModule = null,
  // Price changes only. Carried in the same shape as everything else so the
  // screens render them without knowing which source a row came from; null on
  // every other kind of row, which is how the detail panel knows to omit them.
  // `previousPrice`/`updatedPrice` are INR per piece, and null means NO PRICE
  // ON FILE — never zero (see config/pricing.js).
  priceTier = null, previousPrice = null, updatedPrice = null,
  /*
   * WHAT THE LINE LOOKED LIKE AT CONFIRMATION, alongside what it looks like
   * now. See originalBookingSplit(): `confirmedQty` is a live column that an
   * indent allocation raises months later, so the two must travel under
   * different names or a reader will take one for the other — which is the
   * mistake that made a December allocation read as a November deduction.
   *
   * This function is a WHITELIST: a key absent from the signature is silently
   * dropped from the result, which is why these have to be declared here and
   * not merely passed in.
   */
  originalConfirmedQty = null, originalIndentQty = null, allocatedLaterQty = null,
  currentConfirmedQty = null, currentPendingQty = null, originSplitConfidence = null,
} = {}) => ({
  customer, company, actorRole, placedBy,
  requestedQty, confirmedQty, pendingQty,
  bookingId, indentNumber, poNumber, reservationId,
  statusFrom, statusTo, sourceModule,
  priceTier, previousPrice, updatedPrice,
  originalConfirmedQty, originalIndentQty, allocatedLaterQty,
  currentConfirmedQty, currentPendingQty, originSplitConfidence,
});

/** Who a booking was FOR, and who actually keyed it in. */
const partiesOf = (line, userName) => ({
  customer: userName ?? null,
  company: line.company || null,
  // Set only when the desk booked on someone's behalf; null for a customer's
  // own booking, which is how the booking flow already records it.
  placedBy: line.createdByName || null,
  actorRole: line.role || null,
});

/**
 * An order line's creation, as a business event.
 *
 * `bookedQty` is what the customer asked for, `confirmedQty` what stock could
 * cover, `pendingQty` what became an indent. The ledger only ever saw the
 * middle one, which is why a partially-filled booking was impossible to
 * explain from this screen.
 */
/**
 * WHAT THE LINE LOOKED LIKE AT CONFIRMATION, not what it looks like now.
 *
 * `confirmedQty` is a LIVE field. An indent allocation raises it months after
 * the booking (modules/inventory/indentAvailability.service.js writes the
 * allocation and adds its units to the same column), so reading it as
 * evidence of what stock covered on the day is wrong whenever the line was
 * ever topped up.
 *
 * It was wrong in production. BO-2026-000240 / 14300G-14 was booked on 27 Nov
 * with stock covering NOTHING - it was a pure indent line, and it had no order
 * row at all until 7 December, when an allocation created one. The row carries
 * `orderTimestamp` 27 Nov (correctly: that is the booking it belongs to) and
 * `confirmedQty` 10 (correctly: it holds ten units TODAY). Read together as
 * "10 confirmed from stock on 27 November" they describe an event that never
 * happened - and then `claimsStockMovement` went looking for the ledger
 * movement that would have accompanied it, did not find one, and reported the
 * ledger as defective. The ledger was right. The claim was invented.
 *
 * The arithmetic that undoes it is exact, because allocation is the only thing
 * that moves units from the indent into `confirmedQty`:
 *
 *     confirmedQty = confirmedQty@confirmation + allocated
 *     pendingQty   = pendingQty@confirmation   - allocated
 *
 * so subtracting the allocations recovers both original figures.
 *
 * A CANCELLED allocation is excluded: its units were handed back to the
 * indent, so it never contributed to the current `confirmedQty` and
 * subtracting it would under-report what stock actually covered.
 *
 * LIMIT OF THE METHOD, stated rather than hidden: a later Sales Desk quantity
 * EDIT also moves `confirmedQty` without creating an allocation. On a line
 * that was both amended and allocated the split above is no longer provable
 * from the row alone, which is what `originSplitConfidence` below reports and
 * what the Activity Log renders as "unverified" rather than as a figure.
 */
export const originalBookingSplit = (line) => {
  const requested = line.bookedQty ?? line.requestedQty ?? 0;
  const confirmedNow = line.confirmedQty ?? 0;
  const pendingNow = line.pendingQty ?? 0;

  /*
   * INWARD ALLOCATIONS ONLY. A Tata partial picklist (`source: 'split'`) is a
   * piece of the line's OWN confirmed quantity scheduled for dispatch; it
   * moved nothing into `confirmedQty`, so subtracting it would report units
   * booked from stock on day one as "to indent" and "allocated later".
   */
  const inward = (line.allocations || []).filter((a) => a?.source !== 'split');
  const live = inward.filter((a) => a?.status !== 'Cancelled');
  const allocated = live.reduce((n, a) => n + (a.quantity || 0), 0);
  const cancelledAllocations = inward.length - live.length;

  // Clamped at zero: a line amended downwards can leave `confirmedQty` below
  // what was allocated, and a negative "originally confirmed" is not a fact
  // about anything.
  const originalConfirmed = Math.max(0, confirmedNow - allocated);
  const originalIndent = Math.max(0, pendingNow + allocated);

  /*
   * Can the split be trusted? Only when the parts still add up to the ask.
   * They do on every untouched line, and they stop doing so exactly when an
   * edit has moved a quantity the allocations cannot account for - which is
   * the one case this must not quietly paper over.
   */
  const reconciles = originalConfirmed + originalIndent === requested;

  return {
    requested,
    originalConfirmed,
    originalIndent,
    allocatedLater: allocated,
    cancelledAllocations,
    confirmedNow,
    pendingNow,
    // 'exact'  - nothing has disturbed the arithmetic
    // 'unverified' - an amendment moved a quantity the allocations cannot explain
    confidence: reconciles ? 'exact' : 'unverified',
  };
};

export const describeBookingCreated = (line, extra = {}) => {
  const split = originalBookingSplit(line);
  const requested = split.requested;
  // THE FIGURES AS THEY WERE, which is what a row dated at the booking must
  // describe. `confirmedQty` / `pendingQty` as they stand today are carried in
  // `details` further down, under their own names, for anything that wants the
  // current position.
  const confirmed = split.originalConfirmed;
  const pending = split.originalIndent;
  const parts = [`${units(requested)} requested`];
  if (confirmed) parts.push(`${units(confirmed)} confirmed from stock`);
  if (pending) parts.push(`${units(pending)} to indent`);
  if (split.allocatedLater > 0) {
    // Named as a LATER event, not folded into the figures above. The
    // allocation has its own row, at its own timestamp, with its own movement.
    parts.push(`${units(split.allocatedLater)} allocated from the indent later`);
  }

  /**
   * WHY THE SPLIT FELL WHERE IT DID.
   *
   * The commonest question this screen gets asked is "stock was 11, why did
   * only 7 confirm?" — because the Stock column shows ON HAND and a booking is
   * granted from AVAILABLE TO SELL (on hand minus what other bookings already
   * hold). The two are different numbers and the row never said so.
   *
   * On a partial confirmation the answer is already implied by the figures: a
   * partial fill means the booking took every sellable unit there was, so
   * availability at that moment IS what it confirmed. Allocations of indent
   * stock made later are added to `confirmedQty` afterwards, so they are
   * subtracted back out — otherwise a line topped up in December would claim
   * November had more stock than it did.
   *
   * Derived, never stored: no historical row has to be rewritten for this to
   * read correctly, and nothing here can disagree with the ledger.
   */
  // `confirmed` is ALREADY the at-confirmation figure (originalBookingSplit
  // subtracted the allocations), so this no longer subtracts them a second
  // time. Doing so used to drive this to zero on any topped-up line.
  const availableThen = confirmed;
  if (pending > 0) {
    parts.push(availableThen > 0
      ? `${units(availableThen)} was all that was available to sell at the time`
      : 'nothing was available to sell at the time');
  }

  return {
    id: `ORD-${line.orderId}-${line.skuCode}-created`,
    source: 'booking',
    activityType: 'BOOKING_CREATED',
    movementType: null,
    label: ACTIVITY_LABELS.BOOKING,
    direction: DIRECTIONS.NONE,
    description: parts.join(', '),
    action: pending > 0 && confirmed > 0 ? 'Booking partially confirmed'
      : pending > 0 ? 'Booking moved to indent' : 'Booking confirmed',
    skuCode: line.skuCode,
    productName: extra.productName || null,
    brand: line.brand || null,
    locationCode: null,
    quantity: requested,
    affectsStock: false,
    balanceKind: null,
    previousStock: null,
    updatedStock: null,
    referenceType: 'booking',
    referenceLabel: 'Booking',
    referenceNumber: line.orderId,
    batchId: null,
    at: line.orderTimestamp || line.createdAt || line.date || null,
    postedAt: line.createdAt || null,
    backdated: false,
    actor: { name: extra.actorName || line.createdByName || extra.customerName || null, type: 'user' },
    reasonCode: null,
    remarks: line.remarks || null,
    status: line.status || null,
    trigger: 'manual',
    // Read from the order line as it stands NOW. A later Sales Desk edit
    // changes these figures; the edit itself is recorded in the audit log and
    // appears as its own row. See auditEvents().
    /*
     * The quantities are AS AT CONFIRMATION (originalBookingSplit), not as the
     * row stands today. The current position travels alongside them under
     * `currentConfirmedQty` / `currentPendingQty` so nothing that wants the
     * live figure has to re-derive it, and so the two can never be confused
     * for one another by a reader of this object.
     */
    derivedFrom: split.allocatedLater > 0 ? 'reconstructed-at-confirmation' : 'current-document',
    originSplitConfidence: split.confidence,
    details: detailsOf({
      ...partiesOf(line, extra.customerName),
      requestedQty: requested,
      confirmedQty: confirmed,
      pendingQty: pending,
      bookingId: line.orderId,
      indentNumber: pending > 0 ? String(line.orderId).replace(/^[A-Z]+-/, 'PI-') : null,
      poNumber: isRealPo(line.poNumber) ? line.poNumber : null,
      sourceModule: line.createdByName ? 'Sales Desk (on behalf)' : 'Customer Portal',
      // What stock actually covered on the day. Read by claimsStockMovement
      // (utils/activityCorrelation.js): a line that confirmed nothing from
      // stock made no claim the ledger can be missing an entry for.
      originalConfirmedQty: split.originalConfirmed,
      originalIndentQty: split.originalIndent,
      allocatedLaterQty: split.allocatedLater,
      currentConfirmedQty: split.confirmedNow,
      currentPendingQty: split.pendingNow,
      originSplitConfidence: split.confidence,
    }),
  };
};

/** A placeholder PO is not a PO. '-' and '' mean none was raised. */
const isRealPo = (po) => Boolean(po) && String(po).trim() !== '-' && String(po).trim() !== '';

/** The PO that locked a booking line and took its stock out of inventory. */
export const describePoRaised = (line, extra = {}) => ({
  id: `ORD-${line.orderId}-${line.skuCode}-po`,
  source: 'booking',
  activityType: 'PO_RAISED',
  movementType: null,
  label: ACTIVITY_LABELS.BOOKING,
  direction: DIRECTIONS.NONE,
  description: `PO ${line.poNumber} raised — ${units(line.confirmedQty ?? 0)} committed for dispatch`,
  action: 'PO raised',
  skuCode: line.skuCode,
  productName: extra.productName || null,
  brand: line.brand || null,
  locationCode: null,
  quantity: line.confirmedQty ?? 0,
  affectsStock: false,
  balanceKind: null,
  previousStock: null,
  updatedStock: null,
  referenceType: 'booking',
  referenceLabel: 'Booking',
  referenceNumber: line.orderId,
  batchId: null,
  at: line.poGeneratedAt,
  postedAt: line.poGeneratedAt,
  backdated: false,
  actor: { name: extra.poActorName || null, type: 'user' },
  reasonCode: null,
  remarks: null,
  status: line.status || null,
  trigger: 'manual',
  derivedFrom: 'current-document',
  details: detailsOf({
    ...partiesOf(line, extra.customerName),
    confirmedQty: line.confirmedQty ?? 0,
    bookingId: line.orderId,
    poNumber: line.poNumber,
    sourceModule: 'Sales Desk',
  }),
});

/**
 * A recorded status transition.
 *
 * Read from `bookingstatusevents`, which is the only place a transition is
 * written down. It carries no SKU — a booking spans several — so each event is
 * attributed to every line of its booking that this SKU appears on.
 */
export const describeStatusEvent = (event, line, extra = {}) => ({
  id: `BSE-${event._id}-${line.skuCode}`,
  source: 'booking',
  activityType: 'STATUS_CHANGED',
  movementType: null,
  label: ACTIVITY_LABELS.BOOKING,
  direction: DIRECTIONS.NONE,
  description: event.previousStatus
    ? `Status changed from ${event.previousStatus} to ${event.status}`
    : `Status set to ${event.status}`,
  action: 'Status changed',
  skuCode: line.skuCode,
  productName: extra.productName || null,
  brand: line.brand || null,
  locationCode: null,
  quantity: null,
  affectsStock: false,
  balanceKind: null,
  previousStock: null,
  updatedStock: null,
  referenceType: 'booking',
  referenceLabel: 'Booking',
  referenceNumber: event.orderId,
  batchId: null,
  at: event.changedAt || event.createdAt,
  postedAt: event.createdAt || null,
  backdated: false,
  actor: {
    name: event.changedByName || 'System',
    type: event.changedByName && event.changedByName !== 'System' ? 'user' : 'system',
  },
  reasonCode: null,
  remarks: event.remarks || null,
  status: event.status,
  trigger: (!event.changedByName || event.changedByName === 'System') ? 'automatic' : 'manual',
  derivedFrom: 'status-event',
  details: detailsOf({
    ...partiesOf(line, extra.customerName),
    actorRole: event.changedByRole || null,
    statusFrom: event.previousStatus || null,
    statusTo: event.status,
    bookingId: event.orderId,
    poNumber: isRealPo(line.poNumber) ? line.poNumber : null,
    sourceModule: 'Booking lifecycle',
  }),
});

// ─── Lookups ─────────────────────────────────────────────────────────────────
/** SKU → display name. One query for the whole page, never one per row. */
const productNames = async (skuCodes) => {
  if (skuCodes.length === 0) return new Map();
  const rows = await Product.find(
    { skuCode: { $in: skuCodes } }, 'skuCode description brand',
  ).lean();
  return new Map(rows.map((p) => [p.skuCode, { name: p.description || null, brand: p.brand }]));
};

const userNames = async (ids) => {
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  if (unique.length === 0) return new Map();
  const rows = await User.find({ _id: { $in: unique } }, 'name user email').lean();
  return new Map(rows.map((u) => [String(u._id), u.name || u.user || u.email]));
};

/**
 * Booking id → who it was for. One query for the page, never one per row.
 */
const bookingParties = async (orderIds) => {
  if (orderIds.length === 0) return new Map();
  const { Order } = await loadBookingModels();
  const rows = await Order.find(
    { orderId: { $in: orderIds } },
    'orderId user company createdByName',
  ).lean();
  const users = await userNames(rows.map((r) => r.user));
  return new Map(rows.map((r) => [r.orderId, {
    customer: users.get(String(r.user)) || null,
    company: r.company || null,
    placedBy: r.createdByName || null,
  }]));
};
const batchWorkflows = async (batchIds) => {
  const unique = [...new Set(batchIds.filter(Boolean))];
  if (unique.length === 0) return new Map();
  const rows = await StockBatch.find({ batchId: { $in: unique } }, 'batchId workflowType').lean();
  return new Map(rows.map((b) => [b.batchId, b.workflowType]));
};

/**
 * The booking side of a SKU's history.
 *
 * Three kinds of record, from the two places that actually write them down:
 *
 *   orders               the line itself — created, and PO raised
 *   bookingstatusevents  every recorded transition
 *
 * All of them carry `affectsStock: false`. The stock that moved alongside is
 * already in the ledger as its own row, and showing a quantity here too would
 * be the same unit counted twice on one screen.
 */
const bookingEvents = async ({
  skuCode, skuCodes = null, brands, from, to, take, activityType, reference, customerIds, userId,
}) => {
  const wanted = activityType ? [activityType] : BOOKING_EVENT_TYPES;
  if (!wanted.some((t) => BOOKING_EVENT_TYPES.includes(t))) return { records: [], total: 0 };

  const { Order, BookingStatusEvent } = await loadBookingModels();
  const lineFilter = { brand: { $in: brands } };
  if (skuCode) lineFilter.skuCode = skuCode;
  else if (skuCodes) lineFilter.skuCode = { $in: skuCodes };
  if (customerIds) lineFilter.user = { $in: customerIds };
  if (reference) {
    const rx = new RegExp(escapeRegex(reference), 'i');
    lineFilter.$or = [{ orderId: rx }, { poNumber: rx }];
  }

  // Bounded the same way the other sources are: the nth row overall cannot
  // come from deeper than position n in any one source.
  const lines = await Order.find(lineFilter)
    .sort({ orderTimestamp: -1, _id: -1 })
    .limit(Math.max(take, 1) * 3)
    .lean();
  if (lines.length === 0) return { records: [], total: 0 };

  // The customers ON THESE LINES, which is a different thing from the
  // `customerIds` filter above — these are looked up to put a name on each row.
  const lineCustomers = lines.map((l) => l.user).filter(Boolean);
  const [names, customers] = await Promise.all([
    productNames([...new Set(lines.map((l) => l.skuCode))]),
    userNames(lineCustomers),
  ]);
  const extraFor = (line) => ({
    productName: names.get(line.skuCode)?.name || null,
    customerName: customers.get(String(line.user)) || null,
  });

  const records = [];
  if (wanted.includes('BOOKING_CREATED')) {
    for (const line of lines) records.push(describeBookingCreated(line, extraFor(line)));
  }
  if (wanted.includes('PO_RAISED')) {
    for (const line of lines) {
      if (line.poGeneratedAt && isRealPo(line.poNumber)) {
        records.push(describePoRaised(line, extraFor(line)));
      }
    }
  }
  if (wanted.includes('STATUS_CHANGED')) {
    const orderIds = [...new Set(lines.map((l) => l.orderId))];
    const events = await BookingStatusEvent.find({ orderId: { $in: orderIds } })
      .sort({ changedAt: -1 }).limit(Math.max(take, 1) * 3).lean();
    // One event covers a whole booking, so it is attributed to each line of
    // that booking for this SKU — which is what makes it visible here at all.
    const linesByOrder = new Map();
    for (const l of lines) {
      if (!linesByOrder.has(l.orderId)) linesByOrder.set(l.orderId, []);
      linesByOrder.get(l.orderId).push(l);
    }
    for (const e of events) {
      for (const line of linesByOrder.get(e.orderId) || []) {
        records.push(describeStatusEvent(e, line, extraFor(line)));
      }
    }
  }

  const inRange = records.filter((r) => {
    if (!r.at) return false;
    // The actor on a booking event is a name, not an id, so this one is
    // matched in memory — the set is already bounded by the line query.
    if (userId && r.actor?.id && String(r.actor.id) !== String(userId)) return false;
    const at = new Date(r.at).getTime();
    if (from && at < new Date(from).getTime()) return false;
    if (to && at > new Date(to).getTime()) return false;
    return true;
  });
  // The same total order the merged feed uses. It matters here too: this list
  // is TRUNCATED to `take`, so a tie straddling the cut would otherwise decide
  // arbitrarily which of two records reaches the merge.
  inRange.sort(byNewestFirst);
  return { records: inRange.slice(0, take), total: inRange.length };
};
/**
 * Actions recorded in the audit log.
 *
 * WHY THIS SOURCE EXISTS AT ALL. Everything else on this screen is derived
 * from a document that is still being edited. A selection-list line records
 * its CURRENT quantity, an order line its CURRENT confirmed figure — so a
 * line changed from 40 to 10 reads as though it were always 10, and the
 * change itself is invisible. Worse, a reconstruction from those values is
 * not merely incomplete, it is wrong about the past.
 *
 * The audit log is append-only. An entry written when the quantity changed
 * still says 40 -> 10 a year later, and still says it if the reservation is
 * afterwards deleted. That is what makes these rows the authority for
 * "what happened", as against "what the document says now".
 *
 * ATTRIBUTION. `meta.skuCode` is exact and is what new entries carry. Older
 * entries predate it and name the SKU only in their prose, so they are
 * matched on that text with the SKU delimited — `115.100-10` must not match
 * `115.100-100`. An entry that cannot be attributed is left out rather than
 * guessed at.
 */
const AUDIT_ACTIONS = Object.freeze({
  'Reservation Created': { label: 'Selection list line added', module: 'Selection List' },
  'Reservation Updated': { label: 'Selection list quantity changed', module: 'Selection List' },
  'Reservation Cancelled': { label: 'Selection list line removed', module: 'Selection List' },
  'Reservation Confirmed': { label: 'Booking confirmed', module: 'Booking' },
  // NOT "(pre-PO)". The desk can amend a booking after its PO too — the edit
  // path dispatches on the line's `stockState`, not on the stage — and
  // labelling every amendment pre-PO made a post-PO stock credit read as a
  // harmless pre-PO tweak on the Activity screen. The stage belongs in the
  // row's own description, where it is known, not in a blanket label.
  'Booking Edited (Sales)': { label: 'Booking quantity amended', module: 'Sales Desk' },
  'Booking Priced': { label: 'Booking priced', module: 'Sales Desk' },
  'Booking Cancelled': { label: 'Booking cancelled', module: 'Booking' },
  'Cancel Booking': { label: 'Booking cancelled', module: 'Booking' },
  'Booking Auto-Cancelled (No PO)': { label: 'Booking auto-cancelled (7-day PO deadline)', module: 'Expiry job' },
  'Booking Stock Consumed': { label: 'Stock consumed for PO', module: 'Expiry job' },
  'PO Generated': { label: 'PO raised', module: 'Sales Desk' },
  'Indent Allocated': { label: 'Indent allocated arriving stock', module: 'Pending Indent' },
  'Indent Stock Assigned': { label: 'Indent stock assigned by hand', module: 'Indent Assignment' },
  'Indent Stock Reassigned (In)': { label: 'Indent stock reassigned', module: 'Indent Assignment' },
  'Indent Returned To Booking': { label: 'Indent returned to booking', module: 'Pending Indent' },
  'Indent Cancelled': { label: 'Indent cancelled', module: 'Pending Indent' },
  'Indent Scheduled': { label: 'Indent scheduled', module: 'Pending Indent' },
  'Indent Auto-Booked': { label: 'Indent converted to a booking', module: 'Pending Indent' },
  'Auto-Booking To Allocation': { label: 'Auto-booking converted to an allocation', module: 'Pending Indent' },
  'MSIL Indent Converted': { label: 'MSIL indent converted', module: 'MSIL supply' },
  'MSIL Indent Cancelled': { label: 'MSIL indent cancelled', module: 'MSIL supply' },
  'Oversold Exception Raised': { label: 'Oversold exception raised', module: 'Stock count' },
  'Oversold Exception Resolved': { label: 'Oversold exception resolved', module: 'Stock count' },
  'Stock Count Submitted': { label: 'Stock count submitted', module: 'Stock count' },
  'Inventory Import Confirmed': { label: 'Inventory import confirmed', module: 'Import' },
  // Tata partial dispatch. None of these moves stock — the units left at the
  // PO — so they are recorded actions on the SKU's history, never movements.
  'Partial Picklist Generated': { label: 'Tata partial picklist generated', module: 'Tata partial dispatch' },
  'Partial Picklist Updated': { label: 'Tata partial picklist changed', module: 'Tata partial dispatch' },
  'Partial Picklist Cancelled': { label: 'Tata partial picklist cancelled', module: 'Tata partial dispatch' },
  'Partial Picklist Status Updated': { label: 'Tata partial picklist status changed', module: 'Tata partial dispatch' },
});

/**
 * A SKU, matched as a whole token rather than as a substring.
 *
 * THE ESCAPE IS LOAD-BEARING, AND IT WAS BROKEN. The replacement argument had
 * been corrupted into a fragment of a section heading, so every SKU containing
 * a regex metacharacter -- which on this catalogue means every SKU containing a
 * dot, i.e. nearly all of them (`115.100-10`) -- compiled to a pattern that
 * could match NOTHING. Audit entries that name their SKU only in their prose,
 * which is every entry written before `meta.skuCode` existed, were therefore
 * invisible on the Activity Log. It failed in silence because an unmatchable
 * pattern and a SKU with no audit history look identical from outside.
 *
 * `$&` is the whole match, so each metacharacter becomes a backslash followed
 * by itself. The delimiters either side stop `115.100-10` matching inside
 * `115.100-100`, which is why this is a pattern and not an equality test.
 */
const skuPattern = (skuCode) => new RegExp(
  `(^|[^A-Za-z0-9._-])${skuCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9._-]|$)`,
);

const auditEvents = async ({ skuCode, from, to, take, activityType }) => {
  if (activityType && activityType !== 'AUDIT_EVENT') return { records: [], total: 0 };
  // Only answerable for one SKU: an unscoped feed cannot attribute prose.
  if (!skuCode) return { records: [], total: 0 };

  const { default: AuditLog } = await import('../../models/AuditLog.js');
  const actions = Object.keys(AUDIT_ACTIONS);
  const filter = {
    action: { $in: actions },
    $or: [
      { 'meta.skuCode': skuCode },
      { 'meta.skuCodes': skuCode },
      { 'meta.lines.skuCode': skuCode },
      { 'meta.allocations.skuCode': skuCode },
      { 'meta.exceptions.skuCode': skuCode },
      { remarks: skuPattern(skuCode) },
    ],
  };
  if (from || to) {
    filter.createdAt = {};
    if (from) filter.createdAt.$gte = from;
    if (to) filter.createdAt.$lte = to;
  }

  const [rows, total] = await Promise.all([
    AuditLog.find(filter).sort({ createdAt: -1 }).limit(Math.max(take, 1)).lean(),
    AuditLog.countDocuments(filter),
  ]);

  return {
    records: rows.map((a) => {
      const spec = AUDIT_ACTIONS[a.action] || { label: a.action, module: null };
      const meta = a.meta || {};
      return {
        id: `AUD-${a._id}`,
        source: 'audit',
        activityType: 'AUDIT_EVENT',
        movementType: null,
        label: spec.label,
        direction: DIRECTIONS.NONE,
        description: a.remarks || spec.label,
        action: spec.label,
        /**
         * The RAW action, beside the label a person reads.
         *
         * Correlation keys audit rows on the action to work out which stage of
         * a booking's life they belong to (utils/activityCorrelation.js), and
         * `action` has already been rewritten into display prose by then --
         * "PO raised" rather than "PO Generated". Without the original, every
         * audit entry fell through to the catch-all stage and formed a group
         * of its own, so a PO raise still showed a stray "Recorded Action" row
         * beside it. This is the key the mapping is actually written against.
         */
        auditAction: a.action,
        skuCode,
        productName: null,
        brand: null,
        locationCode: null,
        quantity: meta.newQuantity ?? meta.quantity ?? null,
        // An audit entry records a DECISION. Whatever stock moved with it is
        // its own ledger row; claiming it here would count the units twice.
        affectsStock: false,
        balanceKind: null,
        previousStock: null,
        updatedStock: null,
        referenceType: meta.orderId ? 'booking' : (meta.reservationId ? 'reservation' : 'system'),
        referenceLabel: meta.orderId ? 'Booking' : (meta.reservationId ? 'Indent' : 'Audit'),
        referenceNumber: meta.orderId || meta.indentNumber || meta.reservationId || null,
        batchId: meta.batchId || null,
        at: a.createdAt,
        postedAt: a.createdAt,
        backdated: false,
        actor: { name: a.userName || a.user?.name || 'System', type: a.user ? 'user' : 'system' },
        reasonCode: null,
        remarks: a.remarks || null,
        status: meta.newStatus || null,
        trigger: a.method === 'SYSTEM' || !a.user ? 'automatic' : 'manual',
        // The point of this source: the values AS THEY WERE.
        derivedFrom: "audit-log",
        details: detailsOf({
          requestedQty: meta.addedQuantity ?? null,
          confirmedQty: null,
          pendingQty: null,
          bookingId: meta.orderId || null,
          indentNumber: meta.indentNumber || null,
          poNumber: meta.poNumber || null,
          reservationId: meta.reservationId || null,
          statusFrom: meta.previousStatus ?? (meta.previousQuantity !== undefined ? String(meta.previousQuantity) : null),
          statusTo: meta.newStatus ?? (meta.newQuantity !== undefined ? String(meta.newQuantity) : null),
          sourceModule: spec.module,
        }),
      };
    }),
    total,
  };
};

/**
 * Oversold exceptions, which are a SKU-level condition in their own right.
 *
 * Not a stock movement and not a booking — stock has been promised that does
 * not exist, and somebody has to decide what to do about it. It belongs on
 * the SKU's own history because that is where the question gets asked.
 */
const oversoldEvents = async ({ skuCode, from, to, take, activityType }) => {
  if (activityType && activityType !== 'OVERSOLD_EXCEPTION') return { records: [], total: 0 };
  if (!skuCode) return { records: [], total: 0 };

  const { default: OversoldException } = await import('../../models/OversoldException.js');
  const filter = { skuCode };
  if (from || to) {
    filter.raisedAt = {};
    if (from) filter.raisedAt.$gte = from;
    if (to) filter.raisedAt.$lte = to;
  }
  const [rows, total] = await Promise.all([
    OversoldException.find(filter).sort({ raisedAt: -1 }).limit(Math.max(take, 1)).lean(),
    OversoldException.countDocuments(filter),
  ]);

  return {
    records: rows.map((e) => ({
      id: `OVS-${e._id}`,
      source: 'exception',
      activityType: 'OVERSOLD_EXCEPTION',
      movementType: null,
      label: 'Oversold Exception',
      direction: DIRECTIONS.NONE,
      description: `${units(e.shortfall)} promised but absent — on hand ${e.onHand}, reserved ${e.reserved}`,
      action: e.status === 'Resolved' ? 'Oversold exception resolved' : 'Oversold exception raised',
      skuCode: e.skuCode,
      productName: null,
      brand: e.brand,
      locationCode: e.locationCode || null,
      quantity: e.shortfall,
      affectsStock: false,
      balanceKind: null,
      previousStock: null,
      updatedStock: null,
      referenceType: 'system',
      referenceLabel: 'Exception',
      referenceNumber: e.countId || e.transactionId || null,
      batchId: null,
      at: e.raisedAt || e.createdAt,
      postedAt: e.createdAt,
      backdated: false,
      actor: { name: 'System', type: 'system' },
      reasonCode: e.source ? String(e.source).toUpperCase() : null,
      remarks: e.resolutionNote || null,
      status: e.status,
      trigger: 'system',
      details: detailsOf({
        requestedQty: e.reserved,
        confirmedQty: e.onHand,
        pendingQty: e.shortfall,
        bookingId: (e.affectedBookings || []).map((b) => b.orderId).join(", ") || null,
        statusTo: e.status,
        sourceModule: 'Oversold exceptions',
      }),
    })),
    total,
  };
};

/**
 * Price-schedule changes, from models/SkuPriceChange.js.
 *
 * THE ONE SOURCE ON THIS SCREEN THAT IS NOT DERIVED, and the model file says
 * why at length: `Product.prices` is overwritten in place, so the previous
 * figure stops existing the instant a price changes. There is nothing to
 * reconstruct it from. A stored row is the only way to answer "what was it
 * before", which is half of what the brief asked this log to record.
 *
 * GATED, AND GATED HERE RATHER THAN ON THE SCREEN. The Activity Log's routes
 * are behind VIEW_STOCK_LEDGER, which the warehouse holds and which says
 * nothing about prices — §20 is explicit that the warehouse must not see them.
 * So the caller passes `canSeePricing` (view_pricing or manage_pricing) and
 * without it this source contributes nothing: no rows, and nothing added to
 * the total. Filtering in the renderer instead would have put the amounts in
 * the JSON of every reader who opened the page.
 *
 * Unlike the audit and exception sources, this one answers the CROSS-SKU feed
 * too: a price row carries its own skuCode and brand, so it can be brand-fenced
 * directly instead of being attributed from prose.
 */
const pricingEvents = async ({
  skuCode, skuCodes = null, brands, from, to, take, activityType, canSeePricing,
}) => {
  if (!canSeePricing) return { records: [], total: 0 };
  if (activityType && activityType !== 'PRICE_UPDATED') return { records: [], total: 0 };

  const [{ default: SkuPriceChange }, { labelForPriceType, formatRupees }] = await Promise.all([
    import('../../models/SkuPriceChange.js'),
    import('../../config/pricing.js'),
  ]);

  const filter = {};
  if (skuCode) filter.skuCode = skuCode;
  else if (skuCodes) filter.skuCode = { $in: skuCodes };
  // The brand fence is the same one every other source gets. A row names its
  // own brand, so there is no product lookup to do.
  if (Array.isArray(brands) && brands.length) filter.brand = { $in: brands };
  if (from || to) {
    filter.createdAt = {};
    if (from) filter.createdAt.$gte = from;
    if (to) filter.createdAt.$lte = to;
  }

  const [rows, total] = await Promise.all([
    SkuPriceChange.find(filter).sort({ createdAt: -1, _id: -1 }).limit(Math.max(take, 1)).lean(),
    SkuPriceChange.countDocuments(filter),
  ]);

  /**
   * The sentence, written here so the Stock Ledger and the Activity Log say the
   * same thing — the same rule every other source on this screen follows.
   *
   * ADDED / REMOVED / CHANGED are three different events and are worded as
   * three, because null is not zero: a tier going from no price to ₹250 is a
   * price being put on file, and one going the other way is the picklist being
   * told to stop quoting this line. Rendering either as "₹0.00 → ₹250.00"
   * would invent a figure that was never on file.
   */
  const describe = (c) => {
    const tier = labelForPriceType(c.tier) || c.tier;
    const before = formatRupees(c.previousPrice);
    const after = formatRupees(c.newPrice);
    if (c.previousPrice === null && after) return `${tier} price set to ${after} (none on file before)`;
    if (c.newPrice === null && before) return `${tier} price removed (was ${before})`;
    return `${tier} price ${before ?? 'no price'} → ${after ?? 'no price'}`;
  };

  return {
    records: rows.map((c) => ({
      id: `PRC-${c._id}`,
      source: 'pricing',
      activityType: 'PRICE_UPDATED',
      movementType: null,
      label: ACTIVITY_LABELS.PRICE_UPDATE,
      // Nothing moved and nothing was allocated. `none` is the honest answer
      // and keeps the sign rule intact — see utils/stockActivity.js.
      direction: DIRECTIONS.NONE,
      description: describe(c),
      action: 'Price updated',
      skuCode: c.skuCode,
      productName: null,
      brand: c.brand,
      locationCode: null,
      // A price is not a quantity. Leaving this null is what makes the screen
      // print an em dash rather than a number in the Quantity column.
      quantity: null,
      affectsStock: false,
      balanceKind: null,
      previousStock: null,
      updatedStock: null,
      referenceType: 'system',
      referenceLabel: c.jobId ? 'Import' : 'Pricing',
      referenceNumber: c.jobId || null,
      batchId: null,
      at: c.createdAt,
      postedAt: c.createdAt,
      backdated: false,
      // The snapshot taken when the price was changed, not a populate: a
      // renamed or archived user must not turn an attributed change anonymous.
      actor: { name: c.userName || 'System', type: c.user ? 'user' : 'system' },
      reasonCode: null,
      remarks: null,
      status: null,
      trigger: c.source === 'sku-pricing-import' ? 'import' : 'manual',
      derivedFrom: 'price-history',
      details: detailsOf({
        actorRole: c.userRole || null,
        priceTier: labelForPriceType(c.tier) || c.tier,
        previousPrice: c.previousPrice,
        updatedPrice: c.newPrice,
        sourceModule: c.source === 'sku-pricing-import' ? 'SKU Pricing import' : 'Inventory Master',
      }),
    })),
    total,
  };
};
/**
 * The feed's order: newest first, and TOTAL.
 *
 * Sorting on `at` alone is not an ordering when two records share a timestamp,
 * and they share one constantly — a booking confirmation writes its RESERVE
 * movement, its booking event and its indent reservation inside the same
 * millisecond, and a bulk import posts hundreds of movements on one
 * `effectiveDate`. `Array.prototype.sort` is stable, so ties used to fall back
 * to the order the five sources happened to be concatenated in (ledger, then
 * indent, then booking, then audit, then exception). That is not chronological,
 * and worse, it is not STABLE ACROSS PAGES: each source is fetched with its own
 * `skip + limit` window, so which tied rows are present changes from page to
 * page and a record could appear on two pages or on none.
 *
 * So ties are broken on facts the records actually carry:
 *   1. `postedAt` — when the row was RECORDED, as against the date it is filed
 *      under. A backdated receipt and the adjustment that corrected it share an
 *      effective date; the one entered later belongs above.
 *   2. `id` — the transaction id, reservation id or synthetic event key. Unique
 *      and immutable on every record from every source, so the order it imposes
 *      is the same on every request.
 *
 * DESCENDING, and that is no longer arbitrary. Transaction ids are allocated
 * in sequence as a batch is posted, so within one batch a higher id is the
 * LATER movement — consumeStock posts its RELEASE and then its ISSUE on a
 * single effectiveDate, and the two are distinguishable only by id. Sorted
 * ascending, a "newest first" feed put the release above the issue that
 * followed it, and the availability trail (utils/stockTrail.js, which walks
 * `transactionId: -1`) disagreed with the screen about which row came last.
 * That mismatch is what made a PO raise's parent row report +5 instead of the
 * nothing that actually happened to availability. One direction, both places.
 */
export const byNewestFirst = (a, b) => {
  const at = new Date(b.at).getTime() - new Date(a.at).getTime();
  if (at) return at;
  const posted = (b.postedAt ? new Date(b.postedAt).getTime() : 0)
    - (a.postedAt ? new Date(a.postedAt).getTime() : 0);
  if (posted) return posted;
  return String(b.id ?? '').localeCompare(String(a.id ?? ''));
};

// ─── The merged feed ─────────────────────────────────────────────────────────
/**
 * Build the activity feed.
 *
 * MERGING TWO SOURCES UNDER PAGINATION. The two collections cannot be joined,
 * so each is asked for the first `skip + limit` rows in date order and the
 * merged result is sliced. That is exact — the nth row overall cannot come from
 * deeper than position n in either source — and both queries are served by an
 * index. Depth is bounded by the `limit` cap in the controller.
 *
 * @param {object}   q
 * @param {string}   [q.skuCode]      one SKU, or every SKU the user may see
 * @param {string[]} q.brands         the user's brand scope — never optional
 * @param {string}   [q.activityType]
 * @param {Date}     [q.from] [q.to]
 * @param {number}   [q.page=1] [q.limit=20]
 */
/**
 * @param {string}   [q.reference]  a booking, indent, PO or reservation id
 * @param {string}   [q.customerId] whose activity to show
 * @param {string}   [q.userId]     who performed it
 *
 * The three filters above are pushed into each SOURCE query rather than
 * applied to the merged page. Filtering after the merge would make `total`
 * the count of what survived in one window rather than the count of what
 * matches, and the last page would come back empty.
 */
/**
 * AVAILABLE STOCK, before and after, on every row.
 *
 * This is the column the brief asked for and the one the log never had. A
 * PHYSICAL movement carries on-hand before/after and an ALLOCATION movement
 * carries booked before/after (models/StockMovement.js), so the old
 * "Before -> After" column meant a different thing on consecutive rows and a
 * Sales user could not read availability off the screen at all.
 *
 * The figures come from utils/stockTrail.js, which reconstructs the position
 * at each point by walking the ledger back from the product document. That
 * anchoring is what makes the newest row agree, to the unit, with the
 * Catalogue and with what a booking will actually be granted.
 *
 * WHAT A ROW THAT MOVED NO STOCK GETS. The same pair, both sides equal, and a
 * change of zero. Not null, and not blank: "available stock was 59 and is
 * still 59" is the answer a person needs on a PO Raise row, and it is the
 * sentence that ends the double-deduction reading for good. Null is reserved
 * for genuinely unknown -- a row older than the trail could reach, or one whose
 * reconstructed position is provably corrupt.
 */
/**
 * HOW FAR A ROW'S STOCK FIGURES CAN BE TRUSTED, said in one word.
 *
 * Every availability figure on this screen is currently RECONSTRUCTED: the
 * ledger stores on-hand and booked balances, never "available", so the three
 * columns are recovered by walking utils/stockTrail.js backwards from the
 * product document. That is exact where the ledger is complete and silently
 * approximate where it is not, and until now the screen made no distinction -
 * a figure replayed across a hole looked identical to one replayed across a
 * complete history.
 *
 *   verified       the figures were captured WITH the mutation that made them
 *                  true. Nothing produces these yet; the field exists so that
 *                  when the outbox starts carrying availableBefore/After the
 *                  screen can tell the two apart without another migration.
 *   reconstructed  replayed from a history with no measured hole before it.
 *   unverified     replayed across, or near, something the audit could not
 *                  establish - a broken invariant, an ambiguous correlation.
 *                  The figures are withheld rather than printed.
 *   not_recorded   the transaction demonstrably moved stock and the ledger has
 *                  no entry for it.
 *   no_change      the transaction genuinely did not change availability.
 *
 * WHY A ZERO RESIDUAL IS NOT PROMOTED TO 'verified'. A SKU whose replay lands
 * exactly on its product document may still be missing movements, because a
 * missing deduction and a missing release of the same size cancel out. On this
 * deployment that is not theoretical: 239 booking+SKU pairs carry RESERVE and
 * RELEASE postings that do not net to zero, so offsetting gaps demonstrably
 * exist. Reconciling proves the ENDS agree; it proves nothing about the middle.
 */
export const RELIABILITY = Object.freeze({
  VERIFIED: 'verified',
  RECONSTRUCTED: 'reconstructed',
  UNVERIFIED: 'unverified',
  NOT_RECORDED: 'not_recorded',
  NO_CHANGE: 'no_change',
});

/**
 * @param {object}  a            the availability object being classified
 * @param {boolean} hasMovements whether the ledger backs this row
 * @param {boolean} [ambiguous]  the correlation could not be established
 */
export const classifyReliability = (a, hasMovements, ambiguous = false) => {
  if (a?.unrecorded) return RELIABILITY.NOT_RECORDED;
  if (!a?.known) return RELIABILITY.UNVERIFIED;
  if (ambiguous) return RELIABILITY.UNVERIFIED;
  if (!hasMovements) return RELIABILITY.NO_CHANGE;
  // `sourced: 'stored'` is set only when the figures came off the movement
  // itself rather than off a replay. Nothing writes it yet - see the note above.
  return a.sourced === 'stored' ? RELIABILITY.VERIFIED : RELIABILITY.RECONSTRUCTED;
};

const availabilityOf = (record, trail) => {
  const unknown = {
    previousAvailable: null, updatedAvailable: null, availableChange: null,
    previousPhysical: null, updatedPhysical: null,
    previousReserved: null, updatedReserved: null,
    previousIndent: null, updatedIndent: null,
    known: false,
    // Set by spanOf for a grouped parent; false on an individual record, which
    // cannot know whether its transaction as a whole was recorded.
    unrecorded: false,
    reliability: RELIABILITY.UNVERIFIED,
    positionAt: null,
  };
  if (!trail || !record.at) return unknown;

  // Older than the point at which the reconstructed history stops being
  // possible (a negative on-hand partway back means the ledger has a hole).
  // Reported as unknown rather than printed, because a confident wrong number
  // is worse on this screen than an honest dash.
  // AT the breaking point as well as before it. `unreliableBefore` is stamped
  // with the instant of the movement whose own "before" figure came out
  // impossible, so that movement is the first row that cannot be trusted --
  // not the last one that can. A strict `<` printed it anyway, which is the
  // single row a reader would most likely act on.
  const broke = trail.reconciliation?.unreliableBefore;
  if (broke && new Date(record.at).getTime() <= broke) return unknown;

  if (record.source === 'ledger') {
    const pair = trail.forTransaction(record.id);
    if (!pair) return unknown;
    return {
      previousAvailable: pair.before.available,
      updatedAvailable: pair.after.available,
      availableChange: pair.after.available - pair.before.available,
      previousPhysical: pair.before.onHand,
      updatedPhysical: pair.after.onHand,
      previousReserved: pair.before.reserved,
      updatedReserved: pair.after.reserved,
      previousIndent: pair.indentBefore ?? null,
      updatedIndent: pair.indentAfter ?? null,
      known: true,
      reliability: RELIABILITY.RECONSTRUCTED,
    };
  }

  const state = trail.at(record.at);
  if (!state) return unknown;
  return {
    previousAvailable: state.available,
    updatedAvailable: state.available,
    availableChange: 0,
    previousPhysical: state.onHand,
    updatedPhysical: state.onHand,
    previousReserved: state.reserved,
    updatedReserved: state.reserved,
    previousIndent: state.pendingIndent ?? null,
    updatedIndent: state.pendingIndent ?? null,
    known: true,
    // A business event read at a position, not a movement: nothing changed
    // here, and the position itself is a replayed figure.
    reliability: RELIABILITY.NO_CHANGE,
  };
};

/**
 * The availability span of a whole business transaction.
 *
 * A PO raise is three rows whose individual availability changes are +5, -5 and
 * 0; the TRANSACTION changed availability by nothing at all. The parent row has
 * to say the second thing, because the first is what made the screen look like
 * it was deducting stock twice.
 *
 * Read off the ends: the oldest member's "before" and the newest member's
 * "after". Summing the members' changes would give the same answer on a healthy
 * group and a wrong one on a group with an unknown member, so the ends it is.
 */
const spanOf = (members) => {
  /**
   * THE SPAN IS READ OFF THE GROUP'S OWN STOCK MOVEMENTS, AND NOTHING ELSE.
   *
   * A transaction's members do not all sit together in time. A booking's
   * INDENT_RAISED row is dated by the reservation's last write, which moves
   * forward every time the indent is touched — so a booking confirmed on
   * Monday can own a row dated Friday, with two unrelated stock arrivals in
   * between. Taking the span from the group's outermost members then reports
   * the booking as "20 -> 15" because that is where availability happened to
   * be on Friday, when what the booking actually did was take availability
   * from 5 to 0 on Monday.
   *
   * Ledger movements cannot scatter like that: they are posted together, in
   * one batch, at one instant, and they are the only members that changed
   * anything. So they define both ends. Business events, audit entries and
   * indent rows contribute commentary and a change of zero.
   *
   * A group with NO movements — a status change, a bare audit entry — is
   * reported at the position that was current when it happened, with a change
   * of zero. That is the honest answer and it is also the useful one: it is
   * what makes a dispatch row say "available stock: 59, unchanged" rather
   * than leaving a person to wonder whether it took something.
   */
  const moved = members.filter((m) => m.source === 'ledger' && m.availability?.known);

  if (moved.length === 0) {
    /**
     * NOTHING HAPPENED, OR NOTHING WAS RECORDED? The two look identical here
     * and must not read identically on screen.
     *
     * A status change moved no stock, and "No change" is the truth. A booking
     * cancellation with no RELEASE movement behind it DID move stock — the
     * units went back, the product document says so, and the row's own words
     * say so — and the ledger simply has no entry for it. On this deployment
     * that is not hypothetical: 14 lines across 8 expired bookings released
     * 471 units with no movement recorded, because the old dual-write breaker
     * dropped the postings (see utils/dualWrite.js, and
     * scripts/audit-expired-bookings.js which measures it).
     *
     * So a stock-bearing stage with no movement is reported as UNRECORDED.
     * The screen prints "Not recorded" rather than "No change", and the detail
     * panel explains that inventory is correct and the history is not. Nothing
     * is invented: no quantity is attributed and no before/after is guessed.
     */
    // Only a transaction that SAYS stock moved can be contradicted by the
    // ledger having no record of it. An indent, a dispatch or a booking that
    // confirmed nothing from stock makes no such claim, so its empty group is
    // simply a transaction that moved nothing — "No change" is the truth for
    // those, and flagging them would invent a problem on every partially
    // filled booking in the system.
    const unrecorded = members.some(claimsStockMovement);
    const known = members.find((m) => m.availability?.known);
    if (!known) {
      const base = members[0]?.availability ?? {};
      return {
        ...base,
        unrecorded,
        // Nothing in the group has a position at all: either the whole group
        // sits before the point the replay stops being possible, or the
        // transaction moved stock nobody recorded. Both are "we cannot say".
        reliability: unrecorded ? RELIABILITY.NOT_RECORDED : RELIABILITY.UNVERIFIED,
      };
    }
    const a = known.availability;
    return {
      // On an unrecorded movement these are the position AROUND the gap, not
      // either side of a change — so they are withheld rather than printed as
      // a before/after pair that would read as "nothing moved".
      previousAvailable: unrecorded ? null : a.previousAvailable,
      updatedAvailable: unrecorded ? null : a.previousAvailable,
      availableChange: unrecorded ? null : 0,
      previousPhysical: unrecorded ? null : a.previousPhysical,
      updatedPhysical: unrecorded ? null : a.previousPhysical,
      previousReserved: unrecorded ? null : a.previousReserved,
      updatedReserved: unrecorded ? null : a.previousReserved,
      previousIndent: unrecorded ? null : a.previousIndent,
      updatedIndent: unrecorded ? null : a.updatedIndent,
      known: !unrecorded,
      /**
       * True when this transaction moved stock and the ledger has no record of
       * it. Distinct from `known: false`, which means "too far back to
       * reconstruct": this one means "it definitely happened, we cannot show
       * the figures", and the two deserve different sentences.
       */
      unrecorded,
      /*
       * Nothing in this group moved stock. Either that is the truth of it - a
       * status change, a price edit - or a movement is missing. The two are
       * already distinguished above; this names them in the one word the
       * screen renders.
       */
      reliability: unrecorded ? RELIABILITY.NOT_RECORDED : RELIABILITY.NO_CHANGE,
      // The position as it stood when this happened, for context. Labelled as
      // the position AT the event rather than as a before/after pair.
      positionAt: unrecorded
        ? {
          available: a.previousAvailable,
          physical: a.previousPhysical,
          reserved: a.previousReserved,
        }
        : null,
    };
  }

  /**
   * The net change is SUMMED, not taken from the ends.
   *
   * Ends alone would be right only if the movements were listed in exact
   * chain order. They are listed in FEED order, which agrees — both sort by
   * effectiveDate then transaction id, descending (byNewestFirst and
   * utils/stockTrail.js) — but summing does not DEPEND on that agreement
   * holding, and the one property a reader checks with their eyes is
   * 'previous + change === updated'. Summing guarantees it.
   *
   * 'moved' is newest-first, so [0] is the end of the chain.
   */
  const delta = (field) => moved.reduce(
    (n, m) => n + ((m.availability['updated' + field] ?? 0) - (m.availability['previous' + field] ?? 0)), 0,
  );
  const changeAvailable = moved.reduce((n, m) => n + (m.availability.availableChange ?? 0), 0);
  const changePhysical = delta('Physical');
  const changeReserved = delta('Reserved');

  const newest = moved[0].availability;
  const oldest = moved[moved.length - 1].availability;

  return {
    previousAvailable: newest.updatedAvailable - changeAvailable,
    updatedAvailable: newest.updatedAvailable,
    availableChange: changeAvailable,
    previousPhysical: newest.updatedPhysical - changePhysical,
    updatedPhysical: newest.updatedPhysical,
    previousReserved: newest.updatedReserved - changeReserved,
    updatedReserved: newest.updatedReserved,
    // An indent quantity is not a running delta the ledger carries, so this
    // pair spans the group's ends rather than being summed.
    previousIndent: oldest.previousIndent,
    updatedIndent: newest.updatedIndent,
    known: true,
    unrecorded: false,
    // The ledger backs every figure above, so this is as good as a replayed
    // number gets. It becomes 'verified' once the movements carry their own
    // available-before/after instead of having them recovered.
    reliability: classifyReliability(
      { known: true, unrecorded: false, sourced: newest.sourced }, true,
    ),
    positionAt: null,
  };
};

export const getActivity = async ({
  skuCode = null, brands, activityType = null, from = null, to = null,
  reference = null, customerId = null, userId = null,
  page = 1, limit = 20,
  /**
   * May this reader see price amounts? Default FALSE.
   *
   * Closed by default on purpose. Every call site has to say yes explicitly,
   * so a new caller added later leaks nothing by forgetting to pass it — which
   * is the failure mode that matters, prices being commercially sensitive and
   * this screen being open to the warehouse.
   */
  canSeePricing = false,
  /**
   * Return one row per BUSINESS TRANSACTION, with the rest nested inside it.
   *
   * Off by default, so the Stock Ledger, the export and every existing caller
   * get byte-for-byte what they got before. The Activity Log turns it on.
   */
  group = false,
  /** Free text over SKU code and product name. Resolved to a SKU list. */
  search = null,
  /** Free text over customer name and company. Resolved to customer ids. */
  customerName = null,
} = {}) => {
  if (!Array.isArray(brands) || brands.length === 0) {
    return { records: [], total: 0, page: 1, pages: 1, limit, groups: 0, hasMore: false, trail: null };
  }

  const skip = (page - 1) * limit;
  /**
   * How deep each source is read.
   *
   * Flat mode needs exactly `skip + limit`: the nth row overall cannot come
   * from deeper than position n in any one source. Grouped mode counts
   * PARENTS, and a parent can have several members, so it has to read far
   * enough that the page's groups are whole. Six is comfortably above the
   * largest real transaction -- a partial booking produces at most a booking
   * event, a reserve movement, an indent row, an audit entry and a status
   * event -- and the cap in the controller still bounds the whole thing.
   */
  const GROUP_OVERFETCH = 6;
  const take = group ? (skip + limit) * GROUP_OVERFETCH : skip + limit;

  // Which sources can contribute at all, given the type filter.
  const wantsIndent = !activityType || INDENT_TYPES.includes(activityType);
  const wantsBooking = !activityType || BOOKING_EVENT_TYPES.includes(activityType);
  const wantsLedger = !activityType || Boolean(MOVEMENTS_FOR_TYPE[activityType]);

  /**
   * A customer is not written on a stock movement — only on the booking the
   * movement belongs to. So "show me this customer" becomes "show me these
   * booking and reservation ids", resolved once and pushed into each source.
   */
  /**
   * FREE TEXT, RESOLVED TO IDS BEFORE ANY SOURCE IS QUERIED.
   *
   * Six collections contribute to this feed and only two of them carry a
   * product name or a customer name at all. Matching the text in each source
   * separately would mean a SKU found by name in the ledger and missed in the
   * audit log -- a filter that returns a different subset of the truth
   * depending on which collection a row happens to live in. Resolving once,
   * here, into a set of SKU codes and a set of customer ids, gives every
   * source the same fence.
   */
  let searchSkus = null;
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    const hits = await Product.find(
      { brand: { $in: brands }, $or: [{ skuCode: rx }, { description: rx }] },
      'skuCode',
    ).limit(SEARCH_FANOUT).lean();
    searchSkus = hits.map((h) => h.skuCode);
    // A search that matched nothing must return nothing, not everything.
    if (searchSkus.length === 0) {
      return { records: [], total: 0, page, pages: 1, limit, groups: 0, hasMore: false, trail: null };
    }
  }

  let customerIds = customerId ? [customerId] : null;
  if (customerName) {
    const rx = new RegExp(escapeRegex(customerName), 'i');
    const hits = await User.find(
      { $or: [{ user: rx }, { company: rx }, { email: rx }] },
      '_id',
    ).limit(SEARCH_FANOUT).lean();
    const found = hits.map((h) => String(h._id));
    customerIds = customerIds ? customerIds.filter((id) => found.includes(String(id))) : found;
    if (customerIds.length === 0) {
      return { records: [], total: 0, page, pages: 1, limit, groups: 0, hasMore: false, trail: null };
    }
  }

  /**
   * A PO NUMBER IS NOT WRITTEN ON A STOCK MOVEMENT.
   *
   * A movement's `referenceId` is the booking id; the PO number lives on the
   * order line. So filtering the feed by a PO used to return the booking events
   * and silently omit every movement the PO actually caused -- the one search a
   * desk runs most often, answered with half the rows. The reference is
   * resolved to the set of booking ids it names BEFORE any source is queried,
   * exactly as the customer filter is, and the whole feed is then fenced on
   * that set.
   */
  let referenceIds = null;
  if (reference) {
    const rx = new RegExp(escapeRegex(reference), 'i');
    const { default: OrderModel } = await import('../../models/Order.js');
    const [byOrder, byIndent] = await Promise.all([
      OrderModel.distinct('orderId', { $or: [{ orderId: rx }, { poNumber: rx }] }),
      Reservation.distinct('indentNumber', { $or: [{ indentNumber: rx }, { poNumber: rx }] }),
    ]);
    // An indent number shares its booking's sequence (PI-x <-> BO-x), so a
    // person who pasted an indent number gets the booking's movements too.
    const fromIndents = byIndent.filter(Boolean).map((i) => String(i).replace(/^PI-/, 'BO-'));
    /**
     * Capped for the same reason the text filters are: a one-character
     * reference matches every booking ever raised, and an `$in` holding the
     * whole collection is a slow query wearing a filter's clothes. The cap is
     * generous enough that no real reference — even a partial PO number — comes
     * close to it.
     */
    referenceIds = [...new Set([reference, ...byOrder, ...fromIndents])].slice(0, SEARCH_FANOUT);
  }

  let customerRefs = null;
  if (customerIds) {
    const [orderIds, reservationIds] = await Promise.all([
      (await import('../../models/Order.js')).default.distinct('orderId', { user: { $in: customerIds } }),
      Reservation.distinct('reservationId', { customerId: { $in: customerIds } }),
    ]);
    customerRefs = { orderIds, reservationIds };
  }

  const dateRange = {};
  if (from) dateRange.$gte = from;
  if (to) dateRange.$lte = to;
  const hasRange = Object.keys(dateRange).length > 0;

  // ── Ledger side ──
  const movementFilter = { brand: { $in: brands } };
  if (skuCode) movementFilter.skuCode = skuCode;
  else if (searchSkus) movementFilter.skuCode = { $in: searchSkus };
  if (referenceIds) movementFilter.referenceId = { $in: referenceIds };
  if (userId) movementFilter.user = userId;
  // BOTH fences, not the later one overwriting the earlier: a reference filter
  // and a customer filter together used to drop the reference silently and
  // return the customer's whole history, which is a filter lying about what it
  // did. Intersected, so each narrows the other.
  if (customerRefs) {
    movementFilter.referenceId = referenceIds
      ? { $in: referenceIds.filter((id) => customerRefs.orderIds.includes(id)) }
      : { $in: customerRefs.orderIds };
  }
  if (hasRange) movementFilter.effectiveDate = dateRange;
  if (activityType && MOVEMENTS_FOR_TYPE[activityType]) {
    movementFilter.movementType = { $in: MOVEMENTS_FOR_TYPE[activityType] };
  }

  const [movements, movementTotal] = wantsLedger
    ? await Promise.all([
      StockMovement.find(movementFilter)
        .sort({ effectiveDate: -1, transactionId: -1 })
        .limit(take)
        .populate('user', 'name user email')
        .lean(),
      StockMovement.countDocuments(movementFilter),
    ])
    : [[], 0];

  // ── Indent side ──
  // Reservations carry no brand, so the SKU set is the brand fence: when no SKU
  // was named, only reservations for SKUs in the user's brands may appear.
  let reservations = [];
  let reservationTotal = 0;
  if (wantsIndent) {
    const reservationFilter = activityType
      ? { ...RESERVATION_MATCH[activityType] }
      // No filter means BOTH kinds, and only those two. A reservation that is
      // neither — a plain Confirmed one — is already in the ledger as a RESERVE
      // movement, and listing it here as well showed one booking twice.
      : {
        $or: [
          RESERVATION_MATCH.INDENT_RAISED,
          RESERVATION_MATCH.BOOKING_PENDING,
          RESERVATION_MATCH.SELECTION_CLOSED,
        ],
      };

    if (skuCode) reservationFilter.skuCode = skuCode;
    else if (searchSkus) reservationFilter.skuCode = { $in: searchSkus };
    if (reference) {
      const rx = new RegExp(escapeRegex(reference), 'i');
      reservationFilter.$and = [
        ...(reservationFilter.$and || []),
        { $or: [{ indentNumber: rx }, { reservationId: rx }, { poNumber: rx }] },
      ];
    }
    if (userId) reservationFilter.reservedBy = userId;
    if (customerIds) reservationFilter.customerId = { $in: customerIds };

    let fenced = true;
    // The brand fence is only needed when no SKU set has already been named --
    // `searchSkus` came out of a brand-scoped product query, so it is already
    // one.
    if (!skuCode && !searchSkus) {
      // A user with every brand needs no fence, which is the common case; one
      // with a subset pays a single projection query over the product master.
      const visible = await Product.find({ brand: { $in: brands } }, 'skuCode').lean();
      if (visible.length === 0) fenced = false;
      else reservationFilter.skuCode = { $in: visible.map((p) => p.skuCode) };
    }

    if (fenced) {
      /**
       * Sorting and date-filtering on the date the ROW ACTUALLY SHOWS.
       *
       * An aggregation rather than find(), because that date is a fallback
       * chain (confirmedAt, else the last write, else the booking date) and no
       * find() filter can express it. Matching on `$or` over the four fields
       * instead and re-checking in JavaScript was close, but it made the total
       * count rows the page then dropped — which is how a date-filtered view
       * ends on an empty last page.
       */
      const at = {
        $cond: [
          { $ne: [{ $ifNull: ['$indentNumber', null] }, null] },
          { $ifNull: ['$confirmedAt', { $ifNull: ['$updatedAt', { $ifNull: ['$reservationDate', '$createdAt'] }] }] },
          { $ifNull: ['$reservationDate', '$createdAt'] },
        ],
      };
      const pipeline = [{ $match: reservationFilter }, { $addFields: { _at: at } }];
      if (hasRange) pipeline.push({ $match: { _at: dateRange } });

      [reservations, reservationTotal] = await Promise.all([
        Reservation.aggregate([...pipeline, { $sort: { _at: -1, _id: -1 } }, { $limit: take }]),
        Reservation.aggregate([...pipeline, { $count: 'n' }]).then((r) => r[0]?.n ?? 0),
      ]);
    }
  }

  // ── Audit + exception + pricing sides ──
  const [audit, oversold, pricing] = await Promise.all([
    auditEvents({ skuCode, from, to, take, activityType }),
    oversoldEvents({ skuCode, from, to, take, activityType }),
    pricingEvents({
      skuCode: skuCode || null, skuCodes: searchSkus,
      brands, from, to, take, activityType, canSeePricing,
    }),
  ]);

  // ── Booking side ──
  const booking = wantsBooking
    ? await bookingEvents({
      skuCode, skuCodes: searchSkus, brands, from, to, take,
      activityType, reference, customerIds, userId,
    })
    : { records: [], total: 0 };

  // ── Shape every side ──
  const skus = [...new Set([
    ...movements.map((m) => m.skuCode),
    ...reservations.map((r) => r.skuCode),
  ])];
  const [names, workflows, actors] = await Promise.all([
    productNames(skus),
    batchWorkflows(movements.map((m) => m.batchId)),
    userNames(reservations.map((r) => r.reservedBy)),
  ]);

  // The customer a booking-referenced movement belongs to, looked up once for
  // the page. A movement with no booking reference simply has none.
  const bookingRefs = [...new Set(movements
    .filter((m) => ['booking', 'order'].includes(m.referenceType))
    .map((m) => m.referenceId).filter(Boolean))];
  const partyByBooking = await bookingParties(bookingRefs);

  const ledgerRecords = movements.map((m) => describeMovement(m, {
    workflowType: workflows.get(m.batchId) || null,
    productName: names.get(m.skuCode)?.name || null,
    customerName: partyByBooking.get(m.referenceId)?.customer || null,
    company: partyByBooking.get(m.referenceId)?.company || null,
  }));

  const indentRecords = reservations
    .map((r) => describeReservation(r, {
      productName: names.get(r.skuCode)?.name || null,
      brand: names.get(r.skuCode)?.brand || null,
      actorName: actors.get(String(r.reservedBy)) || null,
    }));
  // No post-filtering: RESERVATION_MATCH and `describeReservation` split the
  // two kinds on the same condition, and the aggregation above already sorted
  // and date-filtered on the date each row shows. Anything re-checked here
  // would be a row the count had already included.

  const all = [...ledgerRecords, ...indentRecords, ...booking.records,
    ...audit.records, ...oversold.records, ...pricing.records]
    .sort(byNewestFirst);

  const total = movementTotal + reservationTotal + booking.total
    + audit.total + oversold.total + pricing.total;

  /**
   * THE AVAILABILITY TRAIL, built once per request and only for one SKU.
   *
   * The cross-SKU feed deliberately gets none: a mixed page would need one
   * ledger walk per SKU on it, which is a dozen scans for a screen whose rows
   * are about different items anyway. Those rows come back with null
   * availability and the screen prints a dash -- the honest answer -- and
   * choosing a SKU gives the real figures.
   */
  const trail = skuCode ? await buildStockTrail(skuCode, brands) : EMPTY_TRAIL;

  const withAvailability = (rows) => rows.map((r) => ({ ...r, availability: availabilityOf(r, trail) }));

  // ── Flat mode: the contract every existing caller already reads ──────────
  if (!group) {
    return {
      records: withAvailability(all.slice(skip, skip + limit)),
      total,
      page,
      pages: Math.ceil(total / limit) || 1,
      limit,
      trail: trailReport(trail),
    };
  }

  /**
   * ── Grouped mode: one row per business transaction ──────────────────────
   *
   * NOTHING IS DROPPED. Every record still travels in the response; the
   * children simply ride inside their parent's `related` array instead of
   * beside it. That is the difference between correlating a history and
   * censoring one, and the brief is explicit about which of the two is wanted.
   *
   * `limit` counts PARENTS here, not records, because that is what a person
   * means by "show me the last 40 activities" -- forty things that happened,
   * not forty rows of bookkeeping about eight of them.
   */
  const correlated = correlate(withAvailability(all), workflows);

  const members = new Map();
  for (const r of correlated) {
    const key = r.correlation.key;
    if (!members.has(key)) members.set(key, []);
    members.get(key).push(r);
  }

  /**
   * A TRANSACTION TAKES ITS PLACE IN THE TIMELINE FROM WHERE IT MOVED STOCK.
   *
   * A business event and the movement it caused do not always share an instant.
   * An order line carries the moment the customer placed it; the movement
   * carries the moment the stock actually shifted, and the two can be days
   * apart — a booking whose ledger posting was delayed by the outbox, a
   * backdated receipt, a movement written by a backfill long after the fact.
   *
   * Ordered on the PARENT's own timestamp, such a group lands somewhere the
   * availability column cannot explain: the row says 30 -> 18 while the rows
   * printed above and below it are still at 30, because the units did not
   * actually move until later. The column stops reading down, which is the one
   * thing it exists to do.
   *
   * So a group is POSITIONED by its newest member and LABELLED with its own
   * date. The reader sees "booked on 29 Nov" in the right place in the stock
   * story, and the detail panel carries both instants where they differ.
   */
  const groupAt = (members$) => {
    // The movements, for the same reason spanOf uses them: they are the only
    // members whose instant is pinned to when the stock actually shifted. A
    // group with none is placed by its own newest member, which is the moment
    // the thing it describes happened.
    const pool = members$.filter((m) => m.source === 'ledger');
    const from = pool.length ? pool : members$;
    return from.reduce((newest, m) => (byNewestFirst(m, newest) < 0 ? m : newest), from[0]);
  };

  const parents = correlated
    .filter((r) => r.correlation.role === 'parent')
    .map((parent) => ({ parent, lead: groupAt(members.get(parent.correlation.key) || [parent]) }))
    .sort((a, b) => byNewestFirst(a.lead, b.lead))
    .map((x) => x.parent);

  const pageParents = parents.slice(skip, skip + limit);

  const records = pageParents.map((parent) => {
    const group$ = members.get(parent.correlation.key) || [parent];
    const related = group$.filter((r) => r !== parent);
    const lead = groupAt(group$);
    return {
      ...parent,
      // The transaction's net effect on availability, which is the figure the
      // parent row prints. On a PO raise this is zero even though its two
      // child movements are +5 and -5, and saying so is the whole point.
      availability: spanOf(group$),
      // When the transaction landed in the stock story, where that differs
      // from when the business event itself happened. Null when they agree,
      // so a screen can show the second date only when there is one to show.
      effectAt: lead.at && parent.at && new Date(lead.at).getTime() !== new Date(parent.at).getTime()
        ? lead.at
        : null,
      related,
      relatedCount: related.length,
    };
  });

  /**
   * Whether anything older exists, answered exactly rather than estimated.
   *
   * Grouping makes an exact count of TRANSACTIONS impossible without reading
   * the whole history, so the screen offers "load more" instead of a page
   * count -- which the brief allows, and which cannot drift. This flag is what
   * drives it, and it is never a guess: either more parents were found than
   * the page took, or a source filled its window and may hold more.
   */
  const windowFull = movements.length >= take || reservations.length >= take
    || booking.records.length >= take || audit.records.length >= take
    || oversold.records.length >= take || pricing.records.length >= take;

  return {
    records,
    total,
    groups: parents.length,
    hasMore: parents.length > skip + limit || windowFull,
    page,
    pages: Math.ceil(parents.length / limit) || 1,
    limit,
    trail: trailReport(trail),
  };
};

/**
 * What the screen is allowed to say about how trustworthy its figures are.
 *
 * Carried on every response rather than logged, because the one thing worse
 * than an availability column with a hole in it is an availability column with
 * a hole in it that looks fine.
 */
const trailReport = (trail) => (trail && trail.anchor
  ? {
    available: trail.anchor.available,
    physical: trail.anchor.physical,
    reserved: trail.anchor.reserved,
    pendingIndent: trail.anchor.pendingIndent,
    depth: trail.depth,
    truncated: trail.truncated,
    // Movements made but not yet written to the ledger. A booking taken a
    // moment ago can sit here; the cards already include it, the rows do not
    // yet, and saying so is better than leaving a person to wonder.
    pending: trail.pending ?? 0,
    reconciles: trail.reconciliation.reconciles,
    residual: trail.reconciliation.residual,
    unreliableBefore: trail.reconciliation.unreliableBefore,
    invariantHolds: trail.reconciliation.invariantHolds,
  }
  : null);

// ─── Period summary ──────────────────────────────────────────────────────────
/**
 * Opening stock, what came in, what went out, closing stock — for one SKU.
 *
 * PHYSICAL movements only. Including reservations is what makes a stock summary
 * stop adding up: a booking does not change how much is in the building, so
 * counting it as "out" would leave closing ≠ opening + in − out. The reserved
 * figure is reported alongside, labelled as what it is.
 *
 * Opening is read from the earliest movement's own beforeQuantity rather than
 * recomputed, so it is the figure the ledger recorded at the time. With no
 * movements in the window there is nothing to read, and the current balance is
 * both the opening and the closing.
 */
export const getStockSummary = async (skuCode, brands, { from = null, to = null } = {}) => {
  if (!Array.isArray(brands) || brands.length === 0) return null;

  const filter = {
    skuCode,
    brand: { $in: brands },
    movementClass: MOVEMENT_CLASS.PHYSICAL,
  };
  if (from || to) {
    filter.effectiveDate = {};
    if (from) filter.effectiveDate.$gte = from;
    if (to) filter.effectiveDate.$lte = to;
  }

  const [rows, balance] = await Promise.all([
    StockMovement.find(filter, 'quantity beforeQuantity afterQuantity effectiveDate transactionId')
      .sort({ effectiveDate: 1, transactionId: 1 })
      .lean(),
    getSkuBalance(skuCode, brands),
  ]);

  const onHand = balance?.total?.onHand ?? 0;
  const reserved = balance?.total?.reserved ?? 0;

  if (rows.length === 0) {
    return {
      skuCode,
      openingStock: onHand, stockIn: 0, stockOut: 0, closingStock: onHand,
      netChange: 0, movementCount: 0, reserved, available: balance?.total?.available ?? 0,
      // Says plainly that the figures were read from the balance, not from
      // movements — otherwise "0 in, 0 out" on a stocked SKU looks like a bug.
      derivedFromBalance: true,
    };
  }

  let stockIn = 0;
  let stockOut = 0;
  for (const r of rows) {
    if (r.quantity > 0) stockIn += r.quantity;
    else stockOut += -r.quantity;
  }
  const net = stockIn - stockOut;

  // Fall back to arithmetic only where the ledger row did not carry the figure
  // (beforeQuantity is nullable by design — see models/StockMovement.js).
  const opening = rows[0].beforeQuantity ?? (onHand - net);
  const closing = rows[rows.length - 1].afterQuantity ?? (opening + net);

  return {
    skuCode,
    openingStock: opening,
    stockIn,
    stockOut,
    closingStock: closing,
    netChange: net,
    movementCount: rows.length,
    reserved,
    available: balance?.total?.available ?? null,
    derivedFromBalance: false,
  };
};

export default {
  getActivity, getStockSummary, describeMovement, describeReservation, ACTIVITY_TYPES,
};
