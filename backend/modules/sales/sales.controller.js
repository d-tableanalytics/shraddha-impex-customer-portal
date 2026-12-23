import Order, { LINE_ORDER } from '../../models/Order.js';
import User from '../../models/User.js';
import Reservation from '../../models/Reservation.js';
import { nextSequence } from '../../models/Counter.js';
import { io } from '../../server.js';
import { notifyUser } from '../../utils/notify.js';
import { sendEmail } from '../../utils/mailer.js';
import { bookingCc } from '../../utils/bookingRecipients.js';
import {
  assertBookingEditable, isPlaceholderPo,
  assertNotExpired, expiryState, EXPIRED_BOOKING_MESSAGE,
} from '../../utils/bookingLock.js';
import { hasPermission, PERMISSIONS } from '../../middlewares/rbac.js';
import { boxKey, currentBoxNumbers, currentProductFacts, shapeBooking, pricingSummary } from './booking.shape.js';
import {
  standaloneReservationsByBooking, shapeStandaloneBookings, loadStandaloneBooking,
} from './standaloneBookings.js';
import {
  quoteBooking, applyPricing, applyManualPricing, valueBooking, valueIndentLines,
} from './pricing.service.js';
import { PRICE_TYPES, normalisePriceType } from '../../config/pricing.js';
import {
  findProductBySku, reserveStock, releaseStock,
  adjustReservedQty, adjustConsumedQty,
} from '../../utils/stockLedger.js';
// The one rule for how a quantity change is split between stock and an indent.
import { allocateLineChange } from '../../utils/bookingAllocation.js';
// The floor under every reduction: units that have already shipped.
import { shippedQtyOf, shippedFloorError } from '../../utils/shippedQuantity.js';
import { recordAudit } from '../../utils/auditLog.js';
import { brandOfProduct } from '../../utils/brandAccess.js';
import { attachCustomerDetails } from '../../utils/customerContact.js';
// The booking's own customer, whose MOQ configuration governs an amendment to
// it — not the staff member making the amendment. See utils/moq.js.
import { loadBookingCustomer } from '../../utils/bookingActor.js';
import { moqError, moqAppliesTo, effectiveMoq, customerMoqValue } from '../../utils/moq.js';
import { containsMatch } from '../../utils/searchQuery.js';
import {
  QTY_EDIT_ACTIONS, buildBookingJourney, journeyTablesHtml,
  openIndentBySku, openIndentsByOrder, openIndentLinesFor, awaitingDecisionByOrder,
} from '../../utils/bookingJourney.js';
import { buildPicklist, picklistBlockedBecause } from './picklist.service.js';
import { runInTransaction } from '../../utils/transaction.js';
import { updateIndentLine, deleteIndentLine } from './indentEdit.service.js';
import { defaultDispatchDate } from '../../utils/dispatchDate.js';
import { settleBooking } from '../../utils/stockSettlement.js';
import {
  buildScheduleMailParts, OPEN_BOOKING_STATUSES as SCHEDULABLE_STATUSES,
} from '../../utils/deliverySchedule.js';
import { reorderLines, updateDetails } from './bookingEdit.service.js';
import { FieldValidationError } from '../../utils/bookingFields.js';
import { setSupplyDate, convertIndent, cancelIndent } from './msilSupply.service.js';
import { requestsForBooking, decideLine, pendingByOrder } from './picklistAccess.service.js';
import { getBookingHistory as readBookingHistory } from './bookingHistory.service.js';
import { listTataDispatches } from './tataDispatches.service.js';
import { baseDispatchQty, liveDispatches } from '../../utils/dispatchBatches.js';

/**
 * GET /sales/tata-dispatches?state=&status=&from=&to=&overdue=1&search=
 *
 * Every Tata booking's partial-dispatch position, and its picklists, for the
 * desk's Tata Dispatches tab. See tataDispatches.service.js.
 */
export const getTataDispatches = async (req, res, next) => {
  try {
    const q = req.query || {};
    const state = ['open', 'completed', 'all'].includes(q.state) ? q.state : 'open';
    const data = await listTataDispatches({
      state,
      status: String(q.status || '').trim(),
      from: String(q.from || '').trim(),
      to: String(q.to || '').trim(),
      overdue: ['1', 'true', 'yes'].includes(String(q.overdue || '').toLowerCase()),
      search: String(q.search || '').trim().slice(0, 100),
    });
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

/**
 * Sales desk: review confirmed bookings, amend them while the PO is pending,
 * then raise the PO — which locks the booking.
 *
 * Sales Users see every customer and every brand (an explicit product decision),
 * so no brand filter is applied here. Route-level `authorize()` keeps everyone
 * else out; each handler re-checks the lock so a stale UI cannot bypass it.
 */

// A booking is a set of Order rows sharing one orderId.
const loadBooking = async (orderId, session = null) => {
  const opts = session ? { session } : {};
  return Order.find({ orderId }, null, opts).sort(LINE_ORDER);
};

/**
 * Refuse a WRITE aimed at a standalone indent booking, with the reason.
 *
 * Every write below loads its rows from `orders` and `assertBookingEditable`
 * answers 404 when there are none. That was unambiguous while a booking with no
 * order rows was also a booking the desk could not see — "not found" was simply
 * true. It is not any more: the desk lists standalone indent bookings now, so a
 * desk user can be looking at one while the server tells them it does not
 * exist.
 *
 * The refusal itself is right and stays: there are no order rows to amend, no
 * confirmed units to put on a PO, and inventing either is exactly what must not
 * happen. Only the explanation changes — 409, because nothing is missing and
 * nothing is locked; the booking has no booked items for this action to act on.
 *
 * Returns true when it has already answered the request.
 */
const denyIfStandalone = async (orderId, res, verb) => {
  const standalone = await loadStandaloneBooking(orderId);
  if (!standalone) return false;
  res.status(409).json({
    success: false,
    message: `Nothing on booking ${orderId} was booked from stock — the whole request is on indent, `
      + `so there are no booked items to ${verb}. Work it from the Indents section instead.`,
  });
  return true;
};

// Audit writing lives in utils/auditLog.js — see recordAudit().

/**
 * One booking, shaped, with its indent balance and full order value attached.
 *
 * Five call sites were each doing the same three awaits, and the one that
 * forgot an option would have shipped a booking whose Total Amount section
 * silently read "not priced". One helper means the whole response shape is
 * decided in a single place.
 */
/**
 * The MOQ rule in force for a booking, for the desk's screen.
 *
 * WHY THE SERVER COMPUTES IT AND THE BROWSER DOES NOT.
 *
 * The answer depends on the CUSTOMER's configuration (utils/moq.js) and on each
 * SKU's Multiple — two things the drawer does not hold: it knows the booking's
 * customer only as an id, and it has no product record for a line that was
 * already saved. The desk would therefore learn about a bad quantity from a 400
 * after pressing Save, which is exactly the "validate on the client too"
 * complaint the requirement raises.
 *
 * So the rule is resolved once, here, where the customer and the products both
 * are, and shipped WITH the booking:
 *
 *   applies   does MOQ apply to this customer at all
 *   value     the customer's own configured Multiple, or null for "per product"
 *   bySku     the effective Multiple for each SKU already on the booking
 *
 * The browser pre-validates against this; the server re-checks every quantity
 * in runUpdateItems regardless, because a payload is a hint and not a guard.
 *
 * DETAIL ONLY. The list response shapes itself a few functions down and does
 * not ask for this — it renders no quantity field, and a product lookup per
 * line per booking would be an N+1 across the whole desk.
 */
const bookingMoq = async (req, rows) => {
  const customer = await loadBookingCustomer(req, rows[0]?.user);
  const applies = moqAppliesTo(customer);
  const bySku = {};
  if (applies) {
    for (const skuCode of [...new Set(rows.map((r) => r.skuCode))]) {
      const product = await findProductBySku(skuCode);
      // A SKU that no longer resolves gets 0 — "no Multiple known" — rather
      // than a guess. The save path will refuse it as an unknown SKU anyway.
      bySku[skuCode] = effectiveMoq(customer, product);
    }
  }
  return { applies, value: customerMoqValue(customer), bySku };
};

/**
 * `boxNumbers` / `msilCodes` are the maps from currentProductFacts(). Either
 * may be supplied on its own: whatever is missing is fetched here, in the one
 * query that serves both. The PO path deliberately supplies an EMPTY box map
 * (the snapshot is the record once the PO is raised) while still letting the
 * MSIL code resolve live — it is a cross-reference to the customer's own part
 * numbering, not a picking instruction, and the desk reconciles on the current
 * one. See utils/msilResolver.js.
 */
const shapedWithValue = async (rows, req, { includePricing, boxNumbers = null, msilCodes = null, productNames = null } = {}) => {
  const indentBySku = await openIndentBySku(rows[0]?.orderId);

  /**
   * The open indent, line by line, for the section under Booking Items.
   *
   * DETAIL ONLY, which is what this helper serves — every caller of it is a
   * single booking. The LIST builds its own shape a few functions down and
   * deliberately does not ask for these: it needs one total per booking, which
   * the batched `openIndentsByOrder` already gives it in a single query.
   *
   * Rated here rather than in `shapeBooking`, which is pure: pricing an indent
   * SKU the booking never carried has to reach the product master. Unrated when
   * the viewer may not see pricing, so the lines carry quantities and no money
   * at all rather than money the response is trusted not to render.
   *
   * `rows` is handed over so each line can be marked STANDALONE — on the indent
   * with no booking row behind it — without a second query for SKUs this
   * function already has in hand. The flag is decided here rather than on the
   * screen; see openIndentLinesFor().
   */
  const indentRaw = await openIndentLinesFor(rows[0]?.orderId, { rows });
  const indent = {
    ...indentRaw,
    lines: includePricing
      ? await valueIndentLines({ rows, lines: indentRaw.lines })
      : indentRaw.lines,
  };

  const facts = (boxNumbers && msilCodes && productNames) ? null : await currentProductFacts(rows);

  return shapeBooking(rows, boxNumbers ?? facts.boxNumbers, {
    includePricing,
    indentBySku,
    indent,
    msilCodes: msilCodes ?? facts.msilCodes,
    productNames: productNames ?? facts.productNames,
    moq: await bookingMoq(req, rows),
    value: includePricing ? await valueBooking({ rows, indentBySku }) : null,
  });
};

/**
 * The open indent, line by line, for a STANDALONE booking's drawer.
 *
 * The same section `shapedWithValue` builds, reached by the other door: there
 * are no order rows to hand `openIndentLinesFor`, so it is called with an empty
 * set. Every line is standalone by construction - there is nothing in Booking
 * Items for any of them to belong to - which is exactly what it reports.
 *
 * Returned as the `Map` the shaper expects, keyed by booking id, so the list
 * path can pass several and the detail path one without two shapes.
 */
const standaloneIndentLines = async (orderId, req) => {
  const raw = await openIndentLinesFor(orderId, { rows: [] });
  if (!raw?.lines?.length) return null;
  const lines = mayPrice(req.user)
    ? await valueIndentLines({ rows: [], lines: raw.lines })
    : raw.lines;
  return new Map([[orderId, { ...raw, lines }]]);
};

/**
 * May this actor see what a customer is charged, and choose it?
 *
 * Asked of every booking response rather than trusted to the client. A role
 * with the booking desk but not view_pricing gets a payload with no money in
 * it — nothing to hide in the UI, because nothing was sent.
 */
const mayPrice = (user) => hasPermission(user, PERMISSIONS.VIEW_PRICING);

const esc = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * The quantity breakdown the customer is shown when a PO is raised.
 *
 * Five figures per SKU, because three different things move a quantity and
 * blurring them is what made this mail wrong before:
 *
 *   onPo   — what the CUSTOMER asked for, indent included (`bookedQty`)
 *   booked — what the booking holds now, after any desk edit (`confirmedQty`)
 *   change — what SALES/ADMIN did, and nothing else
 *   indent — what is STILL open on the indent, read live
 *
 * `change` is measured against the BOOKING-STAGE quantity — what the booking
 * held once stock was checked — not against `bookedQty`. Booking 50 against 2
 * in stock writes bookedQty 50, confirmedQty 2, pendingQty 48 and moves the 48
 * to an indent. Diffing bookedQty against confirmedQty therefore reported
 * "changed from 50 pcs to 2 pcs" on a booking nobody had touched. The automatic
 * split is not an adjustment; it now shows up in the Indent column, where it
 * belongs, and leaves `change` at zero.
 *
 * The audit trail is what proves a desk edit happened. Every edit is written as
 * 'Booking Edited (Sales)' with fromQty/toQty recorded against confirmedQty
 * (see runUpdateItems), so replaying those entries recovers each line's
 * booking-stage quantity exactly. A line with no entry was never edited.
 *
 * Removed lines no longer exist as rows and come from the same trail. A SKU the
 * desk both added and later removed is ignored — the customer never saw it.
 */
// QTY_EDIT_ACTIONS, buildChangeSummary and changeLabel moved to
// utils/bookingJourney.js so every booking mail (confirmation, status, PO)
// can replay the same edit trail. Re-exported here because order.controller
// imports QTY_EDIT_ACTIONS from this module.
export { QTY_EDIT_ACTIONS };

/**
 * `03 Aug 2026` — spelled out, for the reason given in deliveryScheduleMail.js:
 * `toLocaleDateString` renders from whatever ICU data the running Node was
 * built with, so the same mail would word its dates differently after a runtime
 * upgrade.
 */
const MAIL_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtMailDate = (d) => {
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return null;
  return `${String(date.getDate()).padStart(2, '0')} ${MAIL_MONTHS[date.getMonth()]} ${date.getFullYear()}`;
};

const buildPoRaisedEmail = ({
  customerName, orderId, poNumber, summary, journeyHtml,
  scheduleHtml = '', deliveryScheduleDate = null, attachmentNames = [],
}) => {
  // THE CONVERSION EMAIL. Deliberately carries NO booking TAT line: this mail
  // exists only because a PO has been raised, and the 7-day booking turnaround
  // stops applying at that point. Quoting it against a purchase order tells the
  // customer a deadline that is not theirs.
  //
  // From here on the transaction is a Purchase Order, so
  // this mail leads with the PO number — that is the reference the customer will
  // quote from now on. The booking id stays, demoted to a back-reference, purely
  // so they can reconcile which booking became this PO; it is the one mail that
  // legitimately spans both names.
  //
  // The line detail is the shared booking table (utils/bookingJourney.js):
  // booked, confirmed, indent and change in one row per SKU — the same table
  // every booking mail shows.
  return `
    <p>Hi ${esc(customerName)},</p>
    <p>Your booking has been processed and converted into a Purchase Order.
       <strong>PO No. ${esc(poNumber)}</strong> has been raised against it, and
       all further updates will refer to this purchase order.</p>

    <!--email-details--><div style="margin: 18px 0; padding: 14px 18px; background: #f0f6ff; border: 1px solid #cfe0f7; border-radius: 4px;">
      <div style="font-size: 11px; color: #5a7ca8; text-transform: uppercase; letter-spacing: 0.5px;">Purchase Order No.</div>
      <div style="font-size: 22px; font-weight: bold; color: #1a5b9e; font-family: monospace;">${esc(poNumber)}</div>
      <div style="margin-top: 10px; font-size: 11px; color: #5a7ca8; letter-spacing: 0.3px;">
        Raised against booking reference <strong style="font-family: monospace;">${esc(orderId)}</strong>
      </div>
      ${deliveryScheduleDate
      ? `<div style="margin-top: 10px; font-size: 11px; color: #5a7ca8; letter-spacing: 0.3px;">
             Dispatch Date:
             <strong style="color:#1a5b9e;">${esc(fmtMailDate(deliveryScheduleDate))}</strong>
           </div>`
      : ''}
    </div>

    ${summary.changed
      ? `<p><strong>Please note:</strong> our team adjusted some quantities before this purchase order was raised. The adjustments are shown in the Change column below.</p>`
      : ''}

    ${journeyHtml}

    ${/*
       * THE DELIVERY SCHEDULE, in the layout the customer files purchase orders
       * in — every SKU, the ordered quantity, and what has been dispatched and
       * when. The delivery date itself is the "Delivery scheduled from" line in
       * the box above.
       *
       * It does NOT replace the journey table above it, which answers a
       * different question: that one is what the desk CHANGED between the
       * booking and this purchase order, and it is the only place a customer
       * sees a quantity they asked for next to the quantity they are getting.
       * This one is what happens next. Both, or the mail answers half of what
       * the customer opens it to find out.
       */''}
    ${scheduleHtml
      ? `<h3 style="font-family:Arial,sans-serif;font-size:15px;margin:22px 0 8px;color:#1a5b9e;">
           Delivery Schedule
         </h3>
         ${scheduleHtml}`
      : ''}

    ${attachmentNames.length
      ? `<p style="margin-top:12px;font-size:13px;color:#555;">
           The same schedule is attached as ${attachmentNames.map((n) => esc(n)).join(' and ')},
           so you can file it or share it with your team.
         </p>`
      : ''}<!--/email-details-->

    <p>Thank you for your business.</p>
  `;
};

/**
 * Sent to the customer the moment ADMIN OR SALES amends a quantity.
 *
 * The customer can no longer change a booking themselves, so an adjustment they
 * did not make must not wait for the PO mail to surface it — by then the
 * quantities are committed and the conversation is too late. This mail is that
 * notice, and it carries the same booking table every other booking mail
 * shows, so the Change column tells them exactly what moved and by how much.
 */
const buildQuantityAmendedEmail = ({ customerName, orderId, editorName, journeyHtml }) => `
    <p>Hi ${esc(customerName)},</p>
    <p>The quantities on your booking
       <strong style="font-family: monospace;">${esc(orderId)}</strong>
       have been updated by our team${editorName ? ` (${esc(editorName)})` : ''}.</p>

    <!--email-details--><div style="margin: 18px 0; padding: 12px 16px; background: #fff8ec; border: 1px solid #f2d9a8; border-radius: 4px; font-size: 13px; color: #7a5b1e;">
      The <strong>Change</strong> column in the table below shows exactly what was
      adjusted and by how much. Everything else on your booking is unchanged.
    </div>

    ${journeyHtml}<!--/email-details-->

    <p style="font-size: 13px; color: #666;">
      No purchase order has been raised yet — you will receive a separate mail
      when it is. If any of this looks wrong, reply to your usual contact and we
      will put it right before the PO goes out.
    </p>
  `;

// Profile fallback for phone/location — shared with order.controller.

/**
 * The desk's search term, translated for the RESERVATIONS a standalone booking
 * is made of.
 *
 * The same five things are searchable, by a different route on each:
 *
 *   Booking ID    the reservation stores the INDENT id, so the term is
 *                 converted (`BO-2026-42` → `PI-2026-42`) and both are matched
 *                 — a desk searching either id finds the booking.
 *   SKU           on the reservation already.
 *   PO number     likewise, once one is raised against the indent.
 *   Customer /    neither the company, the customer name nor the shop number
 *   Company /     is stamped on a reservation, so these can only be matched
 *   Shop No. /    through the user ids the caller already looked up. That one
 *   SI Team       list covers the customer (`customerId`) and the staff member
 *                 who placed it (`reservedBy`), which is the SI Team column.
 *
 * Null when there is no search, so the caller asks for everything.
 */
const standaloneSearch = (term, matchedUserIds = []) => {
  if (!term) return null;
  const asIndent = new RegExp(term.source.replace(/^BO-/i, 'PI-'), term.flags);
  return {
    $or: [
      { indentNumber: term },
      { indentNumber: asIndent },
      { skuCode: term },
      { poNumber: term },
      ...(matchedUserIds.length
        ? [{ customerId: { $in: matchedUserIds } }, { reservedBy: { $in: matchedUserIds } }]
        : []),
    ],
  };
};

/**
 * GET /api/v1/sales/bookings?status=pending|generated|all&search=
 * Bookings grouped by orderId. Defaults to those still awaiting a PO.
 * `search` matches booking id, SKU, PO number, company, customer name or
 * shop number. Every one of them is a case-insensitive CONTAINS match, so an
 * exact shop number and a fragment of one both find the booking.
 */
export const getBookings = async (req, res, next) => {
  try {
    const scope = String(req.query.status || 'all').toLowerCase();
    const search = String(req.query.search || '').trim();

    const query = {};
    // Case-insensitive "contains", matched literally. Escaping is what lets a
    // real customer name be searched at all: "A.K. Motors (P) Ltd" is a regex
    // syntax error unescaped, and its "." would match any character.
    const term = containsMatch(search);
    /**
     * BY CUSTOMER NAME, as the desk's Customer Name column shows it.
     *
     * That column is read live from the customer's user record (the Customer
     * Master name, else the contact person, see customerNameOf on the desk),
     * not stamped on the booking, so the booking rows alone cannot answer
     * it: the customers whose name matches are looked up first and their
     * bookings joined by `user`. The profile's company rides along because
     * the Company Name column prefers it over the booking's stamped copy.
     *
     * THE SHOP NUMBER IS HERE FOR A DIFFERENT REASON. It IS stamped on the
     * booking rows (matched directly below), but only on rows created once the
     * customer had one on file: an older booking, and every standalone indent,
     * carries nothing, while the Shop No. column still shows a value because
     * it falls back to the master record (shopNumberOf on the desk). Matching
     * the master record here is what makes the search find the rows the column
     * is showing, rather than the subset that happens to be stamped.
     *
     * Looked up ONCE and used twice — the order-backed bookings below and the
     * standalone ones, which have no stamped company or customer name of their
     * own and can only be matched through this list.
     */
    const matchedUserIds = term
      ? (await User.find(
        { $or: [{ customerName: term }, { user: term }, { company: term }, { shopNumber: term }] },
        '_id',
      ).lean()).map((c) => c._id)
      : [];
    if (term) {
      query.$or = [
        { orderId: term },
        { skuCode: term },
        { company: term },
        { poNumber: term },
        // The booking's OWN stamp of the shop, which is what the column shows
        // first. The master-record match above covers the rows that have none.
        { shopNumber: term },
        // The SI Team column: the staff member who placed the booking.
        { createdByName: term },
        ...(matchedUserIds.length ? [{ user: { $in: matchedUserIds } }] : []),
      ];
    }

    const rows = await Order.find(query).sort({ createdAt: -1, ...LINE_ORDER });

    const byBooking = new Map();
    for (const r of rows) {
      if (!byBooking.has(r.orderId)) byBooking.set(r.orderId, []);
      byBooking.get(r.orderId).push(r);
    }

    // One lookup for every row on the screen, not one per booking.
    const { boxNumbers, msilCodes, productNames } = await currentProductFacts(rows);
    const all = await attachCustomerDetails(
      // One indent query for the whole page rather than one per booking - see
      // openIndentsByOrder.
      await (async () => {
        const groups = [...byBooking.values()];
        const indents = await openIndentsByOrder(groups.map((g) => g[0]?.orderId));
        const held = await awaitingDecisionByOrder(groups.map((g) => g[0]?.orderId));
        const picklistPending = await pendingByOrder(groups.map((g) => g[0]?.orderId));
        // Sequential rather than Promise.all: valueBooking only queries for a
        // booking that has an indent SKU its own rows cannot rate, so most
        // iterations touch no database at all.
        const shaped = [];
        for (const b of groups) {
          const indentBySku = indents.get(String(b[0]?.orderId)) ?? new Map();
          shaped.push({
            ...shapeBooking(b, boxNumbers, {
              msilCodes,
              productNames,
              includePricing: mayPrice(req.user),
              indentBySku,
              value: mayPrice(req.user) ? await valueBooking({ rows: b, indentBySku }) : null,
            }),
            // MSIL indent lines waiting for Convert / Cancel (utils/msilSupply.js).
            awaitingDecision: held.get(String(b[0]?.orderId)) || 0,
            // MSIL SKUs whose picklist access request waits for the desk.
            picklistRequests: picklistPending.get(String(b[0]?.orderId)) || 0,
          });
        }
        return shaped;
      })(),
    );

    /*
     * STANDALONE INDENT BOOKINGS — the ones with no order rows at all.
     *
     * A request stock could not cover writes no `Order` row (see
     * `runConfirmBooking`), so `Order.find` above cannot return it and the desk
     * never showed it. They are loaded from the reservations instead and shaped
     * into the SAME booking object, so everything below this line — the counts,
     * the tabs, the sort — treats them identically.
     *
     * No de-duplication is needed and none is done: `standaloneReservationsByBooking`
     * drops every booking id that exists in `orders`, so the two sources
     * partition the desk. A partial booking is shaped from its rows, once.
     */
    const standalone = await attachCustomerDetails(
      await shapeStandaloneBookings(
        await standaloneReservationsByBooking({ match: standaloneSearch(term, matchedUserIds) }),
        { includePricing: mayPrice(req.user) },
      ),
    );
    const everything = [...all, ...standalone];

    // Counts come from the UNFILTERED set (search still applies) so the tabs
    // keep showing the same totals whichever one is selected — otherwise
    // "PO Generated" would read 0 while the Pending tab was open.
    /**
     * AN EXPIRED BOOKING IS NOT A PENDING ONE.
     *
     * "Pending PO" used to mean `!locked`, which swept in every booking whose
     * deadline had already passed — work the desk cannot action, sitting in
     * the queue of work it must. On a desk that triages by that tab, an
     * expired booking is noise at best and a wasted phone call at worst,
     * because the stock behind it has gone back to the pool.
     *
     * So expiry gets its own tab and leaves Pending PO. Nothing is hidden:
     * All Bookings still holds every one of them, and the row carries its own
     * "Expired — stock released" badge wherever it appears.
     */
    const isExpired = (b) => Boolean(b.expiry?.expired);
    /**
     * A CANCELLED BOOKING IS NOT A PENDING ONE EITHER.
     *
     * Exactly the argument made above for expiry, applied to the other way a
     * booking ends. A cancelled booking is unlocked and not expired, so it
     * passed the Pending PO test and sat in the queue of work the desk must
     * do — wearing a "PO Pending" badge, inviting the one phone call nobody
     * should make. Its stock has already gone back to the pool and `raisePo`
     * refuses it, so there has never been anything to action.
     *
     * 'Expired' is here as well as 'Cancelled' because a STANDALONE booking
     * takes its status from its indent and reports that word directly; an
     * order-backed booking the 7-day job closed is stored 'Cancelled' and is
     * caught by `isExpired` above.
     *
     * NOTHING IS HIDDEN: All Bookings still holds every one of them, every tab
     * still counts out of the same set, and the row carries its own Cancelled
     * badge wherever it appears.
     */
    const isClosed = (b) => b.status === 'Cancelled' || b.status === 'Expired';

    const meta = {
      total: everything.length,
      pendingPo: everything.filter((b) => !b.locked && !isExpired(b) && !isClosed(b)).length,
      generated: everything.filter((b) => b.locked).length,
      expired: everything.filter(isExpired).length,
      // How many of the above have nothing booked at all. Its own figure
      // because "requests we cannot fulfil yet" is a thing the desk works
      // through, and it is invisible in the other two. A cancelled one is not
      // a request anybody is waiting on, so it is not counted here.
      standaloneIndents: standalone.filter((b) => !isClosed(b)).length,
      // Bookings with an MSIL picklist access request waiting for a decision.
      picklistRequests: everything.filter((b) => b.picklistRequests > 0).length,
    };

    let bookings = everything;
    if (scope === 'pending') bookings = everything.filter((b) => !b.locked && !isExpired(b) && !isClosed(b));
    else if (scope === 'generated') bookings = everything.filter((b) => b.locked);
    else if (scope === 'expired') bookings = everything.filter(isExpired);
    else if (scope === 'picklist-requests') bookings = everything.filter((b) => b.picklistRequests > 0);

    // Newest first; grouping above loses the sort order of the flat rows.
    bookings.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    res.status(200).json({ success: true, data: bookings, meta });
  } catch (error) {
    next(error);
  }
};

/** GET /api/v1/sales/bookings/:orderId — full detail for the review screen. */
/**
 * The booking exactly as the drawer expects it, order rows or not.
 *
 * Extracted from getBookingDetail so the indent-line endpoints can answer with
 * the SAME payload rather than a second, nearly-identical shape. They have to:
 * an indent edit can change which table a SKU belongs in, and a drawer handed
 * a differently-shaped reply would re-derive its draft from it.
 *
 * Returns null when nothing by that id exists.
 */
const bookingDetailPayload = async (orderId, req) => {
  const rows = await loadBooking(orderId);
  if (!rows.length) {
    /*
     * No order rows is not the same as no booking. A standalone indent
     * booking has none by construction, and the drawer has to open on it -
     * otherwise the desk lists a row it cannot be used to work.
     */
    const standalone = await loadStandaloneBooking(orderId, {
      includePricing: mayPrice(req.user),
      indentLinesByOrder: await standaloneIndentLines(orderId, req),
    });
    if (!standalone) return null;
    return (await attachCustomerDetails([standalone]))[0];
  }
  return (await attachCustomerDetails([
    await shapedWithValue(rows, req, { includePricing: mayPrice(req.user) }),
  ]))[0];
};

export const getBookingDetail = async (req, res, next) => {
  try {
    const data = await bookingDetailPayload(req.params.orderId, req);
    if (!data) return res.status(404).json({ success: false, message: 'Booking not found.' });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /api/v1/sales/bookings/:orderId/picklist
 *
 * The picklist for a booking, or the reason it has none.
 *
 * READ-ONLY and idempotent: it projects the booking as it stands and writes
 * nothing — no stock moves, no state changes, no stored document. Asking
 * again after an amendment therefore returns the amended quantities, and a
 * copy taken before one can never be re-served from the server.
 *
 * The three refusals (no PO yet, cancelled, expired) are enforced HERE and not
 * only on the button that opens the preview. See picklist.service.js.
 */
export const getBookingPicklist = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const rows = (await loadBooking(orderId)).map((r) => r.toObject());
    const blocked = picklistBlockedBecause(rows);
    if (blocked) {
      const { status, ...body } = blocked;
      return res.status(status).json({ success: false, ...body });
    }
    const indentBySku = await openIndentBySku(orderId);
    const indent = [...indentBySku.values()].reduce((n, v) => n + (Number(v) || 0), 0);
    return res.status(200).json({
      success: true,
      data: buildPicklist(rows, { indentQty: indent }),
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /api/v1/sales/bookings/:orderId/history
 *
 * The booking's whole journey in one place — created, indent raised, stock
 * allocated, PO raised, status changes and every later update — each entry
 * saying where it was raised from and by whom. Read-only and built from the
 * records already kept (see bookingHistory.service.js). Same gate as the
 * booking detail; rate tiers only for a caller who may see pricing.
 */
export const getBookingHistory = async (req, res, next) => {
  try {
    const history = await readBookingHistory(req.params.orderId, { includePricing: mayPrice(req.user) });
    if (!history) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }
    res.status(200).json({ success: true, data: history });
  } catch (error) {
    next(error);
  }
};

/**
 * Move the unfulfillable part of a quantity increase to an indent.
 *
 * Mirrors what runConfirmBooking does at booking time: the indent id is the
 * booking id with a PI- prefix, so the edit's remainder lands on the SAME
 * indent the original confirmation would have raised — Indent History shows
 * one indent per booking, not one per edit. An open line for the same SKU is
 * topped up rather than duplicated, because one SKU on one booking is one line
 * of demand however many edits produced it.
 */
const setIndentShortfall = async (row, product, indentQty, session, req) => {
  const opts = session ? { session } : {};
  const indentNumber = `PI-${String(row.orderId).replace(/^[A-Z]+-/, '')}`;
  const openFilter = {
    customerId: row.user,
    skuCode: row.skuCode,
    indentNumber,
    status: { $in: ['Pending', 'Partially Confirmed'] },
  };

  // SET, never increment. The desk's quantity is the line's TOTAL, so this
  // booking's indent for the SKU is exactly the part stock could not cover --
  // editing twice must not stack two shortfalls (2 confirmed + 18 indented on
  // a line the desk had just set to 5 is how that looked in production).
  if (indentQty <= 0) {
    await Reservation.updateMany(
      openFilter,
      { $set: { status: 'Cancelled', expiredAt: new Date() } },
      opts,
    );
    return null;
  }

  const existing = await Reservation.findOneAndUpdate(
    openFilter,
    { $set: { quantity: indentQty } },
    { new: true, ...opts },
  );
  if (existing) return existing;

  const year = new Date().getFullYear();
  // Drawn OUTSIDE the transaction (no session). Every booking increments the
  // same counter document, so inside a transaction any two bookings at the same
  // moment — whatever they were for — conflicted on it, and a burst of them
  // retried until one gave up. A booking that rolls back now leaves a gap in
  // the numbering; numbers only ever needed to be unique.
  const seq = await nextSequence(`reservation-${year}`);
  const now = new Date();
  const [created] = await Reservation.create([{
    reservationId: `RES-${year}-${String(seq).padStart(6, '0')}`,
    customerId: row.user,
    productId: product._id,
    skuCode: row.skuCode,
    msilCode: product.msilCode || null,
    quantity: indentQty,
    reservationDate: now,
    // Indents do not expire — the expiry job only sweeps 'Reserved' — but the
    // schema requires a date, so use the same 7-day stamp the booking flow does.
    expiryDate: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
    status: 'Pending',
    reservedBy: row.user,
    indentNumber,
    poNumber: row.poNumber || null,
  }], opts);
  return created;
};

/**
 * PUT /api/v1/sales/bookings/:orderId/items
 * Body: { lines: [{ id?, skuCode, quantity }] }
 *
 * Replaces the booking's line set. Every difference against the stored rows is
 * applied to inventory in the same transaction:
 *   quantity up   → reserve the delta   (rejected if stock is short)
 *   quantity down → release the excess
 *   SKU changed   → release the old SKU in full, reserve on the new one
 *   line added    → reserve the quantity
 *   line removed  → release the quantity
 *
 * Rejected outright once the PO is generated, unless the caller can override.
 */
const runUpdateItems = async (req, session) => {
  const { orderId } = req.params;
  // Staff work the whole queue; everyone else may only touch their own booking,
  // and only its quantities. See assertMayAmend() below.
  const isStaff = hasPermission(req.user, PERMISSIONS.VIEW_ALL_BOOKINGS);
  const incoming = Array.isArray(req.body?.lines) ? req.body.lines : null;
  if (!incoming) throw Object.assign(new Error('lines must be an array.'), { status: 400 });
  if (incoming.length === 0) {
    throw Object.assign(new Error('A booking must keep at least one line.'), { status: 400 });
  }

  for (const l of incoming) {
    const qty = Number(l.quantity);
    if (!l.skuCode || !Number.isInteger(qty) || qty <= 0) {
      throw Object.assign(
        new Error('Each line needs a skuCode and a whole quantity greater than zero.'),
        { status: 400 },
      );
    }
  }

  // Reject duplicate SKUs — two lines for one SKU makes the stock delta ambiguous.
  const skus = incoming.map((l) => String(l.skuCode).trim());
  if (new Set(skus).size !== skus.length) {
    throw Object.assign(new Error('The same SKU appears more than once. Combine the quantities into one line.'), { status: 400 });
  }

  const existing = await loadBooking(orderId, session);

  // OWNERSHIP FIRST, before the lock. 404 rather than 403, matching
  // getOrderById and the timeline. Order matters: checking the lock first would
  // answer 423 for a real booking and 404 for one that does not exist, and the
  // difference between those two replies is enough to enumerate booking ids
  // from an account that owns none of them.
  if (!isStaff && (existing.length === 0
    || !existing.every((r) => String(r.user) === String(req.user._id)))) {
    throw Object.assign(new Error('Booking not found.'), { status: 404 });
  }

  /**
   * THE TWO BOUNDS ON AN AMENDMENT, both checked here.
   *
   * `itemsOnly` — Sales holds AMEND_BOOKING_POST_PO, which reopens a committed
   * booking's ITEMS and nothing else. Admin still clears the lock outright
   * through OVERRIDE_PO_LOCK. Every other amendment path (reorder, details,
   * a second PO) keeps calling this function without the flag and so keeps
   * refusing Sales exactly as it did before.
   *
   * `checkStatus` — DELIVERED and cancelled bookings are closed to EVERYONE,
   * wildcard included. See AMENDABLE_STATUSES. A dispatched booking is open to
   * amendment (product decision 2026-12-11), bounded instead by the shipped
   * floor below: its quantity may rise, and may fall only as far as the units
   * that have not actually left the building.
   */
  assertBookingEditable(existing, req.user, { itemsOnly: true, checkStatus: true });
  /**
   * AN EXPIRED BOOKING CANNOT BE EDITED BACK TO LIFE.
   *
   * The `checkStatus` flag above already stops a CANCELLED booking, which covers one
   * the settlement job has been through. It does not cover a booking that is
   * past its deadline but still waiting for that run: those rows are still
   * 'PO Received' and were fully editable, so a desk refused a PO could change
   * the quantities and try again. That is the deadline being worked around
   * rather than enforced.
   *
   * Same rule as raisePo, same sentence: the booking is over, and what the
   * customer wants now has to be priced against stock as it stands today.
   */
  const deadlineState = expiryState(existing);
  if (deadlineState.expired) {
    throw Object.assign(new Error(EXPIRED_BOOKING_MESSAGE), { status: 409 });
  }

  /**
   * A cancelled line is settled, not editable.
   *
   * Its stock went back to availability when it was cancelled (`stockState:
   * 'released'`, see utils/stockSettlement.js). Leaving it out of `lines` would
   * read as a removal below and release the same units a SECOND time; carrying
   * it through with a new quantity would re-reserve stock onto a dead line.
   * Both are the double-count this request must never produce, so a cancelled
   * line is simply not something this endpoint acts on, in either direction.
   */
  const cancelled = existing.filter((r) => r.status === 'Cancelled');
  if (cancelled.length) {
    const sent = new Set(incoming.map((l) => (l.id ? String(l.id) : null)).filter(Boolean));
    const touched = cancelled.filter((r) => sent.has(String(r._id)));
    if (touched.length) {
      throw Object.assign(
        new Error(`${touched.map((r) => r.skuCode).join(', ')} ${touched.length === 1 ? 'has' : 'have'} been cancelled and cannot be amended. Add the SKU as a new line instead.`),
        { status: 409 },
      );
    }
  }

  /**
   * The lines this request may act on: everything but the cancelled ones.
   *
   * Used from here down in place of `existing`, because a cancelled row must
   * not be read as a removal by the loop below (which would release its stock
   * for the second time), must not be counted when a customer is told to send
   * every line, and must not become the `template` a newly added line copies
   * its status and addresses from.
   */
  const live = existing.filter((r) => r.status !== 'Cancelled');
  if (live.length === 0) {
    throw Object.assign(new Error('Every line of this booking has been cancelled.'), { status: 409 });
  }

  if (!isStaff) {
    // A customer may revise QUANTITIES on their own booking and nothing else.
    // The desk composes a booking — adds lines, drops them, swaps a SKU for
    // another; letting the same request body do all that on the customer's
    // side would turn "edit my quantity" into "rewrite my order", so each
    // incoming line has to name a row that already exists and carry the SKU it
    // already has, and no row may be left out.
    const byId = new Map(live.map((r) => [String(r._id), r]));
    if (incoming.length !== live.length) {
      throw Object.assign(
        new Error('Send every line of the booking. Lines cannot be added or removed here.'),
        { status: 400 },
      );
    }
    for (const l of incoming) {
      const row = l.id ? byId.get(String(l.id)) : null;
      if (!row) {
        throw Object.assign(
          new Error('Lines cannot be added here — only the quantity of an existing line may be changed.'),
          { status: 400 },
        );
      }
      if (String(l.skuCode).trim() !== row.skuCode) {
        throw Object.assign(
          new Error('The SKU of a line cannot be changed here — only its quantity.'),
          { status: 400 },
        );
      }
    }
  }

  // A line's inward allocations are stock that arrived against its indent, each
  // with its own pick list and status. An edit may not take a line below what
  // they hold, change its SKU or drop it — that would leave allocations
  // describing units the line no longer has.
  for (const row of live) {
    // Plus booking-time units on a Ready-to-Dispatch picklist (those drawn
    // from an inward allocation are already inside it).
    const held = (row.allocations || [])
      .filter((a) => a.status !== 'Cancelled')
      .reduce((n, a) => n + (a.quantity || 0), 0)
      + baseDispatchQty(row);
    if (!held) continue;
    const line = incoming.find((l) => l.id && String(l.id) === String(row._id));
    if (!line || String(line.skuCode).trim() !== row.skuCode || Number(line.quantity) < held) {
      // A Tata partial picklist holds the line's units the same way (dispatched
      // or scheduled), so the same floor applies — named for what it is.
      const onPicklists = (row.allocations || []).some((a) => a.source === 'split' && a.status !== 'Cancelled')
        || liveDispatches(row).length > 0;
      throw Object.assign(
        new Error(`${row.skuCode} has ${held} unit(s) ${onPicklists ? 'on picklists (dispatched or scheduled)' : 'in inward allocations'}; `
          + `it cannot be removed, re-coded or set below ${held}.`),
        { status: 400 },
      );
    }
  }

  // A line whose PO was raised has already left inventory ('consumed'); one
  // still awaiting a PO is merely held ('reserved'). The two need different
  // ledger operations, so dispatch on the row's state rather than assuming.
  const isConsumed = (row) => (row?.stockState ?? 'reserved') === 'consumed';
  const ledgerCtx = {
    workflow: 'sales-desk-edit',
    referenceType: 'booking',
    referenceId: orderId,
    actor: req.user,
    req,
  };
  const giveBack = (product, row, qty) =>
    isConsumed(row)
      ? adjustConsumedQty(product, qty, 0, session, ledgerCtx).then((r) => r.ok)
      : releaseStock(product, qty, session, ledgerCtx);
  const takeFor = (product, row, qty) =>
    isConsumed(row)
      ? adjustConsumedQty(product, 0, qty, session, ledgerCtx).then((r) => r.ok)
      : reserveStock(product, qty, session, ledgerCtx);

  const template = live[0];
  const byId = new Map(live.map((r) => [String(r._id), r]));
  const changes = [];

  // Rows the caller kept, by id. Anything not referenced is a removal.
  const keptIds = new Set(
    incoming.map((l) => (l.id ? String(l.id) : null)).filter(Boolean),
  );

  // ── removals ────────────────────────────────────────────────────────────
  for (const row of live) {
    if (keptIds.has(String(row._id))) continue;
    /**
     * A LINE WHOSE GOODS HAVE SHIPPED CANNOT BE REMOVED.
     *
     * Removal releases the whole confirmed quantity, so on a dispatched line it
     * is the same invention of stock the quantity floor below prevents — in its
     * most complete form. Reduce the line to what shipped, or cancel the
     * booking; both leave a record of what actually went out.
     */
    const shipped = shippedQtyOf(row);
    if (shipped > 0) {
      throw Object.assign(
        new Error(`${shipped} unit(s) of ${row.skuCode} have already been dispatched, `
          + 'so this line cannot be removed from the booking.'),
        { status: 409 },
      );
    }
    // Brand-qualified: the row says which brand it booked. See findProductBySku().
    const product = await findProductBySku(row.skuCode, session, row.brand);
    if (product) await giveBack(product, row, row.confirmedQty || 0);
    /**
     * ── THE LINE'S INDENT GOES WITH THE LINE ──────────────────────────────
     *
     * Removing a line released its RESERVED units and left its open indent
     * standing. An indent holds no stock, so nothing looked wrong in
     * inventory — but `utils/bookingBifurcation.js` reads the LIVE
     * reservation, so the booking went on reporting Pending Indent units for
     * a SKU that is no longer on it. Procurement reads the same figure as
     * real demand and buys against it.
     *
     * This is the identical orphan the SKU-swap branch below already closes,
     * on the path that creates it just as easily. Called unconditionally, so
     * a booking carrying an orphan from before this fix is cleaned up the
     * next time its lines are saved; a filter that matches nothing is a no-op.
     *
     * NOT a stock movement: cancelling an indent releases nothing, because an
     * indent was never holding anything. See §15 of the remediation brief —
     * an audit event and an inventory movement are different things.
     */
    await setIndentShortfall(
      { user: row.user, skuCode: row.skuCode, orderId: row.orderId },
      product,
      0,
      session,
      req,
    );
    changes.push({ type: 'removed', skuCode: row.skuCode, fromQty: row.confirmedQty, toQty: 0 });
    await Order.deleteOne({ _id: row._id }, session ? { session } : {});
  }

  /**
   * ── MOQ, ON THE DESK'S EDITS TOO ────────────────────────────────────────
   *
   * The customer the booking BELONGS TO sets the rule, never the person typing
   * — the desk amending an MSIL customer's booking stays MOQ-exempt, and a
   * regular customer keeps their Multiple whoever moves the quantity. Same
   * decision `updateReservationQuantity` already makes for a selection-list
   * line, and the same module answers it (utils/moq.js), so the Customer MOQ
   * configuration reaches this path without this path knowing the rule.
   *
   * Loaded ONCE per request rather than per line.
   */
  const bookingCustomer = await loadBookingCustomer(req, template.user);

  // ── updates and additions ───────────────────────────────────────────────
  for (const line of incoming) {
    const qty = Number(line.quantity);
    const skuCode = String(line.skuCode).trim();
    const row = line.id ? byId.get(String(line.id)) : null;

    // An existing line names its brand; a newly added one has none to name,
    // so it resolves as it always did. See findProductBySku().
    const product = await findProductBySku(skuCode, session, row?.brand ?? null);
    if (!product) {
      throw Object.assign(new Error(`SKU ${skuCode} not found.`), { status: 400 });
    }

    /**
     * Checked only on a line this request actually MOVES.
     *
     * A booking placed before its SKU carried a Multiple — or before the
     * customer was configured as MOQ Applicable — holds quantities that would
     * fail the rule today. Validating every submitted line would make such a
     * booking uneditable: the desk could not touch line 3 because line 1,
     * which it was not changing, is an awkward number. So an untouched line is
     * left exactly as it is, and a line being changed has to land on a legal
     * quantity.
     */
    const previousTotal = row ? (row.confirmedQty || 0) + (row.pendingQty || 0) : null;
    const moves = !row || String(row.skuCode) !== skuCode || qty !== previousTotal;
    if (moves) {
      const message = moqError(bookingCustomer, product, qty);
      if (message) throw Object.assign(new Error(message), { status: 400 });
    }

    if (!row) {
      // New line. On a locked (already-consumed) booking under admin override
      // the units must leave inventory outright, matching the rest of that
      // booking — `template` carries its settled state.
      if (!(await takeFor(product, template, qty))) {
        throw Object.assign(
          new Error(`Not enough stock for ${skuCode}. Available: ${Math.max(0, product.availableForSale)}, requested: ${qty}.`),
          { status: 409 },
        );
      }
      /*
       * A desk-added line goes to the END of the booking.
       *
       * It was never part of the customer's original request, so it has no
       * position in it — appending is the only honest answer, and it keeps the
       * customer's own sequence intact above it. `nextLineSeq` reads the current
       * maximum for this booking rather than counting rows, because the sequence
       * is deliberately sparse (see models/Order.js) and a count would collide
       * with an existing index.
       */
      const lastLine = await Order.findOne({ orderId: template.orderId })
        .sort({ lineSeq: -1 })
        .select('lineSeq')
        .session(session)
        .lean();
      const nextLineSeq = Number.isFinite(lastLine?.lineSeq) ? lastLine.lineSeq + 1 : 0;

      await Order.create([{
        lineSeq: nextLineSeq,
        // Inherited from the booking, NOT re-read from the customer record: a
        // line added to an existing booking must ship to the same address as
        // the rest of it, even if the customer has since moved.
        shippingAddress: template.shippingAddress || null,
        billingAddress: template.billingAddress || null,
        shopNumber: template.shopNumber || null,
        gstCode: template.gstCode || null,
        orderId: template.orderId,
        brand: brandOfProduct(product),
        user: template.user,
        // The booking's creator, inherited like the rest of its identity: the
        // SI Team column reads the first row, and a desk-added line must not
        // make a booking look as though nobody placed it.
        createdBy: template.createdBy ?? null,
        createdByName: template.createdByName ?? null,
        createdByEmail: template.createdByEmail ?? null,
        createdByRole: template.createdByRole ?? null,
        status: template.status,
        orderTimestamp: template.orderTimestamp,
        company: template.company,
        role: template.role,
        date: template.date,
        skuCode,
        category: Array.isArray(product.category) ? product.category.join(', ') : (product.category || null),
        requestedQty: qty,
        // The customer never booked this line — the sales desk added it. Keeping
        // bookedQty at 0 is what makes "originally booked vs final" meaningful
        // in the PO email.
        bookedQty: 0,
        confirmedQty: qty,
        pendingQty: 0,
        poNumber: template.poNumber,
        /**
         * ── THE NEW LINE JOINS THE BOOKING'S SETTLEMENT STATE ──────────────
         *
         * `takeFor(product, template, qty)` above already moved the stock the
         * way the REST of this booking holds it: reserved while the PO is
         * pending, consumed once it is raised. The row has to SAY so.
         *
         * Without these three fields the row was created with the schema
         * default `stockState: 'reserved'` while its units had actually been
         * consumed — and `stockState` is exactly what settlement guards on
         * (utils/stockSettlement.js). Cancelling the booking afterwards would
         * have taken the 'reserved' branch and run `releaseStock`, moving
         * booked → available for units that were never booked: the quantity
         * would have been added to `availableForSale` out of nothing, breaking
         * `available + booked === total` and overselling the SKU by the size of
         * the added line.
         *
         * Reachable before this change too — an Admin with the lock override
         * could add a line to a committed booking — so this is a latent defect
         * being closed, not one introduced by letting Sales do the same.
         */
        stockState: template.stockState ?? 'reserved',
        stockSettledAt: template.stockSettledAt ?? null,
        poGeneratedAt: template.poGeneratedAt ?? null,
        poGeneratedBy: template.poGeneratedBy ?? null,
        poDate: template.poDate ?? null,
        msilCode: product.msilCode || null,
        boxNo: product.boxNo || null,
        emailId: template.emailId,
        phoneNumber: template.phoneNumber,
        location: template.location,
        remarks: `Line added at the sales desk by ${req.user.user || req.user.email}.`,
      }], session ? { session } : {});
      changes.push({ type: 'added', skuCode, fromQty: 0, toQty: qty });
      continue;
    }

    const oldSku = row.skuCode;
    const oldQty = row.confirmedQty || 0;
    const oldPending = row.pendingQty || 0;
    // The quantity the desk types is the line's TOTAL -- confirmed plus
    // indent. That is what the drawers display and what a person means by
    // "make this line 15": fifteen units for the customer, however stock
    // splits them, never fifteen on top of an indent nobody remembers.
    const oldTotal = oldQty + oldPending;

    // What this line will actually hold from stock once the edit lands.
    let fulfilledQty = qty;

    if (oldSku === skuCode) {
      if (qty === oldTotal) continue; // untouched

      /**
       * ── ONE ALLOCATION RULE, BEFORE AND AFTER THE PO ────────────────────
       *
       * `allocateLineChange` decides the split from the DIRECTION of the
       * change: an increase is offered to the shelf and whatever is left over
       * joins the indent; a decrease cancels indent units first and only then
       * gives reserved units back. See utils/bookingAllocation.js for why the
       * previous "recompute the split from scratch" arithmetic moved stock on
       * a request that was meant to release it.
       *
       * The ONLY thing `stockState` decides here is which primitive carries
       * the units: before the PO they are merely held (`adjustReservedQty`,
       * available <-> booked); after it they have left inventory altogether
       * (`adjustConsumedQty`, available and total together). The business rule
       * on top is identical, which is what makes a post-PO amendment behave
       * the way the desk already expects a pre-PO one to.
       */
      const available = Math.max(0, product.availableForSale);
      const plan = allocateLineChange({
        previousConfirmed: oldQty,
        previousIndent: oldPending,
        newTotal: qty,
        available,
      });
      fulfilledQty = plan.confirmed;
      const indentQty = plan.indent;

      /**
       * ── GOODS THAT HAVE GONE CANNOT COME BACK ───────────────────────────
       *
       * Reducing a consumed line calls adjustConsumedQty, which raises
       * availableForSale AND totalAvailableQuantity: the units are treated as
       * never having left. For units still in the warehouse that is right. For
       * units a courier collected last week it is inventory invented out of
       * nothing, and nothing downstream would notice until a stock count.
       *
       * The line already knows: its own status covers the base quantity, and
       * each allocation carries the status of its own dispatch. See
       * utils/shippedQuantity.js — no new field was needed, only the reading.
       *
       * Refused, not clamped. Silently booking 12 when the desk asked for 5
       * would leave them believing the amendment went through as typed.
       */
      const floorError = shippedFloorError(row, fulfilledQty);
      if (floorError) throw Object.assign(new Error(floorError), { status: 409 });

      if (fulfilledQty !== oldQty) {
        const { ok } = isConsumed(row)
          ? await adjustConsumedQty(product, oldQty, fulfilledQty, session, ledgerCtx)
          : await adjustReservedQty(product, oldQty, fulfilledQty, session, ledgerCtx);
        if (!ok) {
          // Stock moved between the read and the take -- refuse rather than
          // guess again inside one request.
          throw Object.assign(
            new Error(`Not enough stock for ${skuCode}. Available: ${Math.max(0, product.availableForSale)}, requested: ${qty}.`),
            { status: 409 },
          );
        }
      }

      await setIndentShortfall(row, product, indentQty, session, req);
      row.bookedQty = qty;
      row.pendingQty = indentQty;
      if (indentQty > 0) {
        changes.push({
          type: 'quantity-split', skuCode,
          fromQty: oldTotal, toQty: qty,
          confirmed: fulfilledQty, indentQty,
        });
      } else {
        changes.push({ type: 'quantity', skuCode, fromQty: oldTotal, toQty: qty });
      }
    } else {
      /**
       * ── A SHIPPED LINE CANNOT CHANGE WHAT IT SHIPPED ────────────────────
       *
       * The swap below hands the OLD SKU's units back with giveBack(), which
       * is the same credit the quantity floor and the removal guard refuse: on
       * a dispatched line those units are with the customer, and no amount of
       * editing the booking brings them home. It is also incoherent on its own
       * terms — product A left the warehouse, so the line cannot retroactively
       * have been for product B.
       *
       * Checked BEFORE takeFor(), so a refused swap has not touched the new
       * SKU's stock either. See utils/shippedQuantity.js.
       */
      const swapShipped = shippedQtyOf(row);
      if (swapShipped > 0) {
        throw Object.assign(
          new Error(`${swapShipped} unit(s) of ${oldSku} have already been dispatched, `
            + `so this line cannot be changed to ${skuCode}.`),
          { status: 409 },
        );
      }

      // SKU swap: take the new one FIRST, so a failure leaves the original
      // holding intact rather than giving back stock we then cannot re-take.
      if (!(await takeFor(product, row, qty))) {
        throw Object.assign(
          new Error(`Not enough stock for ${skuCode}. Available: ${Math.max(0, product.availableForSale)}, requested: ${qty}.`),
          { status: 409 },
        );
      }
      const oldProduct = await findProductBySku(oldSku, session, row.brand);
      if (oldProduct) await giveBack(oldProduct, row, oldQty);

      /**
       * ── THE OLD SKU'S INDENT GOES WITH THE OLD SKU ──────────────────────
       *
       * `setIndentShortfall` keys its filter on the row's CURRENT skuCode, so
       * the same-SKU branch above can never reach an indent raised against a
       * SKU this line has just stopped carrying. Nothing else on the desk
       * closes it either: an indent is a reservation, and the only paths that
       * cancel one are this function and the booking-level close.
       *
       * Left open, those units stay on the booking for ever. They are counted
       * as Pending Indent by utils/bookingBifurcation.js - which reads the
       * LIVE reservation, correctly - so the desk card reports a total the
       * customer never ordered: book 100 of C against 70 in stock, swap the
       * line to D, and the booking reads 130 = 100 allocated + 30 pending on a
       * SKU nobody wants. The same 30 reaches the SKU-wise split, where
       * procurement reads it as real demand, and the drawer flags the line
       * `standalone` - "stock covered none of this SKU" - which is a true
       * sentence about a line that was abandoned, not one that was short.
       *
       * It never healed on its own: re-saving the line reset `pendingQty` and
       * left the reservation behind, so the booking card and the All Bookings
       * quantity column then disagreed with each other on one screen.
       *
       * Called unconditionally rather than under `oldPending > 0`, so a
       * booking already carrying an orphan from before this fix is cleaned up
       * the next time its line is touched. A filter that matches nothing is a
       * no-op.
       */
      await setIndentShortfall(
        { user: row.user, skuCode: oldSku, orderId: row.orderId },
        oldProduct,
        0,
        session,
        req,
      );
      /*
       * And the row's own snapshot. `oldTotal` on the NEXT edit is
       * `confirmedQty + pendingQty`, so a shortfall left here would make the
       * following save read the line as larger than it is and compute its
       * delta from a quantity the customer never asked for.
       *
       * Zero is right rather than merely safe: the swap branch takes the new
       * SKU in full or throws (`takeFor` above), so a line that survives to
       * here holds no shortfall on the SKU it now carries.
       */
      row.pendingQty = 0;

      changes.push({ type: 'sku', skuCode, fromSku: oldSku, toSku: skuCode, fromQty: oldQty, toQty: qty });
    }

    row.skuCode = skuCode;
    row.msilCode = product.msilCode || null;
    row.boxNo = product.boxNo || null;
    row.category = Array.isArray(product.category) ? product.category.join(', ') : (product.category || null);
    row.confirmedQty = fulfilledQty;
    row.requestedQty = fulfilledQty; // kept equal to confirmedQty, as runConfirmBooking does
    await row.save(session ? { session } : {});
  }

  const updated = await loadBooking(orderId, session);
  return { updated, changes };
};

export const updateBookingItems = async (req, res, next) => {
  try {
    // Before the transaction: a standalone indent booking has no lines to
    // amend, and saying so is more use than "Booking not found" about a
    // booking the desk is showing. See denyIfStandalone.
    if (await denyIfStandalone(req.params.orderId, res, 'amend')) return;

    // Stock and lines in one transaction; a write conflict with a booking of
    // the same SKU is retried, ledger postings wait for the commit. See
    // utils/transaction.js.
    const result = await runInTransaction(
      (session) => runUpdateItems(req, session),
      { label: 'updateBookingItems' },
    );

    const { updated, changes } = result;

    if (changes.length) {
      // Desk edits and customer edits are recorded under different actions —
      // see QTY_EDIT_ACTIONS. Both feed the quantity history; only the desk's
      // reach the Change column of the PO mail.
      const byCustomer = !hasPermission(req.user, PERMISSIONS.VIEW_ALL_BOOKINGS);
      await recordAudit(
        req.user,
        byCustomer ? QTY_EDIT_ACTIONS.customer : QTY_EDIT_ACTIONS.desk,
        `Booking ${req.params.orderId}: ` +
        changes.map((c) =>
          c.type === 'sku' ? `${c.fromSku} → ${c.toSku} (qty ${c.fromQty} → ${c.toQty})`
            : c.type === 'quantity' ? `${c.skuCode} qty ${c.fromQty} → ${c.toQty}`
              : c.type === 'quantity-split' ? `${c.skuCode} qty ${c.fromQty} → ${c.toQty} (${c.confirmed} confirmed, ${c.indentQty} on indent)`
                : c.type === 'added' ? `added ${c.skuCode} x${c.toQty}`
                  : `removed ${c.skuCode} x${c.fromQty}`,
        ).join('; '),
        req,
        { meta: { orderId: req.params.orderId, changes } },
      );

      io.emit('booking-updated', { orderId: req.params.orderId });

      // TELL THE CUSTOMER. Quantity edits are Admin/Sales-only, so every one
      // of them is a change made TO the customer's booking without them — the
      // notice cannot wait for the PO mail, which only goes out once the
      // quantities are already committed.
      //
      // Fire-and-forget, and wrapped: the edit and its stock movement are
      // already committed, so a mail failure must not fail the request or roll
      // anything back.
      (async () => {
        const owner = updated[0]?.user;
        if (!owner) return;
        const customer = await User.findById(owner).lean();
        const to = customer?.email || updated[0].emailId;
        if (!to || customer?.preferences?.emailNotifications === false) return;

        const journey = await buildBookingJourney({ orderId: req.params.orderId, rows: updated });
        const body = buildQuantityAmendedEmail({
          customerName: customer?.user || customer?.company || updated[0].company || 'Customer',
          orderId: req.params.orderId,
          editorName: req.user.user || req.user.email || null,
          journeyHtml: journeyTablesHtml(journey, { audience: 'customer' }),
        });
        // Copied to the staff member who placed the booking, if the desk did.
        await sendEmail(to, `Quantities updated on your booking ${req.params.orderId}`, body, {
          cc: bookingCc(customer, updated),
          emailKey: 'booking.quantityUpdated',
          context: {
            customerName: customer?.user || customer?.company || updated[0].company || 'Customer',
            customerEmail: to,
            company: customer?.company || updated[0].company || '',
            orderId: req.params.orderId,
            editorName: req.user.user || req.user.email || '',
          },
        });
      })().catch((e) =>
        console.error('[updateBookingItems] quantity-change email failed:', e.message));

      // Splits are worth a nudge of their own: the customer asked for a
      // quantity and got part of it, and silence here reads as "it worked".
      const splits = changes.filter((c) => c.type === 'quantity-split');
      if (splits.length) {
        const owner = result.updated[0]?.user;
        if (owner) {
          notifyUser(owner, {
            title: 'Quantity moved to indent',
            message: splits
              .map((s) => `${s.skuCode}: quantity set to ${s.toQty} — ${s.confirmed} confirmed, ${s.indentQty} on indent (stock short).`)
              .join(' '),
            type: 'reservation',
          }).catch((e) => console.error('[updateBookingItems] split notification failed:', e.message));
        }
      }
    }

    res.status(200).json({
      success: true,
      data: (await attachCustomerDetails([
        await shapedWithValue(updated, req, { includePricing: mayPrice(req.user) }),
      ]))[0],
      changes,
    });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    next(error);
  }
};

/**
 * POST /api/v1/sales/bookings/:orderId/po
 * Body: { poNumber? }  — omitted means auto-generate PO-YYYY-######.
 *
 * Stamps every row of the booking and locks it.
 */
export const raisePo = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const rows = await loadBooking(orderId);
    if (!rows.length && await denyIfStandalone(orderId, res, 'raise a PO against')) return;
    // Re-uses the edit guard: an already-raised PO cannot be overwritten by a
    // second raise unless the caller can override the lock.
    assertBookingEditable(rows, req.user);
    if (rows.every((r) => r.status === 'Cancelled')) {
      /**
       * An EXPIRED booking gets the expiry sentence, not the cancellation one.
       * Both are cancelled rows by the time they reach here, and the difference
       * matters to whoever is reading it: a desk cancellation is a decision
       * somebody made and might undo, while an expiry means the stock has gone
       * back to the pool and the only way forward is a fresh booking at today's
       * availability. "This booking has been cancelled" invites exactly the
       * wrong next step.
       */
      const state = expiryState(rows);
      return res.status(409).json({
        success: false,
        message: state.expired
          ? EXPIRED_BOOKING_MESSAGE
          : 'This booking has been cancelled, so a PO can no longer be raised against it.',
        expired: state.expired,
      });
    }
    /**
     * THE DEADLINE, CHECKED AGAINST THE CLOCK RATHER THAN AGAINST THE JOB.
     *
     * A booking eight days old whose settlement run has not happened yet is
     * past its deadline whatever its status field still says. Checking here
     * closes the window between the deadline and the nightly job, in which a
     * PO could be raised against stock the job was about to release.
     *
     * Answered here rather than by throwing assertNotExpired(): a thrown error
     * reaches the shared error middleware, which renders status and message
     * and drops everything else — so the `expired` flag the desk reads to
     * swap its dialog for "create a new booking" never arrived. The rule still
     * lives in utils/bookingLock.js; only the reply is written here.
     *
     * Not overridable — see assertNotExpired() for why no permission makes
     * re-committing released stock safe.
     */
    const deadline = expiryState(rows);
    if (deadline.expired) {
      return res.status(409).json({
        success: false,
        message: EXPIRED_BOOKING_MESSAGE,
        expired: true,
        expiry: deadline,
      });
    }

    let poNumber = String(req.body?.poNumber || '').trim();
    if (isPlaceholderPo(poNumber)) {
      const year = new Date().getFullYear();
      const seq = await nextSequence(`po-${year}`);
      poNumber = `PO-${year}-${String(seq).padStart(6, '0')}`;
    } else {
      // A manually entered PO must be unique across other bookings.
      const clash = await Order.findOne({ poNumber, orderId: { $ne: orderId } });
      if (clash) {
        return res.status(409).json({
          success: false,
          message: `PO Number ${poNumber} is already used by booking ${clash.orderId}.`,
        });
      }
    }

    const now = new Date();

    // Re-stamp the box numbers from the product master before the PO is
    // committed. Each row carries the box number that was mapped when the line
    // was BOOKED, which can be weeks old; if an admin has since re-boxed the
    // SKU, the PO must quote where the goods are now or the warehouse picks the
    // wrong shelf. This is the point at which the snapshot stops being stale
    // data and becomes the record of what was ordered, so it is the point at
    // which it has to be right.
    const boxNumbers = await currentBoxNumbers(rows);
    const reBoxed = [];
    for (const row of rows) {
      const current = boxNumbers.get(boxKey(row.skuCode, row.brand));
      // `undefined` means the product could not be resolved at all — leave the
      // existing snapshot alone rather than blanking it.
      if (current === undefined || current === (row.boxNo || null)) continue;
      reBoxed.push({ skuCode: row.skuCode, from: row.boxNo || null, to: current });
      await Order.updateOne({ _id: row._id }, { $set: { boxNo: current } });
    }

    const {
      customerName,
      phoneNumber,
      location,
      shippingAddress,
      billingAddress,
      shopNumber,
      gstCode,
      vendorCode,
      poDate,
      paymentTerm,
      promiseDate,
      deliveryScheduleDate,
    } = req.body || {};

    /**
     * ── The delivery schedule date, set as the PO is raised ─────────────────
     *
     * DELIBERATELY NOT promiseDate, which is collected two fields above it on
     * the same screen and means something else. `promiseDate` is a BOOKING-LEVEL
     * commitment written to `promiseDate`/`supplyByDate`, printed on the pick
     * list as "Supply By" and read by every consumer as one date for the whole
     * order. The delivery schedule is PER SKU LINE — that is the entire point of
     * `Order.scheduledDate`, and why the model has a separate field for it
     * rather than overloading the promise (see the note there).
     *
     * What this screen collects is the OPENING position: one date applied across
     * every line, because at the moment a PO is raised the desk has one date and
     * has not yet had to split it. From there the Delivery schedule panel on the
     * booking refines individual lines, and each refinement re-mails the
     * customer. Collecting it here rather than making the desk raise the PO and
     * then go to a second screen is what makes "raise a PO with a delivery date"
     * one action instead of two.
     *
     * Validated the same way `scheduleBooking` validates its dates, and for the
     * same reason: a date in the past is not a schedule, it is a typo, and it is
     * about to be emailed to the customer as a commitment.
     */
    let scheduleDate = null;
    if (deliveryScheduleDate) {
      scheduleDate = new Date(deliveryScheduleDate);
      if (Number.isNaN(scheduleDate.getTime())) {
        return res.status(400).json({
          success: false,
          message: 'The delivery schedule date could not be read.',
        });
      }
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      if (scheduleDate < startOfToday) {
        return res.status(400).json({
          success: false,
          message: 'The delivery schedule date cannot be in the past — it is what the customer is told to expect.',
        });
      }
    }

    const setFields = {
      poNumber,
      poGeneratedAt: now,
      poGeneratedBy: req.user._id,
    };
    if (customerName) setFields.company = customerName;
    // Contact pair for the pick list, which prints location and phone together
    // for whoever carries it to the customer. Both are stamped on every row of
    // the booking so a row read on its own still carries them.
    if (phoneNumber !== undefined) setFields.phoneNumber = String(phoneNumber).trim() || null;
    if (location !== undefined) setFields.location = String(location).trim() || null;
    if (shippingAddress) setFields.shippingAddress = shippingAddress;
    if (billingAddress) setFields.billingAddress = billingAddress;
    if (shopNumber) setFields.shopNumber = shopNumber;
    if (gstCode) setFields.gstCode = gstCode;
    if (vendorCode) setFields.vendorCode = vendorCode;
    if (poDate) setFields.poDate = new Date(poDate);
    if (paymentTerm) setFields.paymentTerm = paymentTerm;
    if (promiseDate) {
      setFields.promiseDate = new Date(promiseDate);
      setFields.supplyByDate = new Date(promiseDate);
    }

    /*
     * Stamp the PO and consume the stock in ONE transaction that re-reads the
     * booking. The 7-day job may be cancelling this very booking: whichever
     * commits first wins, and the other, on its retry, sees the result — a PO
     * on a booking the job then leaves alone, or a cancelled booking this
     * request then refuses. See utils/stockSettlement.js.
     *
     * Raising the PO commits the goods: the reserved units leave inventory for
     * good (total and booked both drop), here rather than at the nightly job.
     */
    const stamped = await runInTransaction(async (session) => {
      const opts = session ? { session } : {};
      const fresh = await Order.find({ orderId }, null, opts).lean();
      if (fresh.every((r) => r.status === 'Cancelled')) {
        return { blocked: expiryState(fresh).expired ? 'expired' : 'cancelled' };
      }
      /**
       * CHECKED AGAIN ON THE RE-READ, because the settlement job may have
       * cancelled this booking between the guard above and this transaction.
       * The job's own precheck is the mirror image of this, so whichever
       * commits first wins and the loser sees the result rather than acting on
       * a stale read. Without it, a PO raised at 03:52:59 against a booking
       * expired at 03:53:00 would consume units that had just been released
       * back to the pool.
       */
      if (expiryState(fresh).expired) return { blocked: 'expired' };
      await Order.updateMany({ orderId }, { $set: setFields }, opts);
      return settleBooking({
        orderId,
        action: 'consume',
        session,
        ctx: { workflow: 'po-raise', referenceType: 'booking', referenceId: orderId, actor: req.user, req },
      });
    }, { label: 'raisePo' });
    if (stamped.blocked) {
      return res.status(409).json({
        success: false,
        message: stamped.blocked === 'expired'
          ? EXPIRED_BOOKING_MESSAGE
          : 'This booking has been cancelled, so a PO can no longer be raised against it.',
        expired: stamped.blocked === 'expired',
      });
    }

    /*
     * A SEPARATE WRITE, SCOPED BY STATUS, rather than another key in setFields.
     *
     * Everything in setFields is a fact about the purchase order and belongs on
     * every row of it, cancelled and delivered rows included — that is the
     * record of what was ordered. A delivery date is not a fact, it is a
     * PROMISE, and promising a delivery on a line that has already been
     * delivered or called off is telling the customer to expect goods they have
     * had, or that nobody is sending. The same three statuses `scheduleBooking`
     * confines itself to, so the two paths cannot disagree about which lines can
     * carry a date.
     */
    /*
     * EVERY PO LEAVES WITH A DISPATCH DATE, counted from the day the BOOKING
     * WAS CONFIRMED (reverted to that basis 2026-11-24, at the client's
     * request; it was briefly the PO day - see below).
     *
     * The desk's own date still wins when it typed one - that field is two
     * lines up on the same dialog, it is validated against today, and silently
     * replacing a date a human just chose would make the dialog a liar.
     *
     * Otherwise the date is `orderTimestamp` + 3: the same figure confirmation
     * already stamped on the line (utils/dispatchDate.js), re-derived here only
     * so that a line which never got one - a booking taken before dispatch
     * dates existed, or a PO raised through the other route - cannot reach the
     * customer with an empty DISPATCH DATE column.
     *
     * BECAUSE IT IS DERIVED FROM THE LINE'S OWN BOOKING DAY IT IS IDEMPOTENT.
     * Raising, amending or re-raising a PO recomputes the same date, so the
     * figure in the system, in the mail and on the attachments is one date per
     * line for the life of the booking.
     *
     * WHAT THIS GIVES UP, DELIBERATELY. Between 2026-11-23 and 2026-11-24 this
     * was counted from the PO day instead, because a booking that sat a
     * fortnight waiting for its PO mails a dispatch date that has already gone
     * past. That is still true: the client has asked for booking + 3 as the one
     * rule, so an old booking's PO will quote a past date, and the desk's own
     * date field on this dialog is the way to correct it.
     *
     * `scheduledBy` stays null on the derived date: null means SYSTEM here, and
     * the Delivery schedule panel distinguishes a date the desk chose from one
     * the portal defaulted. Attributing this one to whoever clicked Confirm
     * would claim a decision they did not make. It is also the test for "did a
     * human choose this" below - a date the desk set by hand on the Delivery
     * schedule panel is left exactly as it is.
     */
    const deskPicked = Boolean(scheduleDate);
    if (deskPicked) {
      await Order.updateMany(
        { orderId, status: { $in: SCHEDULABLE_STATUSES } },
        { $set: { scheduledDate: scheduleDate, scheduledBy: req.user._id, scheduledAt: now } },
      );
    } else {
      // Per line, because the date is a function of each line's own booking day.
      // In practice every line of a booking is confirmed in the same instant and
      // they all land on one date; deriving per line is what guarantees that
      // rather than assuming it.
      const schedulable = await Order.find(
        { orderId, status: { $in: SCHEDULABLE_STATUSES }, scheduledBy: null },
        '_id orderTimestamp createdAt',
      ).lean();
      if (schedulable.length) {
        await Order.bulkWrite(schedulable.map((line) => ({
          updateOne: {
            filter: { _id: line._id },
            update: {
              $set: {
                scheduledDate: defaultDispatchDate(line.orderTimestamp || line.createdAt || now),
                scheduledBy: null,
                scheduledAt: now,
              },
            },
          },
        })));
      }
    }

    /**
     * The price this customer is being given.
     *
     * The desk sends a price TYPE and the server looks the rate up; an amount
     * posted by a client would be an amount a client chose. Applied only when
     * the caller may price at all — a role that can raise a PO but does not
     * hold view_pricing has its `priceType` ignored rather than obeyed.
     *
     * Omitting the field leaves the booking unpriced, which is what every PO
     * raised before this feature existed is. It can be priced afterwards
     * through PUT .../pricing without reopening the booking.
     */
    let pricing = null;
    if (mayPrice(req.user) && req.body?.priceType !== undefined) {
      pricing = await applyPricing({
        orderId, rows, priceType: req.body.priceType, actor: req.user,
      });
    }

    // The stock was consumed with the PO stamp above.

    const updated = await loadBooking(orderId);

    await recordAudit(
      req.user,
      'PO Generated',
      `PO ${poNumber} raised for booking ${orderId} by ${req.user.user || req.user.email}. `
      + `Booking is now locked.`
      + (reBoxed.length
        ? ` ${reBoxed.length} line(s) picked up a box number changed since booking.`
        : '')
      // The price offered is part of what was agreed, so it belongs in the
      // trail beside the lock rather than only on the rows it was written to.
      + (pricing?.priceType
        ? ` Priced at the ${pricing.priceTypeLabel} rate — ${pricing.pricedLines} of ${pricing.lines} line(s) rated.`
        : '')
      // A delivery date given to the customer is a commitment, so it goes on
      // the trail beside the lock and the price rather than only on the rows.
      + (scheduleDate
        ? ` Delivery scheduled from ${scheduleDate.toISOString().slice(0, 10)}.`
        : ''),
      req,
      {
        meta: {
          orderId, poNumber, poGeneratedAt: now, reBoxed,
          priceType: pricing?.priceType ?? null,
          // No amount: the audit log is shared with the Employee Portal, whose
          // HRMS audit screen shows it to roles without pricing access. The
          // amounts are on the order rows, behind view_pricing.
          pricedLines: pricing?.pricedLines ?? null,
          deliveryScheduleDate: scheduleDate,
        },
      },
    );

    // Tell the customer their PO is through — in-app, and by email with a
    // line-by-line account of anything the sales desk changed.
    const journey = await buildBookingJourney({ orderId, rows: updated });
    const summary = journey.summary;

    if (updated[0]?.user) {
      notifyUser(updated[0].user, {
        title: 'Purchase Order Raised',
        message: summary.changed
          ? `Purchase Order ${poNumber} has been raised. Some quantities were adjusted — see your email.`
          : `Purchase Order ${poNumber} has been raised and is now being processed.`,
        type: 'order',
      });

      const customer = await User.findById(updated[0].user).lean();
      const to = customer?.email || updated[0].emailId;
      if (to && customer?.preferences?.emailNotifications !== false) {
        /*
         * The whole mail — body table and both attachments — is assembled off
         * the request path.
         *
         * The PO is already committed and the response is already owed to the
         * desk; rendering a spreadsheet and a PDF is tens of milliseconds of
         * work that the person who clicked "Confirm & lock" should not wait on,
         * and a font that will not load or a booking large enough to be slow
         * must not be able to fail a purchase order that has already deducted
         * stock. Fire-and-forget, exactly as the mail already was — the `await`
         * has simply moved inside it.
         */
        (async () => {
          const parts = await buildScheduleMailParts(orderId, { customer, rows: updated });

          /*
           * THE DISPATCH DATE IS PRINTED ONCE ON THIS MAIL, NOT TWICE.
           *
           * The schedule table below carries every live line of the booking
           * with its own dispatch date, in the layout the customer files
           * purchase orders in — it is the document this mail exists to
           * deliver. The journey table's own Dispatch Date column would repeat
           * those dates a few inches above it from the same `scheduledDate`
           * field, so it is dropped HERE and nowhere else: the confirmation and
           * status mails have no schedule table and keep their column.
           *
           * Conditional on the table actually being there. `tableHtml` is empty
           * when the schedule doc could not be built — every line cancelled —
           * and suppressing the column then would leave the mail saying nothing
           * at all about when anything leaves.
           */
          const hasScheduleTable = Boolean(parts.tableHtml);

          const body = buildPoRaisedEmail({
            // The account's own name leads; the contact and the company stay
            // behind it for legacy records that carry no `customerName`.
            customerName: customer?.customerName || customer?.user || customer?.company
              || updated[0].company || 'Customer',
            orderId,
            poNumber,
            summary,
            journeyHtml: journeyTablesHtml(journey, {
              audience: 'customer',
              dispatchDates: !hasScheduleTable,
            }),
            scheduleHtml: parts.tableHtml,
            deliveryScheduleDate: parts.doc?.deliveryScheduleDate ?? null,
            attachmentNames: parts.attachments.map((a) => a.filename),
          });
          // Subject names the PURCHASE ORDER, not the booking: this is the mail
          // that tells the customer the reference has changed, and every mail
          // after it uses the PO number.
          const subject = summary.changed
            ? `Your Purchase Order #${poNumber} has been raised — items adjusted`
            : `Your Purchase Order #${poNumber} has been raised`;

          await sendEmail(to, subject, body, {
            // Copied to the staff member who placed the booking, if the desk did.
            cc: bookingCc(customer, updated),
            ...(parts.attachments.length ? { attachments: parts.attachments } : {}),
            emailKey: 'po.raised',
            context: {
              customerName: customer?.customerName || customer?.user || customer?.company
                || updated[0].company || 'Customer',
              customerEmail: to,
              company: customer?.company || updated[0].company || '',
              orderId,
              poNumber,
            },
          });
        })().catch((e) => console.error('[raisePo] email error', e));
      }
    }

    io.emit('po-generated', { orderId, poNumber });

    res.status(200).json({
      success: true,
      data: (await attachCustomerDetails([
        await shapedWithValue(updated, req, { includePricing: mayPrice(req.user), boxNumbers: new Map() }),
      ]))[0],
    });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    next(error);
  }
};

/**
 * GET /api/v1/sales/bookings/:orderId/pricing
 *
 * Every tier price for every line of this booking, and what each tier would
 * total. THE INTERNAL VIEW — this is the one response in the application that
 * carries more than one price for a SKU, which is why its route is the only one
 * behind view_pricing and why nothing else calls quoteBooking().
 *
 * Read-only. Choosing a tier is the PUT below, or the PO dialog.
 */
export const getBookingPricing = async (req, res, next) => {
  try {
    const rows = await loadBooking(req.params.orderId);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const quote = await quoteBooking(rows);
    res.status(200).json({
      success: true,
      data: {
        orderId: req.params.orderId,
        customer: rows[0].company || null,
        locked: rows.some((r) => Boolean(r.poGeneratedAt)) || Boolean(rows[0].poNumber && rows[0].poNumber !== '-'),
        // What is on the booking NOW, so the dialog opens on the current
        // choice rather than making the desk remember it.
        current: pricingSummary(rows),
        ...quote,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/v1/sales/bookings/:orderId/pricing   { priceType }
 *
 * Set — or change, or clear — the tier this customer is being offered.
 *
 * DELIBERATELY NOT BLOCKED BY THE PO LOCK, which every other write on a raised
 * booking is. The lock exists to freeze WHAT IS BEING SUPPLIED: quantities,
 * SKUs, line composition. A price is not that, and two ordinary cases need this
 * to work after the PO exists — every PO raised before this feature shipped is
 * unpriced, and a tier chosen in error has to be correctable without reopening
 * a locked booking. It is confined to view_pricing holders and every change is
 * audited with the old and new tier.
 *
 * `priceType: null` clears the pricing.
 */
export const setBookingPricing = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const rows = await loadBooking(orderId);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const raw = req.body?.priceType ?? null;
    const priceType = normalisePriceType(raw);
    // Blank and null mean "clear it". Anything else that does not resolve is a
    // mistake worth refusing rather than silently treating as a clear.
    if (raw !== null && String(raw).trim() !== '' && !priceType) {
      return res.status(400).json({
        success: false,
        message: `"${raw}" is not a price type. Use one of: ${PRICE_TYPES.map((t) => t.label).join(', ')}.`,
      });
    }

    const before = pricingSummary(rows);
    const result = await applyPricing({ orderId, rows, priceType, actor: req.user });

    await recordAudit(
      req.user,
      'Booking Priced',
      priceType
        ? `Booking ${orderId} priced at the ${result.priceTypeLabel} rate`
          + (before?.priceType && before.priceType !== priceType
            ? ` (was ${before.priceTypeLabel})` : '')
          + `. ${result.pricedLines} of ${result.lines} line(s) rated.`
        : `Pricing removed from booking ${orderId}`
          + (before?.priceType ? ` (was ${before.priceTypeLabel}).` : '.'),
      req,
      {
        meta: {
          orderId,
          from: before?.priceType ?? null,
          to: result.priceType,
          // No amount — see the note on the PO audit entry above.
          pricedLines: result.pricedLines,
          unpricedLines: result.unpricedLines,
        },
      },
    );

    const updated = await loadBooking(orderId);
    res.status(200).json({
      success: true,
      data: (await attachCustomerDetails([
        await shapedWithValue(updated, req, { includePricing: true }),
      ]))[0],
      pricing: result,
    });
  } catch (error) {
    next(error);
  }
};


/**
 * PUT /api/v1/sales/bookings/:orderId/pricing/manual   { prices: { [lineId]: unitPrice } }
 *
 * The desk's own rates, typed into the booking's line table when no price tier
 * is chosen ("No pricing"). Saved onto each order row as its unitPrice with the
 * `manual` marker, so the totals, the PO and the picklist all use them exactly
 * as they use a tier's rates.
 *
 * Same gate and the same reasoning about the PO lock as setBookingPricing: a
 * price is not what is being supplied, so it stays correctable after the PO.
 */
export const setBookingManualPricing = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const rows = await loadBooking(orderId);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }
    const prices = req.body?.prices;
    if (!prices || typeof prices !== 'object' || Array.isArray(prices)) {
      return res.status(400).json({ success: false, message: 'Send the rates as { prices: { lineId: unitPrice } }.' });
    }

    const before = pricingSummary(rows);
    let result;
    try {
      result = await applyManualPricing({ orderId, rows, prices, actor: req.user });
    } catch (error) {
      if (error.statusCode === 400) {
        return res.status(400).json({ success: false, message: error.message });
      }
      throw error;
    }

    await recordAudit(
      req.user,
      'Booking Priced',
      result.priceType
        ? `Booking ${orderId} priced manually`
          + (before?.priceType && before.priceType !== result.priceType
            ? ` (was ${before.priceTypeLabel})` : '')
          + `. ${result.pricedLines} of ${result.lines} line(s) rated.`
        : `Pricing removed from booking ${orderId}`
          + (before?.priceType ? ` (was ${before.priceTypeLabel}).` : '.'),
      req,
      {
        meta: {
          orderId,
          from: before?.priceType ?? null,
          to: result.priceType,
          prices,
          // No amount — see the note on the PO audit entry above.
          pricedLines: result.pricedLines,
          unpricedLines: result.unpricedLines,
        },
      },
    );

    const updated = await loadBooking(orderId);
    res.status(200).json({
      success: true,
      data: (await attachCustomerDetails([
        await shapedWithValue(updated, req, { includePricing: true }),
      ]))[0],
      pricing: result,
    });
  } catch (error) {
    next(error);
  }
};


// ---------------------------------------------------------------------------
// Line order and header details
// ---------------------------------------------------------------------------

/**
 * The rules for both live in `bookingEdit.service.js`, not here.
 *
 * This module imports `io` from `server.js`, and `server.js` mounts
 * `order.routes.js`, which imports back from this module. That cycle makes this
 * file impossible to import from a test — which is why the existing suites
 * assert on its SOURCE TEXT rather than calling anything. Keeping the rules in
 * a module free of that cycle is what lets them be tested by being run.
 *
 * What stays here is what a controller should own: the socket broadcast and the
 * response shape.
 */

/** Errors from the service already carry `.status`; pass them through unchanged. */
const sendServiceError = (error, res, next) => {
  if (error instanceof FieldValidationError) {
    return res.status(400).json({ success: false, message: error.message, field: error.field });
  }
  if (error?.status) {
    return res.status(error.status).json({
      success: false,
      message: error.message,
      // Lets the form put the message on the input it is about.
      ...(error.field ? { field: error.field } : {}),
    });
  }
  return next(error);
};

/** The booking, shaped exactly as every other sales response shapes it. */
const respondWithBooking = async (rows, req, res) =>
  res.status(200).json({
    success: true,
    data: (await attachCustomerDetails([
      await shapedWithValue(rows, req, { includePricing: mayPrice(req.user) }),
    ]))[0],
  });

/** PUT /api/sales/bookings/:orderId/line-order */
export const reorderBookingLines = async (req, res, next) => {
  try {
    const { rows, changed } = await reorderLines({
      orderId: req.params.orderId,
      lineIds: req.body?.lineIds,
      actor: req.user,
      req,
    });
    if (changed) io.emit('booking-updated', { orderId: req.params.orderId });
    return respondWithBooking(rows, req, res);
  } catch (error) {
    return sendServiceError(error, res, next);
  }
};

/** PATCH /api/sales/bookings/:orderId/details */
export const updateBookingDetails = async (req, res, next) => {
  try {
    const { rows, changes } = await updateDetails({
      orderId: req.params.orderId,
      patch: req.body,
      actor: req.user,
      req,
    });
    if (changes.length) io.emit('booking-updated', { orderId: req.params.orderId });
    return respondWithBooking(rows, req, res);
  } catch (error) {
    return sendServiceError(error, res, next);
  }
};

export default {
  getBookings, getBookingDetail, updateBookingItems, raisePo,
  reorderBookingLines, updateBookingDetails,
  getBookingPricing, setBookingPricing, setBookingManualPricing,
};

// ─── MSIL Supply Date and held indents (rule: utils/msilSupply.js) ───────────

/** PUT /api/v1/sales/bookings/:orderId/supply-date — Body: { supplyDate: 'YYYY-MM-DD' | null } */
export const setBookingSupplyDate = async (req, res, next) => {
  try {
    const data = await setSupplyDate({
      orderId: req.params.orderId, supplyDate: req.body?.supplyDate ?? null, actor: req.user, req,
    });
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

/** POST /api/v1/sales/indents/:id/convert */
export const convertHeldIndent = async (req, res, next) => {
  try {
    const data = await convertIndent({ id: req.params.id, actor: req.user, req });
    res.status(200).json({
      success: true,
      message: `${data.quantity} unit(s) of ${data.skuCode} converted onto ${data.orderId}.`
        + (data.remaining > 0 ? ` ${data.remaining} still waiting on the indent.` : ''),
      data,
    });
  } catch (error) {
    next(error);
  }
};

/** POST /api/v1/sales/indents/:id/cancel — Body: { reason? } */
export const cancelHeldIndent = async (req, res, next) => {
  try {
    const data = await cancelIndent({ id: req.params.id, reason: req.body?.reason, actor: req.user, req });
    res.status(200).json({ success: true, message: 'Indent cancelled.', data });
  } catch (error) {
    next(error);
  }
};

// ─── MSIL picklist access requests (rule: utils/picklistAccess.js) ───────────

export const getPicklistRequests = async (req, res, next) => {
  try {
    const data = await requestsForBooking(req.params.orderId);
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

/** Approve one SKU until a day (`accessUntil`, YYYY-MM-DD), or reject it. */
export const decidePicklistRequestLine = async (req, res, next) => {
  try {
    const data = await decideLine({
      requestId: req.params.requestId,
      skuCode: req.params.skuCode,
      decision: req.body?.decision,
      accessUntil: req.body?.accessUntil,
      reason: req.body?.reason,
      actor: req.user,
      req,
    });
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

// ─── Pending Indent lines (rules: modules/sales/indentEdit.service.js) ───────

/**
 * Both handlers answer with the WHOLE booking, the same payload the drawer
 * opened on.
 *
 * An indent edit is not local to its own row. Changing a standalone line's SKU
 * to one the booking already books moves it from "standalone" to "partial",
 * which changes the All Bookings table, the Indents table, the bifurcation
 * tiles and the order value — none of which this endpoint could sensibly
 * describe as a delta. Sending the booking back whole means the drawer is
 * never left reconciling a patch against a shape it has to guess at.
 *
 * `booking-updated` rather than a new event, because every listener that cares
 * about this booking is already on it (see the desk's live refresh).
 */

/** PATCH /api/v1/sales/bookings/:orderId/indents/:reservationId — Body: { skuCode?, quantity? } */
export const updateBookingIndentLine = async (req, res, next) => {
  try {
    const { change } = await updateIndentLine({
      orderId: req.params.orderId,
      reservationId: req.params.reservationId,
      // Absent means "leave it": null and undefined are both "not sent", and
      // the service refuses a request that sends neither.
      skuCode: req.body?.skuCode ?? null,
      quantity: req.body?.quantity ?? null,
      actor: req.user,
      req,
    });
    if (change) io.emit('booking-updated', { orderId: req.params.orderId });
    const data = await bookingDetailPayload(req.params.orderId, req);
    return res.status(200).json({ success: true, data, change });
  } catch (error) {
    return sendServiceError(error, res, next);
  }
};

/** DELETE /api/v1/sales/bookings/:orderId/indents/:reservationId — Body: { reason? } */
export const deleteBookingIndentLine = async (req, res, next) => {
  try {
    const { change } = await deleteIndentLine({
      orderId: req.params.orderId,
      reservationId: req.params.reservationId,
      reason: req.body?.reason ?? null,
      actor: req.user,
      req,
    });
    io.emit('booking-updated', { orderId: req.params.orderId });
    const data = await bookingDetailPayload(req.params.orderId, req);
    return res.status(200).json({ success: true, data, change });
  } catch (error) {
    return sendServiceError(error, res, next);
  }
};
