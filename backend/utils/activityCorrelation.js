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
  if (stage === STAGES.DISPATCH) return { stage, booking: null, key: `status::${record.id}` };

  const booking = normaliseReference(
    d.bookingId
    || (['booking', 'order'].includes(record.referenceType) ? record.referenceNumber : null)
    || d.indentNumber,
  );
  if (booking) return { stage, booking, key: `${booking}::${stage}::${record.skuCode ?? ''}` };

  // A ledger posting with no booking behind it — an import, an adjustment, a
  // count. The batch is the transaction: every movement posted together came
  // from one action by one person.
  if (record.batchId) return { stage, booking, key: `batch::${record.batchId}::${record.skuCode ?? ''}` };

  const reservation = d.reservationId || (record.referenceType === 'reservation' ? record.referenceNumber : null);
  if (reservation) return { stage, booking, key: `res::${reservation}::${stage}` };

  return { stage, booking, key: `solo::${record.id}` };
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
/**
 * How far from a ledger batch a business event may sit and still be the same
 * operation.
 *
 * The audit entry is written in the same request as the posting it describes,
 * so the real gap is sub-second: 0.3s for the BO-2026-000240 allocation, 0.6s
 * for its amendment, 0.7s for its PO raise. Five minutes is far beyond any of
 * those and far inside the gap between two deliberate acts by a person, which
 * is what this has to keep apart.
 *
 * It is a BOUND, not an identity. Identity is the batch id; time only decides
 * which batch an un-keyed historical row belongs to, and only among batches
 * that already agree on booking, stage and SKU.
 */
const MATCH_WINDOW_MS = 5 * 60 * 1000;

/** Two candidate batches this close together cannot be told apart by time. */
const AMBIGUITY_MS = 1000;

/**
 * Attach correlation metadata to a flat, already-sorted list of records.
 *
 * MUTATES NOTHING AND DROPS NOTHING: returns a new array, same length, same
 * order, each record carrying `correlation`. Callers that want the flat feed
 * (the Stock Ledger, the export, every existing API consumer) use it exactly as
 * before; the Activity Log reads `correlation` and nests.
 *
 * ===========================================================================
 * IDENTITY IS THE LEDGER BATCH, NOT THE BOOKING
 * ===========================================================================
 *
 * This used to key every row on `booking::stage::sku`. That key has no notion
 * of WHICH amendment, so every edit ever made to one SKU on one booking landed
 * in a single group for all time — and a group reports the net of its members.
 *
 * BO-2026-000240 / 14300G-14 was amended twice on 7 December: up from 10 to 20
 * (ISSUE -10, 305 -> 295) and back down to 10 (ADJUSTMENT +10, 295 -> 305).
 * Both movements are real, both are in the ledger, and both landed in one
 * group whose net is zero — so the Activity Log printed one row reading
 * "No change, 305 -> 305" and hid two genuine stock movements inside it. That
 * is the single most dangerous thing this screen can say, because "No change"
 * is a positive claim that nothing moved.
 *
 * A ledger batch is the durable identifier for one business operation: one
 * outbox row posts one batch, and every movement in it was written by one act.
 * So batches define the groups, and nothing that happened separately can be
 * merged into one row by accident.
 *
 * ===========================================================================
 * BUSINESS EVENTS CARRY NO BATCH, SO THEY ARE MATCHED ON EVIDENCE
 * ===========================================================================
 *
 * An audit entry, a booking row and a status event have no batch id — they are
 * written by a different part of the system. They are attached to the batch
 * that agrees with them on booking, stage and SKU and is NEAREST IN TIME,
 * within MATCH_WINDOW_MS.
 *
 * Time is the tie-break, never the identity: candidates are already restricted
 * to the same booking, stage and SKU, so the only question left is which of
 * that booking's operations this row describes, and the answer is the one it
 * was written beside. Where two candidates are closer together than
 * AMBIGUITY_MS the row is attached to the nearer one and FLAGGED
 * `ambiguous: true` rather than silently guessed — a historical record with no
 * reliable identifier should say that it has none.
 *
 * A business event with no candidate batch stays in its own group, which is
 * correct: either nothing moved (a status change) or the movement is missing
 * (see claimsStockMovement).
 *
 * @param {object[]} records  sorted newest-first
 * @param {Map}      [workflows]  batchId → workflowType, for ledger rows
 */
export const correlate = (records, workflows = new Map()) => {
  const at = (r) => new Date(r.at).getTime();

  /*
   * PASS 1 — the operations. One ledger batch per SKU is one operation; a
   * batch that touched two SKUs is two rows on this screen, which is what a
   * per-SKU log must show.
   */
  const operations = new Map();
  for (const record of records) {
    if (!record.batchId) continue;
    const key = `op::${record.batchId}::${record.skuCode ?? ''}`;
    const stage = stageOf(record, workflows.get(record.batchId) || null);
    const existing = operations.get(key);
    if (existing) {
      // The operation's instant is its EARLIEST movement: the batch was posted
      // at one moment and later members are the same write.
      if (at(record) < existing.at) existing.at = at(record);
      continue;
    }
    operations.set(key, {
      key,
      stage,
      at: at(record),
      booking: normaliseReference(
        record.details?.bookingId
        || (['booking', 'order'].includes(record.referenceType) ? record.referenceNumber : null)
        || record.details?.indentNumber,
      ),
      skuCode: record.skuCode ?? '',
    });
  }

  /*
   * PASS 2 — place every record. A row with a batch belongs to its own batch,
   * by construction. A row without one is matched, or keeps its own group.
   */
  const groups = new Map();
  const ambiguousKeys = new Set();

  const tagged = records.map((record) => {
    if (record.batchId) {
      const key = `op::${record.batchId}::${record.skuCode ?? ''}`;
      const stage = operations.get(key)?.stage
        ?? stageOf(record, workflows.get(record.batchId) || null);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(record);
      return { record, key, stage, ambiguous: false };
    }

    const own = correlationKeyOf(record, null);
    const stage = own.stage;

    // A status change is its own event and is never folded into a batch.
    if (stage === STAGES.DISPATCH || !own.booking) {
      if (!groups.has(own.key)) groups.set(own.key, []);
      groups.get(own.key).push(record);
      return { record, key: own.key, stage, ambiguous: false };
    }

    const when = at(record);
    /*
     * Candidates are decided by IDENTITY — booking, stage, SKU — and not by
     * time. Time is applied below, and only when identity leaves more than one
     * answer.
     *
     * The window deliberately does NOT filter here. A business event and the
     * movement it describes can sit far apart on the clock for honest reasons:
     * an order row backdated to the day the customer ordered, a settlement job
     * posting a release days after the booking it belongs to, an import stamped
     * with an effective date of its own. Filtering those out would detach a row
     * from the only operation it could possibly belong to and leave it
     * reporting no availability at all — which is how this screen loses
     * figures it genuinely has.
     */
    const candidates = [...operations.values()].filter((op) =>
      op.stage === stage
      && op.booking === own.booking
      && (!record.skuCode || !op.skuCode || op.skuCode === record.skuCode));

    if (candidates.length === 0) {
      if (!groups.has(own.key)) groups.set(own.key, []);
      groups.get(own.key).push(record);
      return { record, key: own.key, stage, ambiguous: false };
    }

    /*
     * ONE candidate is the answer, however far away it sits: identity already
     * settled it and there is nothing to choose between.
     *
     * SEVERAL candidates mean the booking was worked more than once at this
     * stage — amended twice, released in two passes — and the row describes
     * exactly one of them. The nearest in time is that one: the audit entry is
     * written in the same request as the posting it narrates, sub-second away,
     * while two deliberate acts by a person are minutes or hours apart.
     */
    candidates.sort((a, b) => Math.abs(a.at - when) - Math.abs(b.at - when));
    const best = candidates[0];
    const runnerUp = candidates[1];
    /*
     * Flagged, not guessed. Two candidates equally close, or a winner further
     * away than any audit entry is ever written from its own posting, means the
     * evidence does not actually identify which operation this row belongs to.
     * The screen says so rather than presenting a coin toss as a fact.
     */
    const ambiguous = Boolean(runnerUp)
      && (Math.abs(Math.abs(runnerUp.at - when) - Math.abs(best.at - when)) < AMBIGUITY_MS
        || Math.abs(best.at - when) > MATCH_WINDOW_MS);
    if (ambiguous) ambiguousKeys.add(best.key);

    if (!groups.has(best.key)) groups.set(best.key, []);
    groups.get(best.key).push(record);
    return { record, key: best.key, stage, ambiguous };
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

  return tagged.map(({ record, key, stage, ambiguous }) => {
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
        // True when this row could not be attached to one operation on the
        // evidence available. Rendered, never hidden.
        ambiguous: ambiguous || ambiguousKeys.has(key),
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
    /*
     * A booking that confirmed nothing from stock reserved nothing. Its units
     * all went to an indent, and there is no movement for the ledger to be
     * missing.
     *
     * READ THE AT-CONFIRMATION FIGURE, NEVER THE LIVE COLUMN. `confirmedQty`
     * on an order row grows when an indent allocation tops the line up months
     * later, so a line that covered nothing on the day reads as fully covered
     * today. Taking that as evidence of a confirmation-time movement is how
     * BO-2026-000240 came to report the ledger as missing an entry for a
     * deduction that correctly never happened: the units were on the indent in
     * November and did not leave stock until December, where the ledger
     * records them exactly.
     *
     * `originalConfirmedQty` is supplied by describeBookingCreated(); the
     * fallback keeps every pre-existing caller and every historical record
     * working unchanged.
     */
    const atConfirmation = record.details?.originalConfirmedQty
      ?? record.details?.confirmedQty
      ?? 0;
    return Number(atConfirmation) > 0;
  }

  return false;
};

export default {
  correlate, correlationKeyOf, stageOf, parentRank, normaliseReference,
  STAGES, STOCK_BEARING_STAGES, claimsStockMovement,
};
