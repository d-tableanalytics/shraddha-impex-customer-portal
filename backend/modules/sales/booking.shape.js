import { Product } from '../../models/Product.js';
import {
  lockState, poDueAt, PO_DEADLINE_DAYS, expiryState,
} from '../../utils/bookingLock.js';
import { lineAmount, labelForPriceType, normalisePriceType, asPrice } from '../../config/pricing.js';
import { bifurcateRows } from '../../utils/bookingBifurcation.js';
import { poStatusOf } from '../../utils/poStatus.js';

/**
 * Turning Order rows into the booking object the sales desk renders.
 *
 * Split out of sales.controller.js because that module imports the socket
 * server, and importing it pulls the whole app up with it — routes, jobs and
 * all. This file depends on MODELS AND PURE HELPERS ONLY, so the live/snapshot
 * decision below can be loaded and tested on its own. See
 * scripts/verify-box-numbers.js.
 *
 * `bookingBifurcation.js` is on that list: the function used from it
 * (`bifurcateRows`) is pure, and the module's own imports reach no further
 * than the Order, Reservation and Product models. Keep it that way — anything
 * here that pulls in a route, a job or the socket server undoes the split.
 */

export const boxKey = (skuCode, brand) => `${skuCode}::${brand}`;

/**
 * Current SKU → box number mapping for a set of order rows, in one query.
 *
 * The box number stored on an Order row is a SNAPSHOT taken when the line was
 * created. That snapshot is the right thing to keep once the PO is raised — it
 * records what the warehouse was actually told to pick. Before that point it is
 * merely stale: if an admin has re-boxed the SKU in the meantime, the desk
 * should be looking at the box the goods are in NOW, because that is what the
 * PO about to be raised will quote.
 *
 * Keyed by SKU *and* brand: the same SKU code can exist under more than one
 * brand, and they are separate products with separate boxes.
 */
export const currentBoxNumbers = async (rows) =>
  (await currentProductFacts(rows)).boxNumbers;

/**
 * Box number AND MSIL code for a set of order rows, in ONE query.
 *
 * Both are SNAPSHOTS on the Order row and both are edited in the Inventory
 * Master, so both are stale in exactly the same way and both are resolved in
 * exactly the same way — see the note above for the box number, and
 * utils/msilResolver.js for why the MSIL code must be resolved too.
 *
 * They share a query because they share a document. The backend runs in Sydney
 * and the cluster in Mumbai, so a second round trip for a second field off the
 * same products is a real cost on a page that shapes fifty bookings; this keeps
 * the whole page at one lookup, which is what `currentBoxNumbers` already
 * promised and what shaping must stay inside.
 *
 * ABSENT KEY MEANS "could not resolve", for both maps. Neither collapses a
 * cleared value into a missing one — see msilResolver.js.
 *
 * @returns {Promise<{ boxNumbers: Map, msilCodes: Map }>}
 */
export const currentProductFacts = async (rows) => {
  const empty = { boxNumbers: new Map(), msilCodes: new Map(), productNames: new Map() };
  const skus = [...new Set((rows || []).map((r) => r.skuCode).filter(Boolean))];
  if (skus.length === 0) return empty;
  const products = await Product.find(
    { skuCode: { $in: skus } },
    'skuCode brand boxNo msilCode description',
  ).lean();
  return {
    boxNumbers: new Map(products.map((p) => [boxKey(p.skuCode, p.brand), p.boxNo || null])),
    msilCodes: new Map(products.map((p) => [boxKey(p.skuCode, p.brand), p.msilCode || null])),
    // The product master's name, for screens that list a line by name (the
    // partial-picklist dialog). Same document, same query.
    productNames: new Map(products.map((p) => [boxKey(p.skuCode, p.brand), p.description || null])),
  };
};

/**
 * What this booking was priced at — the tier that was offered, and the money.
 *
 * PURE, and it reads ONLY the order rows. It cannot reach the product master,
 * so it cannot surface a price the customer was not given: the row carries the
 * one tier that was chosen and no trace of the other three. That is what makes
 * the same summary safe to send to the sales desk and to the customer whose
 * booking it is.
 *
 * Null when nothing has been priced, so a caller can omit the section entirely
 * rather than render an empty one.
 *
 * `unpricedLines` counts lines the chosen tier has no rate for. It is reported
 * rather than hidden because a total that quietly skips three lines is a wrong
 * total, and the document has to be able to say so.
 */
export const pricingSummary = (rows = []) => {
  const priced = rows.filter((r) => r?.priceType);
  if (!priced.length) return null;

  let totalAmount = 0;
  let pricedLines = 0;
  let unpricedLines = 0;

  for (const row of rows) {
    // The PO charges for what stock covered; an indent remainder is not on it.
    const amount = lineAmount(row.unitPrice, row.confirmedQty || 0);
    if (amount === null) { unpricedLines += 1; continue; }
    totalAmount += amount;
    pricedLines += 1;
  }

  const type = normalisePriceType(priced[0].priceType);
  return {
    priceType: type,
    priceTypeLabel: labelForPriceType(type),
    currency: 'INR',
    pricedAt: priced[0].pricedAt || null,
    pricedLines,
    unpricedLines,
    totalAmount: pricedLines ? Math.round(totalAmount * 100) / 100 : null,
  };
};

/**
 * What the customer is actually waiting for on this booking.
 *
 * ---------------------------------------------------------------------------
 * CONFIRMED + INDENT, AND WHY IT IS NOT `confirmedQty + pendingQty`
 * ---------------------------------------------------------------------------
 *
 * `pendingQty` is the shortfall FROZEN onto the order row when the booking was
 * confirmed. The reservation behind it is the live balance, and the two part
 * company as soon as stock arrives and auto-books against the indent: the row
 * still claims 20 outstanding when only 15 are. They are also the same units
 * recorded twice (`resItem.quantity = pendingQty` at the split), so adding both
 * would count the shortfall twice over.
 *
 * ---------------------------------------------------------------------------
 * THE INDENT IS SUMMED WHOLE, NOT MATCHED PER LINE
 * ---------------------------------------------------------------------------
 *
 * A line that could not be fulfilled AT ALL gets no order row - the confirmation
 * only pushes one when `confirmedQty > 0` - so it exists solely as a
 * reservation. Summing the indent per order row would miss those units
 * entirely, which is the exact mismatch this card is meant to expose. Summing
 * the booking's whole open indent counts them.
 *
 * ---------------------------------------------------------------------------
 * UNKNOWN IS NULL, NEVER ZERO
 * ---------------------------------------------------------------------------
 *
 * A caller that does not supply the indent map gets `null`, not `0`. This is a
 * figure the desk uses to decide whether a booking matches the customer's PO;
 * reporting a confident total that silently omits the indent would be worse
 * than reporting nothing, because nobody re-checks a number that looks fine.
 */
const bookingTotals = (rows, indentBySku) => {
  const booked = rows.reduce((n, r) => n + (r.confirmedQty || 0), 0);
  if (!indentBySku) return { booked, indent: null, total: null };

  const indent = [...indentBySku.values()].reduce((n, q) => n + (q || 0), 0);

  /*
   * THE SAME THREE NUMBERS, UNDER THE NAMES THE CLIENT USES, PLUS WHAT THEY
   * LEAVE OUT.
   *
   * `booked` / `indent` / `total` above are kept EXACTLY as they were — several
   * readers treat them as the desk's "what is on this booking" figures and
   * widening one in place would silently change what they report.
   *
   * What is added is the bifurcation proper (utils/bookingBifurcation.js),
   * which differs in two ways that matter:
   *
   *   • `allocatedQty` counts only stock STILL set aside. `booked` above sums
   *     `confirmedQty` across every row, cancelled, released and dispatched
   *     lines included, so on a part-cancelled or part-dispatched booking it
   *     overstates what the customer is still waiting for.
   *   • `dispatchedQty` and `cancelledQty` are reported separately rather than
   *     folded in, so the history stays readable without polluting the split.
   *
   * It is the SAME derivation the Customer Portal and the SKU-wise view read,
   * which is the point: three screens, one answer.
   */
  const { totals, bySku } = bifurcateRows(rows, indentBySku);
  return { booked, indent, total: booked + indent, ...totals, bySku };
};

/**
 * Collapse the flat Order rows into one booking object for the review screen.
 *
 * `boxNumbers` is the map from currentBoxNumbers(). Passing an empty map (the
 * default) falls back to each row's stored snapshot, which is what the locked
 * bookings use anyway.
 *
 * `includePricing` decides whether the money is in the answer at all. It is OFF
 * by default and switched on from the caller's permission, so a role that can
 * work the booking desk without holding view_pricing gets a response with no
 * prices in it rather than a response it is trusted not to render. Same reason
 * the box number is filtered server-side rather than hidden in the table.
 *
 * PURE — rows and a Map in, a plain object out. Nothing here queries.
 */
export const shapeBooking = (
  rows,
  boxNumbers = new Map(),
  {
    includePricing = false, indentBySku = null, value = null, indent = null, moq = null,
    // Current MSIL codes, from currentProductFacts(). Empty (the default) falls
    // back to each row's stamped value, which is the pre-existing behaviour.
    msilCodes = new Map(),
    // Product names, from currentProductFacts(). Absent: null names.
    productNames = new Map(),
  } = {},
) => {
  const first = rows[0];
  const bookingDate = first.date || first.orderTimestamp || first.createdAt;
  const lock = lockState(rows);
  /**
   * Where this booking stands against the seven-day PO deadline.
   *
   * Sent with every booking so the desk can HIDE the Raise PO action rather
   * than offer it and refuse it. The server refuses it either way
   * (sales.controller.js raisePo), and that is what actually enforces the
   * rule — this is so a person is not invited to do something that cannot
   * work, which is the difference between a rule and a trap.
   */
  const expiry = expiryState(rows);
  return {
    orderId: first.orderId,
    customer: first.company || null,
    user: first.user,
    /**
     * Who placed the booking, when it was not the customer — the "SI Team"
     * column. Read off the row's own stamp (models/Order.js), never from the
     * signed-in user. Null is the customer's own booking.
     */
    createdBy: first.createdBy
      ? {
        id: first.createdBy,
        name: first.createdByName || null,
        email: first.createdByEmail || null,
        role: first.createdByRole || null,
      }
      : null,
    brand: first.brand,
    date: bookingDate,
    // Deadline for raising the PO. Sent as an absolute timestamp so the UI can
    // tick a live countdown without refetching; null once the PO exists, since
    // the booking is no longer at risk of auto-cancellation.
    poDueAt: lock.locked ? null : poDueAt(bookingDate),
    poDeadlineDays: PO_DEADLINE_DAYS,
    /**
     * `expired` answers "may a PO still be raised"; the two flags under it say
     * why, because they need different words on screen. `autoCancelled` means
     * the job has released the stock already; `overdue` means the deadline has
     * passed but the job has not run yet, so the units are still held and
     * still forfeit.
     */
    expiry: {
      expired: expiry.expired,
      overdue: expiry.overdue,
      autoCancelled: expiry.autoCancelled,
      overdueDays: expiry.overdueDays,
      dueAt: expiry.dueAt,
      reason: expiry.reason,
    },
    /** Shorthand for the one question every screen asks. */
    canRaisePo: !lock.locked && !expiry.expired,
    /**
     * The booking's status AS A PERSON WOULD SAY IT.
     *
     * The stored status stays 'Cancelled' — it is the key a dozen readers
     * match on and the mail templates are written against, and changing a key
     * is a data migration (see utils/bookingLifecycle.js for the same
     * reasoning about 'PO Received'). "Expired" is a LABEL over it, derived
     * from the job's own `autoCancelledAt` stamp, so the desk can tell a
     * booking nobody acted on from one somebody called off.
     */
    statusLabel: expiry.autoCancelled ? 'Expired' : first.status,
    status: first.status,
    /**
     * Where the booking stands with its PO, in the four words every screen
     * shows: PO Generated / PO Expired / Cancelled / PO Pending.
     *
     * Derived by the SAME helper Booking History's endpoint uses, so the desk
     * and the history cannot disagree about one booking — and so that "a
     * person cancelled this" and "the deadline lapsed" stay distinguishable,
     * which neither `status` (both are stored 'Cancelled') nor
     * `expiry.expired` (true for either, once a week has passed) can do on
     * its own. See utils/poStatus.js.
     */
    poStatus: poStatusOf(rows),
    remarks: first.remarks || null,
    emailId: first.emailId || null,
    phoneNumber: first.phoneNumber || null,
    // The raw location, distinct from shippingAddress below — the pick list
    // prints "location + phone" as a pair for the person carrying it.
    location: first.location || null,
    /*
     * The address SNAPSHOTTED on the booking, or null. No fallback here.
     *
     * This used to read `first.shippingAddress || first.location`, quietly
     * substituting the delivery TOWN when no address had been snapshotted. That
     * was harmless while the picklist printed a single "Place of supply" line —
     * every consumer had its own `|| location` anyway — but it becomes a bug the
     * moment shipping and billing are printed as separate, labelled addresses:
     * the collapse made this field ALWAYS truthy, so a picklist could never tell
     * "we snapshotted an address" from "we only know the town", and the
     * client-side fallback to the customer's profile address was unreachable.
     * A legacy booking printed "Pune" under Shipping Address while the
     * customer's real warehouse address sat unused on their record.
     *
     * So this now reports the FACT and the picklist owns the display policy —
     * in one place, shared by both adapters, instead of half here and half
     * there. `location` is still exposed on its own line above for the
     * consumers that want the town.
     *
     * Safe for every existing reader: PoConfirmModal, OrderToolbar and the
     * picklist's own `location` field each already carry their own
     * `|| booking.location`.
     */
    shippingAddress: first.shippingAddress || null,
    billingAddress: first.billingAddress || null,
    shopNumber: first.shopNumber || null,
    gstCode: first.gstCode || null,
    vendorCode: first.vendorCode || null,
    poDate: first.poDate || null,
    paymentTerm: first.paymentTerm || null,
    promiseDate: first.promiseDate || first.supplyByDate || null,
    // The MSIL customer's Supply Date (utils/msilSupply.js). Not the same as
    // promiseDate above, which is the PO's "Supply By".
    // Any row's, then the open indent's: a row created after the date was set
    // (an inward allocation, a desk-added line) does not carry it.
    msilSupplyDate: rows.find((r) => r.msilSupplyDate)?.msilSupplyDate
      || indent?.lines?.find((l) => l.supplyDate)?.supplyDate
      || null,
    ...lock,
    pricing: includePricing ? pricingSummary(rows) : null,
    // Confirmed units only. Left exactly as it was: several readers treat it
    // as "what is on the booking", and widening it in place would silently
    // change what they report. The whole picture is `totals` below.
    totalQuantity: rows.reduce((n, r) => n + (r.confirmedQty || 0), 0),
    totals: bookingTotals(rows, indentBySku),
    /*
     * The FULL order value - booked plus indent - computed by valueBooking()
     * in pricing.service.js, which has to query the product master for any
     * indent SKU the booking cannot rate from its own rows.
     *
     * Passed IN rather than computed here because this function is pure and
     * must stay that way: it is called once per booking in the list response,
     * and a query hidden inside it would be an N+1 that nothing at the call
     * site could see.
     *
     * Behind `includePricing`, like `pricing` above - an order's value is a
     * commercial figure and follows the same permission.
     */
    value: includePricing ? value : null,
    /**
     * The MOQ rule in force for this booking — `{ applies, value, bySku }` — so
     * the desk's quantity fields can pre-validate against the CUSTOMER's
     * configuration instead of guessing. Computed by bookingMoq() in
     * sales.controller.js, which is where the customer and the products both
     * are.
     *
     * Null on any response that did not ask for it (the list does not), and a
     * client must read null as 'no information' rather than as 'no MOQ' — the
     * server re-checks every quantity on save either way.
     */
    moq,
    lineCount: rows.length,
    lines: rows.map((r) => ({
      id: r._id,
      skuCode: r.skuCode,
      /*
       * THE MSIL CODE THE INVENTORY MASTER HOLDS NOW, not the one stamped on
       * the row when it was booked. An MSIL code is editable and the row's copy
       * is a snapshot; the desk and the customer reconcile against the CURRENT
       * code. Same has()-not-?? rule as boxNo above: an absent key means the
       * product could not be resolved, a null value means it has no code.
       * See utils/msilResolver.js.
       */
      msilCode: (() => {
        const key = boxKey(r.skuCode, r.brand);
        return msilCodes.has(key) ? msilCodes.get(key) : (r.msilCode || null);
      })(),
      // Live mapping while the PO is still pending, the stamped snapshot once
      // it is raised — see currentBoxNumbers().
      //
      // has() rather than `?? snapshot`, because the map holds null for a
      // product that exists with NO box mapped, and that is a different fact
      // from a product the lookup could not resolve at all. `??` collapses the
      // two: an admin who CLEARS a mapping would leave the desk still reading
      // the box number captured at booking time, which is the stale value this
      // whole live lookup exists to avoid. Absent key → fall back; present key
      // → trust it, null included.
      boxNo: (() => {
        if (lock.locked) return r.boxNo || null;
        const key = boxKey(r.skuCode, r.brand);
        return boxNumbers.has(key) ? boxNumbers.get(key) : (r.boxNo || null);
      })(),
      brand: r.brand,
      productName: productNames.get(boxKey(r.skuCode, r.brand)) || null,
      category: r.category || null,
      bookedQty: r.bookedQty || 0,
      confirmedQty: r.confirmedQty || 0,
      pendingQty: r.pendingQty || 0,
      /*
       * PER-LINE status and delivery schedule.
       *
       * The booking-level `status` above is `first.status`, which cannot answer
       * "does THIS line still have a delivery ahead of it" for a booking whose
       * lines have diverged — and that is the question both the schedule panel
       * and the PO screen have to ask before offering a date control.
       *
       * The dates are what the customer has already been promised, so the PO
       * screen seeds from them rather than from a default: a delivery date
       * nobody chose must never be confirmed by not being noticed. Order
       * History's own adapter already exposed these; the sales desk read a
       * different shape and did not.
       */
      status: r.status,
      scheduledDate: r.scheduledDate || null,
      scheduleNote: r.scheduleNote || null,
      // Indent stock that arrived later, each with its own pick list and
      // status. confirmedQty above includes them.
      allocations: (r.allocations || []).map((a) => ({
        seq: a.seq,
        quantity: a.quantity,
        indentNumber: a.indentNumber || null,
        at: a.at,
        status: a.status || 'PO Received',
        statusAt: a.statusAt || null,
        cancelledAt: a.cancelledAt || null,
        cancellationReason: a.cancellationReason || null,
        // 'split': a Tata partial picklist carved from this line's own
        // confirmedQty, not stock that arrived later — see
        // modules/sales/partialPicklist.service.js. Absent on every entry
        // written before this field; the frontend treats that as 'inward'.
        source: a.source || 'inward',
        requestedDispatchDate: a.requestedDispatchDate || null,
        remarks: a.remarks || null,
        // Who drew a partial picklist (its creation time is `at`).
        createdByName: a.createdByName || null,
      })),
      // Ready to Dispatch → Picklist → Dispatched entries, each drawn from one
      // arrival of this line (utils/dispatchBatches.js). Entries of one
      // picklist share `at`.
      dispatches: (r.dispatches || []).map((d) => ({
        seq: d.seq,
        quantity: d.quantity,
        at: d.at,
        arrivalKind: d.arrivalKind,
        arrivalSeq: d.arrivalSeq ?? null,
        status: d.status || 'Ready for Dispatch',
        statusAt: d.statusAt || null,
        dispatchedAt: d.dispatchedAt || null,
        createdByName: d.createdByName || null,
        remarks: d.remarks || null,
        cancelledAt: d.cancelledAt || null,
        cancellationReason: d.cancellationReason || null,
      })),
      // The rate this customer was given for this line and what it comes to.
      // Present only when the viewer may see pricing; absent, not zeroed, so a
      // template cannot mistake "not allowed to know" for "free".
      ...(includePricing ? {
        unitPrice: asPrice(r.unitPrice),
        amount: lineAmount(r.unitPrice, r.confirmedQty || 0),
      } : {}),
    })),

    /**
     * THE OPEN INDENT, line by line — what the customer is still waiting for.
     *
     * Null when the caller did not ask for it, which is every LIST response:
     * only the detail drawer shows the section, and fetching reservation lines
     * for a whole page would be a query per row for something no column reads.
     * Null rather than `[]` so "not requested" stays distinguishable from
     * "requested, and there is no open indent" — the screen says different
     * things for the two.
     *
     * The lines arrive ALREADY RATED (`valueIndentLines`), because this
     * function is pure and rating an orphan SKU needs the product master. Their
     * money is therefore the same money `value.indent` was totalled from.
     *
     * Each line carries `standalone` and `productName` from
     * `openIndentLinesFor`. `standaloneCount` / `standaloneQuantity` are
     * totalled here so the desk can head the section with the number that
     * matters — how many materials on this booking have NOTHING in Booking
     * Items — without the screen re-deriving it from the line table it happens
     * to be rendering. That derivation was the bug: a desk that typed the
     * missing SKU into the draft made the warning about it disappear before
     * anything was saved.
     */
    indent: indent
      ? {
        indentNumber: indent.indentNumber,
        lines: indent.lines,
        totalQuantity: indent.lines.reduce((n, l) => n + (l.quantity || 0), 0),
        standaloneCount: indent.lines.filter((l) => l.standalone).length,
        standaloneQuantity: indent.lines.reduce(
          (n, l) => (l.standalone ? n + (l.quantity || 0) : n),
          0,
        ),
        // Present only alongside the rest of the pricing, same rule as a line's.
        ...(includePricing ? {
          amount: indent.lines.reduce(
            (sum, l) => (l.amount === null ? sum : sum + l.amount),
            0,
          ),
          unpricedLines: indent.lines.filter((l) => l.amount === null).length,
        } : {}),
      }
      : null,
  };
};

export default { boxKey, currentBoxNumbers, currentProductFacts, shapeBooking, pricingSummary };
