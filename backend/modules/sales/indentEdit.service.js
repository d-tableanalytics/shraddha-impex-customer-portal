/**
 * Editing and deleting a booking's PENDING INDENT lines.
 *
 * ===========================================================================
 * THE ONE FACT THIS WHOLE MODULE RESTS ON: AN OPEN INDENT HOLDS NO STOCK
 * ===========================================================================
 *
 * A Reservation in 'Pending' or 'Partially Confirmed' is a record of DEMAND
 * that inventory could not meet. It is not a hold. The proof is in the
 * allocation path rather than in this comment:
 *
 *   - `claimIndentQuantity` (utils/../indentAvailability.service.js) moves
 *     units onto a booking with `{ $inc: { quantity: -take } }` on the
 *     reservation, and only THEN calls `reserveStock` / `adjustConsumedQty`.
 *   - `cancelIndent` (msilSupply.service.js) closes one with no stock call at
 *     all, and models/Reservation.js says so in as many words: "It holds no
 *     stock, so nothing is released."
 *
 * So the quantity still open on a reservation is, by construction, the part
 * that NOTHING has been allocated against. Stock that did arrive has already
 * been subtracted from it and now lives on an Order row's `allocations`.
 *
 * Three consequences, and they are the brief's integrity requirements:
 *
 *   1. Changing an indent quantity moves no stock. AFS, bookedQuantity and
 *      totalAvailableQuantity are all untouched.
 *   2. DELETING AN INDENT MUST NOT INCREASE AVAILABLE INVENTORY. It cannot,
 *      here, because this module never calls a stock function. That is a
 *      structural guarantee, not a promise to be careful — and it is the
 *      reason this module deliberately does not import utils/stockLedger.js.
 *   3. The Stock Ledger therefore records nothing for these operations. The
 *      set of "applicable inventory movements" is empty. Writing a zero-valued
 *      movement would be a lie the Balance Engine would then have to replay.
 *
 * ===========================================================================
 * WHY `pendingQty` ON THE ORDER ROW HAS TO BE RESYNCED
 * ===========================================================================
 *
 * An indent line comes in two kinds (see IndentsSection.jsx):
 *
 *   STANDALONE  no Order row carries the SKU — stock covered none of it.
 *   PARTIAL     an Order row DOES carry the SKU; this is its shortfall.
 *
 * On a PARTIAL line the number exists twice: live on the reservation, and
 * frozen onto `Order.pendingQty` at confirmation. Every READER that matters
 * takes the live reservation (`openIndentsByOrder`, bookingBifurcation.js), so
 * a stale `pendingQty` is not what the desk sees — but `runUpdateItems` reads
 * it, as `oldTotal = confirmedQty + pendingQty`, to work out the delta for its
 * NEXT edit. Leave it stale and the following booked-line save computes its
 * stock movement from a total the customer never asked for.
 *
 * So `syncPendingQty` below re-derives `pendingQty` from the live reservations
 * after every write here. It is a RECOMPUTE, not a delta, which makes it
 * idempotent and lets it heal rows that were already adrift — the same
 * reasoning that has `runUpdateItems` call `setIndentShortfall` on a SKU swap
 * unconditionally rather than only when it knows there is something to clear.
 *
 * ===========================================================================
 * NO PO LOCK, NO EXPIRY GATE
 * ===========================================================================
 *
 * Deliberate, and the opposite of `runUpdateItems`. A PO is raised against the
 * CONFIRMED part of a booking; the indent is what the PO could not cover and
 * stays open across it by design. Applying `assertBookingEditable` here would
 * freeze every indent on every booking that has a PO — which is most of the
 * indents that exist — and the desk would have no way to correct demand it is
 * still waiting on. Authority is the permission on the route and nothing else.
 *
 * ===========================================================================
 * WHY A SERVICE AND NOT A CONTROLLER FUNCTION
 * ===========================================================================
 *
 * Same reason as bookingEdit.service.js: `sales.controller.js` imports `io`
 * from `server.js`, which makes it unimportable from a test. This module
 * imports no `server.js`, so its rules are tested by being RUN.
 *
 * Errors carry `.status`, matching bookingEdit.service.js and bookingLock.js.
 */

import Order from '../../models/Order.js';
import Reservation from '../../models/Reservation.js';
import { findProductBySku } from '../../utils/stockLedger.js';
import { indentIdFor } from '../../utils/bookingJourney.js';
import { recordAudit } from '../../utils/auditLog.js';
import { runInTransaction } from '../../utils/transaction.js';
import { moqError } from '../../utils/moq.js';
import { canAccessBrand, brandOfProduct } from '../../utils/brandAccess.js';
import { loadBookingCustomer } from '../../utils/bookingActor.js';

/** The two statuses that mean "still waiting for stock". */
export const OPEN_INDENT_STATUSES = ['Pending', 'Partially Confirmed'];

/** Audit actions, exported so bookingHistory.service.js names the same strings. */
export const INDENT_EDIT_ACTIONS = {
  quantity: 'Indent Line Quantity Edited',
  sku: 'Indent Line SKU Replaced',
  deleted: 'Indent Line Deleted',
};

const fail = (message, status, extra = {}) =>
  Object.assign(new Error(message), { status, ...extra });

/** A live (non-cancelled) Order row of this booking carrying `skuCode`. */
const liveRowForSku = (orderId, skuCode, session) =>
  Order.findOne(
    { orderId, skuCode, status: { $ne: 'Cancelled' } },
    null,
    session ? { session } : {},
  );

/**
 * Re-derive `Order.pendingQty` for each SKU from the LIVE reservations.
 *
 * Recompute rather than adjust: see the module note. A SKU with no order row
 * is a standalone line and there is simply nothing to write — its quantity
 * lives only on the reservation, which is why it never had a row to go stale.
 *
 * Returns what it wrote, for the audit meta.
 */
const syncPendingQty = async (orderId, skuCodes, session) => {
  const indentNumber = indentIdFor(orderId);
  const opts = session ? { session } : {};
  const written = {};

  for (const skuCode of new Set(skuCodes.filter(Boolean))) {
    const row = await liveRowForSku(orderId, skuCode, session);
    if (!row) continue; // standalone — no row to mirror onto.

    const open = await Reservation.aggregate([
      {
        $match: {
          indentNumber,
          skuCode,
          status: { $in: OPEN_INDENT_STATUSES },
        },
      },
      { $group: { _id: null, n: { $sum: '$quantity' } } },
    ]).session(session ?? null);

    const pendingQty = open[0]?.n ?? 0;
    if ((row.pendingQty ?? 0) === pendingQty) continue;
    await Order.updateOne({ _id: row._id }, { $set: { pendingQty } }, opts);
    written[skuCode] = { from: row.pendingQty ?? 0, to: pendingQty };
  }
  return written;
};

/**
 * The indent line named by `reservationId`, proven to belong to `orderId`.
 *
 * The booking id in the URL is not decoration: without this check a caller
 * holding any reservation id could edit an indent on a booking they were never
 * shown, and the desk's own scope check (which is about the BOOKING) would
 * never see it.
 */
const loadIndentLine = async (orderId, reservationId, session) => {
  const indent = await Reservation.findOne(
    { reservationId },
    null,
    session ? { session } : {},
  );
  if (!indent || indent.indentNumber !== indentIdFor(orderId)) {
    throw fail('Indent line not found on this booking.', 404);
  }
  if (!OPEN_INDENT_STATUSES.includes(indent.status)) {
    throw fail(
      `This indent line is ${indent.status.toLowerCase()} and can no longer be edited.`,
      409,
    );
  }
  return indent;
};

/**
 * Guard every write on the quantity AND status we read.
 *
 * THE RACE THIS CLOSES. `claimIndentQuantity` decrements the same document the
 * moment stock is inwarded or the FIFO pass runs, and the Indent Stock
 * Assignment screen does the same by hand. Between our read and our write the
 * line may have been partly or wholly allocated. Writing a quantity computed
 * from the stale figure would resurrect units that have already been booked
 * onto an order row — demand counted twice, which is exactly the phantom the
 * brief rules out.
 *
 * So the filter pins both fields. Matching nothing means somebody got there
 * first, and the honest answer is to make the desk look again rather than to
 * reapply an intention formed against a world that has moved.
 */
const guardedUpdate = async (indent, update, session) => {
  const res = await Reservation.updateOne(
    {
      _id: indent._id,
      quantity: indent.quantity,
      status: indent.status,
    },
    update,
    session ? { session } : {},
  );
  if (res.matchedCount !== 1) {
    throw fail(
      'This indent line changed a moment ago — stock may have been allocated against it. '
      + 'Reload the booking and try again.',
      409,
    );
  }
};

/** The inventory position of a SKU, recorded in the audit as context. */
const balancesOf = (product) => (product
  ? {
    skuCode: product.skuCode,
    availableForSale: product.availableForSale ?? null,
    bookedQuantity: product.bookedQuantity ?? null,
    totalAvailableQuantity: product.totalAvailableQuantity ?? null,
  }
  : null);


/**
 * Edit one Pending Indent line: its quantity, its SKU, or both.
 *
 * ---------------------------------------------------------------------------
 * BOTH KINDS OF LINE, ONE PATH
 * ---------------------------------------------------------------------------
 *
 * Standalone and partial lines are edited by the same code. The difference
 * between them is not a difference in the indent — it is a fact about whether
 * some OTHER row happens to carry the same SKU — so branching on it here would
 * be branching on somebody else's business. `syncPendingQty` is where that
 * fact is consulted, once, at the end.
 *
 * A partial line therefore has two writers: this one, and `runUpdateItems`
 * (where the desk types a booked line's TOTAL and `setIndentShortfall` derives
 * the shortfall). They do not fight, because neither accumulates: both SET an
 * absolute quantity, and this one re-derives `pendingQty` from the reservation
 * afterwards, so whichever ran last leaves the pair agreeing.
 *
 * ---------------------------------------------------------------------------
 * AN INCREASE IS DEMAND, NOT AN ALLOCATION
 * ---------------------------------------------------------------------------
 *
 * Raising an indent to 50 does not reserve stock, even when 50 units happen to
 * be free, and swapping to a SKU that is in stock does not book it. An indent
 * exists BECAUSE stock was short; what the desk is correcting here is how much
 * the customer is owed, which is a different question from where units go.
 *
 * Allocation has exactly one owner — `allocateToBooking`, reached by the FIFO
 * pass, the inward hook and Indent Stock Assignment — and it already converts
 * a line the moment stock can cover it. Taking stock here would be a second
 * allocator racing the first on the same reservation, and the losing side
 * would double-count. So this path writes demand and lets that one decide
 * supply, which is also why it needs no ledger posting to stay honest.
 *
 * @returns {{indent: object, change: object}}
 */
export async function updateIndentLine({
  orderId, reservationId, skuCode = null, quantity = null, actor, req = null,
}) {
  if (skuCode == null && quantity == null) {
    throw fail('Send a skuCode, a quantity, or both.', 400);
  }

  // Read before the transaction so a validation refusal costs no session, and
  // re-read inside it so the write is guarded against what is true at commit.
  const preview = await loadIndentLine(orderId, reservationId, null);
  const bookingCustomer = await loadBookingCustomer(req ?? { user: actor }, preview.customerId);

  return runInTransaction(async (session) => {
    const indent = await loadIndentLine(orderId, reservationId, session);

    const fromSku = indent.skuCode;
    const fromQty = indent.quantity ?? 0;
    const toSku = skuCode == null ? fromSku : String(skuCode).trim();
    const toQty = quantity == null ? fromQty : Number(quantity);

    if (!toSku) throw fail('A SKU code is required.', 400);
    /*
     * Zero is not an edit, it is a deletion, and it is refused rather than
     * quietly redirected. The two leave different records — a quantity change
     * to 0 would read in the Activity Log as a line still owed nothing, where
     * `deleteIndentLine` says the demand was withdrawn — and a desk that meant
     * to delete should press delete, where the confirmation lives.
     */
    if (!Number.isInteger(toQty) || toQty <= 0) {
      throw fail('Quantity must be a whole number greater than zero. Delete the line to remove it.', 400);
    }

    const skuChanged = toSku !== fromSku;
    const qtyChanged = toQty !== fromQty;
    if (!skuChanged && !qtyChanged) {
      return { indent: indent.toObject(), change: null, unchanged: true };
    }

    const product = await findProductBySku(toSku, session);
    if (!product) throw fail(`SKU ${toSku} not found.`, 400);

    if (skuChanged) {
      /*
       * The customer has to be able to see what they are now owed. A booking
       * carrying a brand its owner cannot open is a line that vanishes from
       * their portal while still counting as demand in procurement's queue.
       */
      const brand = brandOfProduct(product);
      if (brand && !canAccessBrand(bookingCustomer, brand)) {
        throw fail(
          `${bookingCustomer?.customerName || bookingCustomer?.user || 'This customer'} does not `
          + `have access to ${brand}. Grant the brand in Customer Management first.`,
          409,
        );
      }

      /*
       * ONE RESERVATION PER SKU PER INDENT, which is what `setIndentShortfall`
       * assumes: its filter is (customer, sku, indentNumber) and it SETS the
       * quantity it finds. A second open row for the same SKU would make that
       * filter match two documents, and the next booked-line edit would
       * overwrite one of them with the other's number. The same duplicate-SKU
       * rule `runUpdateItems` applies to booking lines, for the same reason.
       */
      const clash = await Reservation.findOne(
        {
          indentNumber: indent.indentNumber,
          skuCode: toSku,
          status: { $in: OPEN_INDENT_STATUSES },
          _id: { $ne: indent._id },
        },
        null,
        session ? { session } : {},
      );
      if (clash) {
        throw fail(
          `${toSku} is already on this indent (${clash.quantity} unit(s)). `
          + 'Combine the quantities into that line instead.',
          409,
        );
      }
    }

    /*
     * MOQ, because this is still the customer's demand.
     *
     * Checked only when the line MOVES, and against the customer the BOOKING
     * belongs to rather than the person typing — both the same decisions
     * `runUpdateItems` makes, and for the same reasons: an old line holding a
     * quantity that predates the rule must not become uneditable, and a desk
     * amending an MSIL customer's indent stays MOQ-exempt.
     */
    const message = moqError(bookingCustomer, product, toQty);
    if (message) throw fail(message, 400);

    const oldProduct = skuChanged ? await findProductBySku(fromSku, session) : product;

    await guardedUpdate(indent, {
      $set: {
        skuCode: toSku,
        quantity: toQty,
        productId: product._id,
        msilCode: product.msilCode || null,
        /*
         * A line the customer has been told is coming, whose SKU or quantity
         * then changed, has not been told about THIS line. Clearing the stamp
         * lets the availability notice fire again for what the indent now is
         * rather than treating the old announcement as covering it.
         */
        availabilityNotifiedAt: null,
      },
    }, session);

    // Both SKUs: the old one may have an order row whose shortfall is now
    // zero, and the new one may have a row that must start mirroring this
    // line. Recomputed, so neither depends on which direction the swap went.
    const pendingQtySync = await syncPendingQty(orderId, [fromSku, toSku], session);

    const change = {
      reservationId: indent.reservationId,
      indentNumber: indent.indentNumber,
      orderId,
      fromSku,
      toSku,
      fromQty,
      toQty,
      skuChanged,
      qtyChanged,
      pendingQtySync,
      /*
       * The inventory position of both SKUs at the moment of the edit, which
       * the brief asks the Activity Log to carry. They are recorded as CONTEXT
       * and are deliberately unchanged by this operation: an indent edit moves
       * no stock, and the record says so in numbers rather than only in prose.
       */
      balances: skuChanged
        ? { from: balancesOf(oldProduct), to: balancesOf(product) }
        : { to: balancesOf(product) },
      stockMovement: 'none',
    };

    /*
     * ── ONE AUDIT ROW, FINDABLE UNDER BOTH SKU CODES ───────────────────────
     *
     * `meta.orderId` is what Booking History queries first, so carrying it is
     * what puts this event on the booking's timeline with no change to that
     * module's query. `meta.skuCodes` holds the old and the new code together,
     * so a search for either one finds the replacement from both ends — the
     * traceability the brief asks for, and the reason it is an array rather
     * than two differently-named fields.
     *
     * Enlisted in the transaction: an edit that rolls back must not leave an
     * audit row claiming it happened.
     */
    await recordAudit(
      actor,
      skuChanged ? INDENT_EDIT_ACTIONS.sku : INDENT_EDIT_ACTIONS.quantity,
      `Booking ${orderId} indent ${indent.indentNumber}: `
      + (skuChanged
        ? `${fromSku} → ${toSku} (qty ${fromQty} → ${toQty})`
        : `${fromSku} qty ${fromQty} → ${toQty}`)
      + '. No stock movement — an open indent holds none.',
      req,
      { meta: { ...change, skuCodes: [...new Set([fromSku, toSku])] }, session },
    );

    const after = await Reservation.findOne(
      { _id: indent._id },
      null,
      session ? { session } : {},
    ).lean();
    return { indent: after, change };
  }, { label: 'updateIndentLine' });
}

/**
 * Withdraw a Pending Indent line.
 *
 * ---------------------------------------------------------------------------
 * CLOSED, NOT ERASED
 * ---------------------------------------------------------------------------
 *
 * The row is set to 'Cancelled' with a reason and a timestamp — the shape
 * `cancelIndent` already uses for the MSIL supply decision, and the shape
 * `setIndentShortfall` uses when a booked line's shortfall falls to zero. A
 * hard delete would take the line out of `openIndentLinesFor` just the same
 * while also removing it from the reports, the Upcoming Stock projection and
 * the reconciliation scripts that read closed reservations to explain where
 * demand went. An append-only history is only append-only if nothing is
 * actually removed.
 *
 * ---------------------------------------------------------------------------
 * NOTHING IS RELEASED, AND THAT IS THE REQUIREMENT
 * ---------------------------------------------------------------------------
 *
 * The brief asks explicitly that deleting an unallocated indent must not
 * increase available inventory. Every open indent IS unallocated (see the
 * module note), so there is no case to branch on: this function calls no stock
 * function at all. Crediting `availableForSale` here would mint units that
 * were never held — the phantom-stock defect `releaseStock` was hardened
 * against, arrived at from the other direction.
 *
 * @returns {{indent: object, change: object}}
 */
export async function deleteIndentLine({ orderId, reservationId, reason = null, actor, req = null }) {
  await loadIndentLine(orderId, reservationId, null);

  return runInTransaction(async (session) => {
    const indent = await loadIndentLine(orderId, reservationId, session);
    const { skuCode, quantity } = indent;
    const product = await findProductBySku(skuCode, session);
    const now = new Date();

    await guardedUpdate(indent, {
      $set: {
        status: 'Cancelled',
        cancelledAt: now,
        expiredAt: now,
        cancellationReason: reason || 'Withdrawn at the Sales Desk.',
      },
    }, session);

    // The order row that was mirroring this shortfall, if there is one, now
    // mirrors nothing. Without this the booked line would keep reporting a
    // pending quantity for demand that has been withdrawn.
    const pendingQtySync = await syncPendingQty(orderId, [skuCode], session);

    const change = {
      reservationId: indent.reservationId,
      indentNumber: indent.indentNumber,
      orderId,
      skuCode,
      fromQty: quantity ?? 0,
      toQty: 0,
      pendingQtySync,
      balances: { to: balancesOf(product) },
      stockMovement: 'none',
      reason: reason || null,
    };

    await recordAudit(
      actor,
      INDENT_EDIT_ACTIONS.deleted,
      `Booking ${orderId} indent ${indent.indentNumber}: ${skuCode} x${quantity} withdrawn`
      + (reason ? ` — ${reason}` : '')
      + '. No stock released — an open indent holds none.',
      req,
      { meta: { ...change, skuCodes: [skuCode] }, session },
    );

    const after = await Reservation.findOne(
      { _id: indent._id },
      null,
      session ? { session } : {},
    ).lean();
    return { indent: after, change };
  }, { label: 'deleteIndentLine' });
}

export default {
  OPEN_INDENT_STATUSES, INDENT_EDIT_ACTIONS, updateIndentLine, deleteIndentLine,
};
