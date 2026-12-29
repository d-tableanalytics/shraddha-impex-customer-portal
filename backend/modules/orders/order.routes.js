import express from 'express';
import {
  createOrder,
  getOrders,
  getOrderById,
  updateOrderStatus,
  updateBookingStatus,
  getBookingStatusTimeline,
  resendBookingStatusEmail,
  updateOrderPO,
  cancelBooking,
  getBookingQuantityHistory,
  scheduleBooking,
  updateAllocationBatchStatus,
  getPicklistAccess,
  requestPicklistAccess,
  getPartialPicklistView,
  postPartialPicklist,
  patchPartialPicklist,
  deletePartialPicklist,
} from './order.controller.js';
import { updateBookingItems } from '../sales/sales.controller.js';
import {
  postDispatchPicklists, putDispatchPicklistStatus, deleteDispatchPicklist,
} from '../sales/dispatchPicklist.controller.js';
import { protect } from '../../middlewares/auth.js';
import { authorize } from '../../middlewares/rbac.js';
import { auditLogger } from '../../middlewares/auditLogger.js';

const router = express.Router();

/*
 * Reading bookings is Booking History's View cell (view_orders) - or the desk's
 * (view_all_bookings). Unticking both in Roles & Permissions now blocks the API,
 * not only the menu. Which bookings come back is still scoped per user below.
 */
const canReadOrders = authorize('view_orders', 'view_all_bookings');

router.route('/')
  .get(protect, canReadOrders, getOrders)
  .post(protect, authorize('create_order'), auditLogger('Create Order'), createOrder);

// Booking-level routes are declared BEFORE '/:id' so 'booking' is never taken
// for an order id.
//
// Advancing the lifecycle is a booking-wide action: one request moves every
// line item, records one timeline entry and sends the customer one email.
router.put(
  '/booking/:orderId/status',
  protect,
  authorize('manage_orders'),
  auditLogger('Update Booking Status'),
  updateBookingStatus,
);

// One inward allocation's own lifecycle — everything allocated to the booking
// in one run, picked and dispatched together, separately from the rest of the
// booking. Same permission as the booking's status.
router.put(
  '/booking/:orderId/allocation-batches/status',
  protect,
  authorize('manage_orders'),
  auditLogger('Update Allocation Status'),
  updateAllocationBatchStatus,
);

// Tata customers only: carve a booking's own reserved quantity into a partial
// picklist, dispatched on its own schedule, without releasing the rest. See
// modules/sales/partialPicklist.service.js. Its own permission, narrower than
// manage_orders, so a Super Admin can grant exactly this — and it grants ONLY
// this: moving a picklist to Dispatched/Delivered is the allocation-status
// route above (manage_orders), cancelling the booking is manage_orders, and
// stock adjustments are the inventory module's own keys.
const canGeneratePartialPicklist = authorize('generate_partial_picklist');
router.get('/booking/:orderId/partial-picklist', protect, canGeneratePartialPicklist, getPartialPicklistView);
router.post(
  '/booking/:orderId/partial-picklist',
  protect,
  canGeneratePartialPicklist,
  auditLogger('Generate Partial Picklist'),
  postPartialPicklist,
);
router.patch(
  '/booking/:orderId/partial-picklist',
  protect,
  canGeneratePartialPicklist,
  auditLogger('Update Partial Picklist'),
  patchPartialPicklist,
);
router.delete(
  '/booking/:orderId/partial-picklist/:lineId/:seq',
  protect,
  canGeneratePartialPicklist,
  auditLogger('Cancel Partial Picklist'),
  deletePartialPicklist,
);

// Ready to Dispatch → Picklist → Dispatched, every customer type: generate
// picklists from arrivals marked Ready for Dispatch, confirm their dispatch,
// cancel one not yet dispatched. Same key as every other stage change of a
// booking or its allocations (manage_orders); staff only. No stock moves. See
// modules/sales/dispatchPicklist.service.js.
const canManageOrders = authorize('manage_orders');
router.post(
  '/booking/:orderId/dispatch-picklists',
  protect,
  canManageOrders,
  auditLogger('Generate Dispatch Picklist'),
  postDispatchPicklists,
);
router.put(
  '/booking/:orderId/dispatch-picklists/status',
  protect,
  canManageOrders,
  auditLogger('Update Dispatch Picklist Status'),
  putDispatchPicklistStatus,
);
router.delete(
  '/booking/:orderId/dispatch-picklists',
  protect,
  canManageOrders,
  auditLogger('Cancel Dispatch Picklist'),
  deleteDispatchPicklist,
);

// The customer's own lifecycle timeline. Not behind manage_orders — the
// handler applies the ownership rule and gives staff the notification log.
router.get('/booking/:orderId/timeline', protect, canReadOrders, getBookingStatusTimeline);

// Who changed the quantities, when, and to what. Same ownership rule as the
// timeline above — the handler applies it.
router.get('/booking/:orderId/quantity-history', protect, canReadOrders, getBookingQuantityHistory);

// MSIL picklist access after the Supply Date (utils/picklistAccess.js). The
// customer's own booking only - the handlers apply the timeline's ownership
// rule. Staff get `applies: false` and are never restricted.
router.get('/booking/:orderId/picklist-access', protect, canReadOrders, getPicklistAccess);
router.post('/booking/:orderId/picklist-access/request', protect, canReadOrders, requestPicklistAccess);

/*
 * Set the expected availability date on a booking's SKU lines, and email the
 * customer their delivery schedule.
 *
 * `manage_orders` — the same permission that advances the booking lifecycle
 * above, because both are the desk making a commitment to the customer about
 * goods. Deliberately NOT `view_all_bookings`: seeing every booking is not the
 * same authority as promising a date on one.
 *
 * The indent equivalent (`PATCH /reservations/schedule`) is admin-only via
 * isSuperAdmin. This is a narrower, permission-based gate rather than a role
 * check, which is the direction the rest of this router already went — and
 * anyone holding the wildcard satisfies it anyway, so no existing admin loses
 * access.
 */
router.put(
  '/booking/:orderId/schedule',
  protect,
  authorize('manage_orders'),
  auditLogger('Schedule Booking'),
  scheduleBooking,
);

// AMEND QUANTITIES ON A BOOKING. ADMIN AND SALES ONLY.
//
// Deliberately the SAME handler the sales desk calls, not a second write path.
// That handler already moves the stock, honours the PO lock and writes the
// audit entry the quantity history and the PO mail are both built from;
// reimplementing any of it here would leave two versions to keep in step.
//
// Behind edit_booking_pre_po, so a CUSTOMER cannot change a quantity once the
// booking exists — only Admin and Sales can, and the customer is emailed the
// adjustment. This route was previously open so a customer could revise their
// own booking; that is no longer the rule. runUpdateItems() still applies its
// own ownership and quantity-only confinement as defence in depth.
router.put(
  '/booking/:orderId/items',
  protect,
  authorize('edit_booking_pre_po'),
  updateBookingItems,
);

// Retry a status email that never reached the customer.
router.post(
  '/booking/status-events/:eventId/resend',
  protect,
  authorize('manage_orders'),
  auditLogger('Resend Booking Status Email'),
  resendBookingStatusEmail,
);

router.get('/:id', protect, canReadOrders, getOrderById);

// Cancellation is staff-only (customers lost it 2026-10-27). The handler
// checks for manage_orders itself, so a customer is told to contact support
// rather than refused with a bare 403.
router.post('/:orderId/cancel', protect, auditLogger('Cancel Booking'), cancelBooking);

router.put('/:id/status', protect, authorize('manage_orders'), updateOrderStatus);
// Setting a PO number raises the PO, so it also needs Raise PO (the Sales
// Desk's Approve cell) - unticking that cell must stop it here as it does on
// POST /sales/bookings/:orderId/po.
router.put('/:orderId/po', protect, authorize('manage_orders'), authorize('raise_po'), updateOrderPO);

export default router;
