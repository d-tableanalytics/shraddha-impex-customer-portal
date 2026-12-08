/**
 * Which activity rows belong to the SAME business transaction.
 *
 * THE PROBLEM THIS SOLVES
 * -----------------------
 * Raising one PO against one already-reserved booking writes five true
 * records, in four different collections:
 *
 *   PO_RAISED          the order line gained a PO number          (orders)
 *   RELEASE  −5        the booking stopped holding its units      (stockmovements)
 *   ISSUE    −5        five units left the building               (stockmovements)
 *   'PO Generated'     a person pressed the button                (auditlogs)
 *   STATUS_CHANGED     the booking moved stage                    (bookingstatusevents)
 *
 * Every one of them is legitimate and none may be deleted — they are what
 * makes the history auditable. But printed as five sibling rows, with two of
 * them red and carrying a −5, they read as a transaction that deducted stock
 * two or three times. That is the client's "duplicate or confusing entries",
 * and it is a presentation defect, not a data defect: the underlying stock
 * figures were correct the whole time.
 *
 * SO: NOT DEDUPLICATION. Nothing here drops a row. The rows are CORRELATED —
 * one is chosen to speak for the transaction and the rest become its
 * expandable detail. Collapsing them into a single synthesised record would
 * destroy exactly the audit trail the ledger exists to provide; the brief is
 * explicit about that and so is this file.
 *
 * HOW THEY ARE TIED TOGETHER
 * --------------------------
 * By the identifiers the documents already carry — a booking id, an indent
 * number, a PO number, a ledger batch id — plus the STAGE of the booking
 * lifecycle the row belongs to. The stage matters because one booking produces
 * several transactions against the same id over its life: it is confirmed, then
 * amended, then its PO is raised, then it is cancelled. Keyed on the id alone,
 * a booking's whole history would collapse into one row.
 *
 * Nothing new is stored and no workflow gains a line of code. The key is
 * derived on read from fields that are already there, so it is correct for
 * every record ever written, including the ones that predate this file.
 */

/**
 * The stages of a booking's life that produce stock activity.
 *
 * These are the client's words, not the ledger's. `po` is "a PO was raised",
 * whether the stock left through the Sales Desk or through the settlement job;
 * the two workflows differ, what happened to the business does not.
 */
export const STAGES = Object.freeze({
  BOOKING: 'booking',
  PO: 'po',
  AMEND: 'amend',
  CANCEL: 'cancel',
  INDENT: 'indent',
  DISPATCH: 'dispatch',
  STOCK: 'stock',
  PRICE: 'price',
  OTHER: 'other',
});

/** Ledger workflow → the business stage it belongs to. */
const WORKFLOW_STAGE = {
  'booking-confirm': STAGES.BOOKING,
  'order-create': STAGES.BOOKING,
  deduct: STAGES.BOOKING,
  reserve: STAGES.BOOKING,

  'po-raise': STAGES.PO,
  'po-settlement-consume': STAGES.PO,
  consume: STAGES.PO,

  'booking-cancel': STAGES.CANCEL,
  'po-settlement-release': STAGES.CANCEL,
  'po-expiry': STAGES.CANCEL,
  release: STAGES.CANCEL,

  'sales-desk-edit': STAGES.AMEND,
  'adjust-consumed': STAGES.AMEND,

  'indent-allocation': STAGES.INDENT,
  'indent-allocation-rollback': STAGES.INDENT,
  'indent-allocation-cancel': STAGES.INDENT,
  'indent-reassign-release': STAGES.INDENT,
  'indent-auto-book': STAGES.INDENT,
  'indent-auto-book-rollback': STAGES.INDENT,
  'auto-booking-to-allocation': STAGES.INDENT,

  import: STAGES.STOCK,
  'stock-update': STAGES.STOCK,
  'stock-adjustment': STAGES.STOCK,
  'stock-count': STAGES.STOCK,
  'ledger-backfill': STAGES.STOCK,
  'stock-reconciliation': STAGES.STOCK,
  reversal: STAGES.STOCK,
};

/** Audit action → the stage, where the action names one unambiguously. */
const AUDIT_STAGE = {
  'Reservation Confirmed': STAGES.BOOKING,
  'Reservation Created': STAGES.OTHER,
  'Reservation Updated': STAGES.OTHER,
  'Reservation Cancelled': STAGES.OTHER,
  'PO Generated': STAGES.PO,
  'Booking Stock Consumed': STAGES.PO,
  'Booking Cancelled': STAGES.CANCEL,
  'Cancel Booking': STAGES.CANCEL,
  'Booking Auto-Cancelled (No PO)': STAGES.CANCEL,
  'Booking Edited (Sales)': STAGES.AMEND,
  'Booking Priced': STAGES.AMEND,
  'Indent Allocated': STAGES.INDENT,
  'Indent Stock Assigned': STAGES.INDENT,
  'Indent Stock Reassigned (In)': STAGES.INDENT,
  'Indent Returned To Booking': STAGES.INDENT,
  'Indent Cancelled': STAGES.INDENT,
  'Indent Scheduled': STAGES.INDENT,
  'Indent Auto-Booked': STAGES.INDENT,
  'Auto-Booking To Allocation': STAGES.INDENT,
  'MSIL Indent Converted': STAGES.INDENT,
  'MSIL Indent Cancelled': STAGES.INDENT,
  'Stock Count Submitted': STAGES.STOCK,
  'Inventory Import Confirmed': STAGES.STOCK,
};

/**
 * A booking id and its indent number are the same transaction wearing two
 * prefixes — BO-2026-001312 and PI-2026-001312 are stamped from one sequence
 * at one moment (modules/reservations/reservation.controller.js). Normalising
 * them is what lets "15 Units indented" sit under the booking that indented
 * them instead of floating as an unexplained sibling row.
 */
export const normaliseReference = (ref) => {
  if (!ref) return null;
  const s = String(ref).trim();
  if (!s || s === '-') return null;
  return s.replace(/^PI-/, 'BO-');
};

/** The stage a record belongs to. */
export const stageOf = (record, workflowType = null) => {
  if (record.source === 'pricing') return STAGES.PRICE;
  if (record.source === 'exception') return STAGES.OTHER;

  switch (record.activityType) {
    case 'BOOKING_CREATED': return STAGES.BOOKING;
    case 'PO_RAISED': return STAGES.PO;
    case 'INDENT_RAISED': return STAGES.BOOKING;
    case 'BOOKING_PENDING':
    case 'SELECTION_CLOSED': return STAGES.OTHER;
    // A status change is its own transaction — a dispatch is not part of the
    // PO that preceded it, and burying it under one would hide the stage the
    // booking actually reached.
    case 'STATUS_CHANGED': return STAGES.DISPATCH;
    default: break;
  }

  if (record.source === 'audit') {
    // `auditAction` is the stored action ("PO Generated"); `action` has been
    // rewritten into prose ("PO raised") by the time it reaches here. The raw
    // key is what this table is written against; the prose is a fallback for
    // any caller that shapes a record without it.
    return AUDIT_STAGE[record.auditAction] ?? AUDIT_STAGE[record.action] ?? STAGES.OTHER;
  }
  if (record.source === 'ledger') {
    return WORKFLOW_STAGE[workflowType] ?? STAGES.STOCK;
  }
  return STAGES.OTHER;
};

/**
 * The key that ties a record to its transaction.
 *
 * A row with no shared identifier gets a key of its own, so it stands alone
 * rather than being swept into somebody else's group — an unattributable row
 * is a row we know nothing about, and guessing is how an adjustment ends up
 * nested under a stranger's booking.
 */
export const correlationKeyOf = (record, workflowType = null) => {
  const stage = stageOf(record, workflowType);
  const d = record.details || {};

  // A status change is one event; each gets its own group, keyed on its id.
  if (stage === STAGES.DISPATCH) return { stage, key: `status::${record.id}` };

  const booking = normaliseReference(
    d.bookingId
    || (['booking', 'order'].includes(record.referenceType) ? record.referenceNumber : null)
    || d.indentNumber,
  );
  if (booking) return { stage, key: `${booking}::${stage}::${record.skuCode ?? ''}` };

  // A ledger posting with no booking behind it — an import, an adjustment, a
  // count. The batch is the transaction: every movement posted together came
  // from one action by one person.
  if (record.batchId) return { stage, key: `batch::${record.batchId}::${record.skuCode ?? ''}` };

  const reservation = d.reservationId || (record.referenceType === 'reservation' ? record.referenceNumber : null);
  if (reservation) return { stage, key: `res::${reservation}::${stage}` };

  return { stage, key: `solo::${record.id}` };
};

/**
 * Which record speaks for the group.
 *
 * Higher wins. The ordering encodes one judgement: a reader wants the BUSINESS
 * event, not the bookkeeping. "PO PO-2026-4821 raised — 5 Units committed for
 * dispatch" is what happened; "5 Units Issued" is how the ledger wrote it down.
 * Where no business event exists — a plain stock adjustment — the movement is
 * the business event and speaks for itself.
 */
const PARENT_RANK = {
  PO_RAISED: 100,
  BOOKING_CREATED: 95,
  STATUS_CHANGED: 90,
  OVERSOLD_EXCEPTION: 85,
  PRICE_UPDATED: 80,
  INDENT_RAISED: 70,
  BOOKING_PENDING: 70,
  SELECTION_CLOSED: 70,
  AUDIT_EVENT: 60,
};

/** Physical movements outrank allocation ones: goods moving is the headline. */
const LEDGER_RANK = {
  OPENING: 55, RECEIPT: 54, COUNT: 53, ADJUSTMENT: 52,
  ISSUE: 51, TRANSFER_IN: 50, TRANSFER_OUT: 50, REVERSAL: 49,
  RESERVE: 20, RELEASE: 19,
};

export const parentRank = (record) => {
  if (record.source === 'ledger') return LEDGER_RANK[record.movementType] ?? 30;
  return PARENT_RANK[record.activityType] ?? 40;
};

/**
 * Attach correlation metadata to a flat, already-sorted list of records.
 *
 * MUTATES NOTHING AND DROPS NOTHING: returns a new array, same length, same
 * order, each record carrying `correlation`. Callers that want the flat feed
 * (the Stock Ledger, the export, every existing API consumer) use it exactly as
 * before; the Activity Log reads `correlation` and nests.
 *
 * @param {object[]} records  sorted newest-first
 * @param {Map}      [workflows]  batchId → workflowType, for ledger rows
 */
export const correlate = (records, workflows = new Map()) => {
  const groups = new Map();

  const tagged = records.map((record) => {
    const { key, stage } = correlationKeyOf(record, workflows.get(record.batchId) || null);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
    return { record, key, stage };
  });

  // The parent of each group: highest rank, and on a tie the OLDEST row, which
  // is the one that started the transaction.
  const parentOf = new Map();
  for (const [key, members] of groups) {
    let best = members[0];
    for (const m of members) {
      const better = parentRank(m) - parentRank(best);
      if (better > 0) { best = m; continue; }
      if (better === 0 && new Date(m.at).getTime() < new Date(best.at).getTime()) best = m;
    }
    parentOf.set(key, best);
  }

  return tagged.map(({ record, key, stage }) => {
    const parent = parentOf.get(key);
    const members = groups.get(key);
    return {
      ...record,
      correlation: {
        key,
        stage,
        role: parent === record ? 'parent' : 'child',
        // Null on a parent, so a renderer can test one field rather than two.
        parentId: parent === record ? null : parent.id,
        size: members.length,
      },
    };
  });
};

/**
 * Stages at which stock MUST have moved.
 *
 * A booking confirmation sets units aside, a PO raise ships them, a
 * cancellation or an expiry gives them back, an amendment adjusts them. Every
 * one of those writes to the product document, so every one of them should
 * have a ledger movement behind it.
 *
 * Where there is none, the correct thing to SAY is "we have no record of this
 * movement" — not "No change". Those are different claims and the second one
 * is false. It is the exact contradiction the client reported: a row reading
 * "Booking auto-cancelled ... 88 unit(s) returned to stock" beside a quantity
 * column reading "No change".
 *
 * `dispatch`, `price` and `other` are deliberately absent: a status change, a
 * price edit and a selection-list line genuinely move no stock, and "No
 * change" is the right answer for them.
 */
export const STOCK_BEARING_STAGES = new Set([
  STAGES.BOOKING, STAGES.PO, STAGES.AMEND, STAGES.CANCEL, STAGES.INDENT,
]);

/**
 * Activity types that NEVER move stock, whatever stage they belong to.
 *
 * The stage alone is too blunt a test. An indent is raised as part of a
 * booking, so it sits at the booking stage — but an indent is a backorder and
 * holds no stock by design, which is the whole point of it. Flagging one as a
 * movement that failed to be recorded would invent a problem on every
 * partially-filled booking in the system.
 *
 * The same is true of a selection-list line, a pending booking request, a
 * status change, a price edit and an oversold exception: all real activity,
 * none of it a stock movement.
 */
const NEVER_MOVES_STOCK = new Set([
  'INDENT_RAISED', 'BOOKING_PENDING', 'SELECTION_CLOSED',
  'STATUS_CHANGED', 'PRICE_UPDATED', 'OVERSOLD_EXCEPTION',
]);

/** Audit actions and stages where an entry does imply stock moved. */
const AUDIT_MOVES_STOCK = new Set([STAGES.BOOKING, STAGES.PO, STAGES.AMEND, STAGES.CANCEL]);

/**
 * Does this record assert, in its own words, that a quantity of stock moved?
 *
 * Used to tell "nothing happened" from "something happened and was not
 * written down". Only a record that makes the claim can be contradicted by
 * the ledger's silence — so a booking that confirmed nothing from stock, an
 * indent, and a dispatch are all correctly left alone.
 */
export const claimsStockMovement = (record) => {
  if (!record) return false;
  if (NEVER_MOVES_STOCK.has(record.activityType)) return false;

  const stage = record.correlation?.stage ?? null;
  if (stage === null || !STOCK_BEARING_STAGES.has(stage)) return false;

  if (record.source === 'audit') return AUDIT_MOVES_STOCK.has(stage);

  if (record.activityType === 'BOOKING_CREATED' || record.activityType === 'PO_RAISED') {
    // A booking that confirmed nothing from stock reserved nothing. Its units
    // all went to an indent, and there is no movement for the ledger to be
    // missing.
    return Number(record.details?.confirmedQty ?? 0) > 0;
  }

  return false;
};

export default {
  correlate, correlationKeyOf, stageOf, parentRank, normaliseReference,
  STAGES, STOCK_BEARING_STAGES, claimsStockMovement,
};
