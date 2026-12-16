import express from 'express';
import {
  getBookings, getBookingDetail, getBookingHistory, getBookingPicklist,
  updateBookingItems, raisePo,
  reorderBookingLines, updateBookingDetails,
  getBookingPricing, setBookingPricing, setBookingManualPricing,
  setBookingSupplyDate, convertHeldIndent, cancelHeldIndent,
  updateBookingIndentLine, deleteBookingIndentLine,
  getPicklistRequests, decidePicklistRequestLine,
  getTataDispatches,
} from './sales.controller.js';
import { protect } from '../../middlewares/auth.js';
import { authorize } from '../../middlewares/rbac.js';
import { PERMISSIONS } from '../../middlewares/rbac.js';

const router = express.Router();

// Every route is authenticated AND permission-checked. Admin satisfies these
// via the '*' wildcard; Customers hold none of them and are rejected.
router.use(protect);

router.get('/bookings', authorize(PERMISSIONS.VIEW_ALL_BOOKINGS), getBookings);
// Every Tata booking's partial-dispatch position — what is due, overdue and
// unscheduled — on the desk's Tata Dispatches tab. Read-only, the desk's gate.
router.get('/tata-dispatches', authorize(PERMISSIONS.VIEW_ALL_BOOKINGS), getTataDispatches);
router.get('/bookings/:orderId', authorize(PERMISSIONS.VIEW_ALL_BOOKINGS), getBookingDetail);
// The booking's full history (Sales Desk "Action"). Read-only, same gate as the detail.
router.get('/bookings/:orderId/history', authorize(PERMISSIONS.VIEW_ALL_BOOKINGS), getBookingHistory);

/**
 * The picklist. Read-only, and refused unless a PO has actually been raised.
 *
 * VIEW_ALL_BOOKINGS — the desk's own gate, the same one the booking detail
 * carries. A picklist shows nothing the detail does not; what it adds is the
 * assertion that these units may be PICKED, which is why the PO check lives in
 * the handler rather than in a permission. See picklist.service.js: the three
 * refusals (no PO, cancelled, expired) apply to every caller, wildcard
 * included, because they are statements about the booking and not about who
 * is asking.
 */
router.get('/bookings/:orderId/picklist', authorize(PERMISSIONS.VIEW_ALL_BOOKINGS), getBookingPicklist);

router.put(
  '/bookings/:orderId/items',
  authorize(PERMISSIONS.EDIT_BOOKING_PRE_PO),
  updateBookingItems,
);

router.post('/bookings/:orderId/po', authorize(PERMISSIONS.RAISE_PO), raisePo);

/**
 * ── PENDING INDENT LINES ───────────────────────────────────────────────────
 *
 * Edit the SKU or the quantity of an open indent line, or withdraw it.
 *
 * EDIT_BOOKING_PRE_PO, the same key that guards amending the booking's lines,
 * because this IS an amendment to what the customer is owed — just to the half
 * of it stock could not cover. Customers hold the key nowhere, so an indent
 * stays desk-only, which matches the existing drawer: a customer may revise a
 * booked quantity on their own booking and has never been able to touch the
 * indent.
 *
 * ── WHY THE PO LOCK IS NOT APPLIED HERE ────────────────────────────────────
 *
 * Every other amendment route goes through `assertBookingEditable`, which
 * refuses once the PO exists. These two deliberately do not, and the handler
 * does not call it either.
 *
 * A PO is raised against the CONFIRMED part of a booking. The indent is, by
 * definition, what the PO could NOT cover, and it stays open across the raise —
 * that is the whole reason `openIndentLinesFor` has rows to return on a booking
 * that has long since been committed. Locking these routes would freeze every
 * indent on every booking that has a PO, which is most of the indents in the
 * system, and leave the desk no way to correct demand it is still waiting on.
 *
 * Nothing is weakened by the omission: an open indent holds no stock and no
 * money, so there is no committed position for the lock to be protecting. The
 * booking's own lines remain locked exactly as they were.
 */
router.patch(
  '/bookings/:orderId/indents/:reservationId',
  authorize(PERMISSIONS.EDIT_BOOKING_PRE_PO),
  updateBookingIndentLine,
);
router.delete(
  '/bookings/:orderId/indents/:reservationId',
  authorize(PERMISSIONS.EDIT_BOOKING_PRE_PO),
  deleteBookingIndentLine,
);

/**
 * MSIL Supply Date (utils/msilSupply.js). Booking-level, and editable after the
 * PO too: it is not a line edit, it is the date the customer needs goods by,
 * and it only decides how indent stock is converted.
 */
router.put(
  '/bookings/:orderId/supply-date',
  authorize(PERMISSIONS.EDIT_BOOKING_PRE_PO, PERMISSIONS.OVERRIDE_PO_LOCK),
  setBookingSupplyDate,
);
// The desk's decision on an MSIL indent the supply check held back. Same
// permission as choosing where arriving stock goes on Indent Stock Assignment.
//
// BOTH permissions (two guards; `authorize` alone is ANY-of): the booking desk,
// because the decision is about a customer's booking, and assign_indent_stock,
// because it is about where stock goes. Import Team holds the second without
// the first and must not decide customers' bookings.
const MAY_DECIDE_INDENT = [authorize(PERMISSIONS.VIEW_ALL_BOOKINGS), authorize(PERMISSIONS.ASSIGN_INDENT_STOCK)];
router.post('/indents/:id/convert', ...MAY_DECIDE_INDENT, convertHeldIndent);
router.post('/indents/:id/cancel', ...MAY_DECIDE_INDENT, cancelHeldIndent);

/**
 * MSIL picklist access requests (utils/picklistAccess.js). Reading them is the
 * desk's view key; deciding one is the same authority as saving the Supply Date
 * that closed the picklist in the first place.
 */
router.get('/bookings/:orderId/picklist-requests', authorize(PERMISSIONS.VIEW_ALL_BOOKINGS), getPicklistRequests);
router.post(
  '/picklist-requests/:requestId/lines/:skuCode/decision',
  authorize(PERMISSIONS.EDIT_BOOKING_PRE_PO, PERMISSIONS.OVERRIDE_PO_LOCK),
  decidePicklistRequestLine,
);

/**
 * Rearrange the SKU lines to match the customer's actual PO.
 *
 * EDIT_BOOKING_PRE_PO, the same key that guards amending the lines - because
 * this IS an amendment to the booking, just one that changes only sequence. It
 * puts the capability in Sales' hands (who hold it) and keeps it out of a
 * Customer's (who do not), which is exactly what the requirement asks.
 *
 * Not RAISE_PO: reordering to compare against the PO is the work done BEFORE
 * deciding to raise one, and a role that may arrange the desk's paperwork need
 * not also be able to commit the booking.
 */
router.put(
  '/bookings/:orderId/line-order',
  authorize(PERMISSIONS.EDIT_BOOKING_PRE_PO),
  reorderBookingLines,
);

/**
 * Correct customer/order details after submission. Admin only.
 *
 * OVERRIDE_PO_LOCK is the existing Admin-only key meaning "may change a booking
 * after the PO exists" - see the separation-of-duties note in config/
 * permissions.js, which withholds it from Sales precisely so that raising the
 * PO locks the booking against the role that raised it. Reusing it here keeps
 * that one rule in one place; a new key would be a second thing to remember to
 * withhold, and the day someone forgets is the day Sales can quietly rewrite
 * the PO number on a booking it already committed.
 *
 * PATCH, not PUT: the body carries only the fields being corrected, and an
 * absent field means "leave it alone" rather than "clear it".
 */
router.patch(
  '/bookings/:orderId/details',
  authorize(PERMISSIONS.OVERRIDE_PO_LOCK),
  updateBookingDetails,
);

/**
 * Customer pricing.
 *
 * The GET is the only response anywhere in the application that carries more
 * than one price for a SKU, so VIEW_PRICING is the fence around the whole price
 * schedule — not RAISE_PO, not VIEW_ALL_BOOKINGS.
 *
 * The PUTs used to be behind VIEW_PRICING too, on the reasoning that seeing the
 * tiers and choosing between them are one job at the desk. They are not one
 * GRANT: a role ticked Customer Pricing -> View could change what a customer is
 * charged, and unticking Edit took nothing away. Writing is its own cell now.
 *
 * No ordering subtlety with '/bookings/:orderId' above: that pattern is one
 * path segment, these are two, and Express matches segment by segment.
 */
const MAY_PRICE_BOOKING = [
  // The Customer Pricing EDIT cell, plus the two keys that have authorised this
  // since it shipped — so nobody who prices bookings today has to wait for a
  // role to be re-seeded. VIEW_PRICING is deliberately NOT here any more: a box
  // that reads "may see what we charge" must not also change what is charged.
  PERMISSIONS.SET_BOOKING_PRICING,
  PERMISSIONS.MANAGE_PRICING,
  PERMISSIONS.RAISE_PO,
];

router.get('/bookings/:orderId/pricing', authorize(PERMISSIONS.VIEW_PRICING), getBookingPricing);
router.put('/bookings/:orderId/pricing', authorize(...MAY_PRICE_BOOKING), setBookingPricing);
router.put('/bookings/:orderId/pricing/manual', authorize(...MAY_PRICE_BOOKING), setBookingManualPricing);

export default router;
