import mongoose from 'mongoose';
import Order, { LINE_ORDER } from '../../models/Order.js';
import {
  sendDeliverySchedule, OPEN_BOOKING_STATUSES as SCHEDULABLE_STATUSES,
} from '../../utils/deliverySchedule.js';
import Reservation from '../../models/Reservation.js';
import AuditLog from '../../models/AuditLog.js';
import { nextSequence } from '../../models/Counter.js';
import { io } from '../../server.js';
import { notifyUser, notifyAdmins } from '../../utils/notify.js';
import { allowedBrandModels, allBrandModels, canAccessBrand, brandFilter } from '../../utils/brandAccess.js';
import {
  isBookingLocked, canOverrideLock, expiryState, EXPIRED_BOOKING_MESSAGE, isPlaceholderPo,
} from '../../utils/bookingLock.js';
import { hasPermission, PERMISSIONS, isSuperAdmin} from '../../middlewares/rbac.js';
// Whose bookings a reader gets. Separate question from what they may DO — see utils/dataScope.js.
import { seesAllRecords } from '../../utils/dataScope.js';
import { withBoxNoVisibility } from '../../utils/boxNoVisibility.js';
import { withPricingVisibility } from '../../utils/pricingVisibility.js';
import { attachBookingValues } from '../../utils/bookingIndentValue.js';
import { attachBookingBifurcation } from '../../utils/bookingBifurcation.js';
import { attachPoStatus } from '../../utils/poStatus.js';
import { attachCustomerDetails } from '../../utils/customerContact.js';
import { findProductBySku, consumeStock, releaseStock } from '../../utils/stockLedger.js';
import { processAvailableIndents } from '../inventory/indentAvailability.service.js';
import { recordAudit } from '../../utils/auditLog.js';
import { runInTransaction } from '../../utils/transaction.js';
import {
  settleBooking, releasedAllocations, releasedDispatches, indentsReleased, closeBookingIndent,
} from '../../utils/stockSettlement.js';
import { recordStockMovement } from '../../utils/dualWrite.js';
import { reportStockDiscrepancy } from '../../utils/stockInvariant.js';
import {
  applyBookingStatus,
  recordExternalStatusChange,
  getBookingTimeline,
  resendStatusMail,
} from './bookingStatus.service.js';
import { bookingStatusOf, stageLabel, stageIndex } from '../../utils/bookingLifecycle.js';
import { sendBookingCancellationMail } from '../../utils/bookingCancellationMail.js';
import { creatorEmails } from '../../utils/bookingRecipients.js';
import { announceIndentOnlyBookingEnd } from '../../utils/bookingEndNotice.js';
import User from '../../models/User.js';
import { QTY_EDIT_ACTIONS } from '../sales/sales.controller.js';
import { defaultDispatchDate } from '../../utils/dispatchDate.js';
import { stampCurrentMsil, currentMsilCodes, resolveMsil } from '../../utils/msilResolver.js';
import { accessForBooking, requestAccess } from '../sales/picklistAccess.service.js';
import {
  afterBatchStatusChange, partialPicklistView, generatePartialPicklist, cancelPartialPicklist,
  updatePartialPicklist, completeIfFullyShipped,
} from '../sales/partialPicklist.service.js';
import {
  followsPiecewiseDispatch, outstandingQty, shippedQty, batchNumbers, picklistReference,
} from '../../utils/tataDispatch.js';
import { dispatchesFrom } from '../../utils/dispatchBatches.js';

// Pass `user` to restrict the lookup to that user's permitted brands, so a
// product they cannot access resolves to null instead of being orderable by id.
const findProductById = async (productId, session = null, user = null) => {
  const opts = session ? { session } : {};
  const models = user ? allowedBrandModels(user) : allBrandModels();
  for (const [Model, brand] of models) {
    const p = await Model.findById(productId, null, opts);
    if (p) return { product: p, brand };
  }
  return { product: null, brand: null };
};

// Atomically deduct up to wantQty from live stock without overselling.
// Returns the quantity actually taken and updates product.availableForSale.
const deductStockAtomic = async (product, wantQty, session = null, ctx = null) => {
  const Model = product.constructor;
  const opts = session ? { session } : {};
  for (let attempt = 0; attempt < 5; attempt++) {
    const fresh = await Model.findById(product._id, null, opts);
    if (!fresh) return 0;
    const avail = Math.max(0, fresh.availableForSale);
    const take = Math.min(wantQty, avail);
    if (take === 0) {
      product.availableForSale = fresh.availableForSale;
      return 0;
    }
    const updated = await Model.findOneAndUpdate(
      { _id: product._id, availableForSale: { $gte: take } },
      { $inc: { availableForSale: -take, bookedQuantity: take } },
      { new: true, ...opts }
    );
    if (updated) {
      product.availableForSale = updated.availableForSale;
      /*
       * THE OTHER TWO COUNTERS, FROM THE SAME COMMITTED DOCUMENT.
       *
       * Only `availableForSale` used to be carried back, because only it was
       * read afterwards. recordStockMovement() now captures the position this
       * mutation moved the SKU through (utils/dualWrite.js), and it takes that
       * position off this object — so a counter left at the value it held
       * BEFORE the write would be stored as though it were the committed
       * post-state. `updated` is the document as the database returned it, so
       * all three come from one atomic read-after-write.
       */
      product.totalAvailableQuantity = updated.totalAvailableQuantity;
      product.bookedQuantity = updated.bookedQuantity;
      // Dual-write: a partial fill is still an allocation. `take` rather than
      // `wantQty` — the ledger records what actually moved.
      await recordStockMovement({
        product,
        workflow: ctx?.workflow || 'deduct',
        referenceType: ctx?.referenceType, referenceId: ctx?.referenceId,
        actor: ctx?.actor, req: ctx?.req,
        movements: [{
          movementType: 'RESERVE',
          quantity: take,
          beforeQuantity: updated.bookedQuantity - take,
          afterQuantity: updated.bookedQuantity,
        }],
      });

      /**
       * OVERSELLING AGAINST PHANTOM STOCK IS NOT ALLOWED TO BE SILENT.
       *
       * `availableForSale` is what a booking is granted from, and on a row
       * already carrying phantom units it can exceed what physically exists.
       * The booking still succeeds — reducing it here would be deciding a
       * customer commitment on the strength of a figure we already know is
       * wrong, and that is a person's call. But it is recorded the moment it
       * happens rather than being discovered when the PO ships.
       *
       * Costs one comparison on a healthy row and touches the database only
       * when the invariant is already broken.
       */
      const afsAfter = updated.availableForSale ?? 0;
      const bookedAfter = updated.bookedQuantity ?? 0;
      const totalAfter = updated.totalAvailableQuantity ?? 0;
      if (afsAfter + bookedAfter > totalAfter) {
        await reportStockDiscrepancy({
          product: updated,
          requested: afsAfter + bookedAfter,
          applied: totalAfter,
          operation: 'sync',
          ctx,
          session,
        });
      }
      return take;
    }
  }
  return 0;
};

// Audit writing lives in utils/auditLog.js — see recordAudit().

export const getOrders = async (req, res, next) => {
  try {
    /*
     * Customers see only their own orders, and only in brands they still have
     * access to — revoking a brand hides its past bookings too. INTERNAL STAFF
     * see every customer and every brand, since the desk has to process the
     * whole queue.
     *
     * The test is `seesAllRecords`, not VIEW_ALL_BOOKINGS. Booking History's
     * View cell compiles to `view_orders`; the desk's compiles to
     * `view_all_bookings`. Asking the desk's key here meant a role the Super
     * Admin had ticked Booking History -> View for passed the route guard and
     * was then handed the CUSTOMER fence — their own bookings, of which a staff
     * account has none — so the screen loaded empty. See utils/dataScope.js.
     */
    const seesEverything = seesAllRecords(req.user);
    /*
     * The BRAND fence is unconditional; only the OWNERSHIP fence is not.
     *
     * They answer different questions and were tangled into one ternary: a
     * reader who sees every customer's bookings got `{}`, brand filter and
     * all. That was harmless while only the wildcard and the desk took that
     * branch, because neither is brand-scoped — but staff accounts CAN be
     * scoped to a brand (utils/brandAccess.js: a Koken-only auditor), and
     * widening who reads org-wide would have quietly taken their brand fence
     * away with it.
     *
     * `brandFilter` returns `{}` for an unscoped account, so this costs nothing
     * for everyone else.
     */
    const query = {
      ...brandFilter(req.user),
      ...(seesEverything ? {} : { user: req.user._id }),
    };
    const orders = await Order.find(query).sort({ createdAt: -1, ...LINE_ORDER });
    // Older rows predate the phone/location stamp; fill them from the
    // customer's profile so the pick list always has a contact to print.
    await attachCustomerDetails(orders);
    // The box number rides on every order row. It is shown on the line items to
    // Sales and Admin only, so it is removed from the payload here rather than
    // merely hidden by the client — this endpoint serves a customer their own
    // bookings, and a hidden column is still in the response.
    // Box number and pricing are both stripped for readers who may not have
    // them, in that order, so a customer's own bookings arrive without either.
    /*
     * The MSIL code is re-read from the Inventory Master before the rows go
     * out. Each row carries the code the SKU answered to when it was booked,
     * and that code is EDITABLE — see utils/msilResolver.js. Booking History on
     * both portals is an operational view, so it shows the code as it stands
     * now; the audit trail and the ledger keep what was said at the time.
     * One batched query for the whole page.
     */
    const visible = await stampCurrentMsil(
      withPricingVisibility(withBoxNoVisibility(orders, req.user), req.user),
    );
    /*
     * The booking quantity split — total / allocated / pending indent — comes
     * from the SERVER, on every booking in the list.
     *
     * The Customer Portal used to derive it in the browser by summing each
     * row's `pendingQty`, the shortfall FROZEN at confirmation. That reports
     * ZERO indent for a SKU stock could not cover at all (such a line never
     * gets an order row), and keeps reporting an indent on a booking whose
     * indent has been closed (closing one cancels the reservations and leaves
     * the rows alone, because an indent holds no stock). The sales desk read
     * the live reservation balance instead, so the two portals disagreed about
     * the same booking. See utils/bookingBifurcation.js.
     *
     * Costs one batched query for the whole response. Derived from the
     * UNREDACTED rows for the same reason the values below are — redaction
     * removes money and box numbers, neither of which this reads, but the
     * rule is "derive from the source, stamp the copy" and keeping to it is
     * what stops the next field from being derived from a stripped one.
     */
    await attachBookingBifurcation(visible, orders);
    /*
     * THE BOOKING'S PO STATUS, derived server-side like the split above it.
     *
     * Booking History shows a PO Status column, and so does the Sales Desk.
     * Deriving it in the browser from whatever fields each screen happened to
     * have would give the two screens two answers for one booking — and the
     * one fact that is hardest to re-derive, "a person cancelled this" versus
     * "the deadline lapsed", is exactly the one this column exists to show.
     * One helper, the same one shapeBooking uses. See utils/poStatus.js.
     *
     * From the UNREDACTED rows, like the split: redaction removes money and
     * box numbers, neither of which this reads, but "derive from the source,
     * stamp the copy" is the rule and keeping to it is what stops the next
     * field being derived from a stripped one.
     */
    attachPoStatus(orders);
    attachPoStatus(visible);
    res.status(200).json({
      success: true,
      // `orders` rather than `visible` as the source: eligibility is decided
      // from the UNREDACTED rows, which still carry `user` and the PO stamp.
      data: await attachBookingValues(visible, req.user, orders),
    });
  } catch (error) {
    next(error);
  }
};

export const getOrderById = async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    // Owner + brand check. Both answer 404 rather than 403 so this endpoint
    // cannot be used to probe which order ids or brands exist. Staff read any
    // booking; a customer reads their own — see utils/dataScope.js.
    const seesEverything = seesAllRecords(req.user);
    if (!seesEverything) {
      const isOwner = String(order.user) === String(req.user._id);
      if (!isOwner || !canAccessBrand(req.user, order.brand)) {
        return res.status(404).json({ success: false, message: 'Order not found' });
      }
    }
    await attachCustomerDetails([order]);
    // Same live re-read as the list above.
    const [visible] = await stampCurrentMsil([
      withPricingVisibility(withBoxNoVisibility(order, req.user), req.user),
    ]);
    res.status(200).json({ success: true, data: visible });
  } catch (error) {
    next(error);
  }
};

// Direct order creation (a booking placed without going through the reservation
// selection list). Mirrors confirmBooking: over-booking is allowed — any
// quantity beyond live stock becomes a Pending backorder remainder. Each line
// item becomes one flat Order row sharing a single order number.
export const createOrder = async (req, res, next) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const { poNumber, deliveryLocation, remarks, items } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('At least one order item is required.');
    }

    const year = new Date().getFullYear();
    const orderSeq = await nextSequence(`order-${year}`, session);
    const orderNumber = `SO-${year}-${String(orderSeq).padStart(6, '0')}`;
    const now = new Date();

    const ordersToCreate = [];
    const summary = [];

    // `entries()` rather than a bare for..of so each line keeps the position it
    // held in the customer's uploaded sheet or cart. See models/Order.js.
    for (const [lineSeq, item] of items.entries()) {
      const requestedQty = Number(item.quantity) || 0;
      if (requestedQty <= 0) {
        throw new Error('Item quantity must be greater than zero.');
      }

      const { product, brand } = await findProductById(item.productId, session, req.user);
      if (!product) {
        throw new Error(`Product ${item.productId} not found`);
      }

      const confirmedQty = await deductStockAtomic(product, requestedQty, session, {
        workflow: 'order-create',
        referenceType: 'order',
        referenceId: orderNumber,
        actor: req.user,
        req,
      });
      const pendingQty = requestedQty - confirmedQty;

      if (confirmedQty > 0) {
        ordersToCreate.push({
          lineSeq,
          orderId: orderNumber,
          brand,
          user: req.user._id,
          status: 'PO Received',
          orderTimestamp: now,
          company: req.user.company || null,
          role: req.user.role || 'Customer',
          date: now,
          skuCode: product.skuCode,
          category: Array.isArray(product.category) ? product.category.join(', ') : (product.category || null),
          requestedQty: confirmedQty,
          bookedQty: requestedQty,
          confirmedQty,
          pendingQty,
          poNumber: poNumber || "-",
          location: deliveryLocation || null,
          remarks: pendingQty > 0
            ? `Partially confirmed (${confirmedQty}/${requestedQty}). ${pendingQty} pending. ${remarks || ''}`.trim()
            : (remarks || 'Direct order booking.'),
          msilCode: product.msilCode || null,
          boxNo: product.boxNo || null,
          emailId: req.user.email || null,
          // ── Customer identity, snapshotted at creation ──────────────────
          // Copied onto the row rather than looked up when the picklist is drawn,
          // so a customer who later moves or re-registers does not rewrite the
          // address on a booking that has already been picked. Same reasoning as
          // `unitPrice` — see models/Order.js.
          shippingAddress: req.user.shippingAddress || null,
          billingAddress: req.user.billingAddress || null,
          shopNumber: req.user.shopNumber || null,
          gstCode: req.user.gstNumber || null,
        });
      }

      summary.push({
        skuCode: product.skuCode,
        requestedQty,
        confirmedQty,
        pendingQty,
        availableStockAfter: product.availableForSale,
      });
    }

    const createdOrders = ordersToCreate.length
      ? await Order.insertMany(ordersToCreate, { session })
      : [];

    await recordAudit(req.user, 'Booking Created', `Booking ${orderNumber} created with ${items.length} line item(s).`, req, { session });

    await session.commitTransaction();

    if (createdOrders.length) {
      io.emit('order-created', { orderId: createdOrders[0]._id, orderNumber });

      const totalPending = summary.reduce((s, i) => s + (i.pendingQty || 0), 0);
      notifyUser(req.user._id, {
        title: 'Booking Placed',
        message: totalPending > 0
          ? `Your booking ${orderNumber} is placed. ${totalPending} units could not be fulfilled and are on indent.`
          : `Your booking ${orderNumber} has been placed successfully.`,
        type: 'order',
      });
      const who = req.user.company || req.user.user || req.user.email;
      notifyAdmins({
        title: 'New Booking Placed',
        message: `${who} placed booking ${orderNumber} (${summary.length} line item${summary.length === 1 ? '' : 's'})${totalPending > 0 ? ` — ${totalPending} units on indent` : ''}.`,
        type: 'order',
      });
    }

    res.status(201).json({
      success: true,
      data: createdOrders[0] || null,
      orders: createdOrders,
      orderId: orderNumber,
      summary,
    });
  } catch (error) {
    await session.abortTransaction();
    next(error);
  } finally {
    session.endSession();
  }
};

/**
 * PUT /api/v1/orders/:id/status — advance a booking by one of its line items.
 *
 * Kept because clients hold line-item ids, but it no longer acts on the single
 * row. A status is a property of the BOOKING, and updating one of five lines
 * left a booking that was half dispatched and a customer told it was dispatched
 * outright. It now delegates to the booking-level service, which moves every
 * line together, writes one timeline entry and sends one email — so a caller
 * that loops over five line items produces one notification, not five.
 */
export const updateOrderStatus = async (req, res, next) => {
  try {
    const { status, remarks } = req.body;

    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const result = await applyBookingStatus({
      orderId: order.orderId,
      status,
      remarks,
      actor: req.user,
      req,
    });
    if (!result.ok) {
      return res.status(result.code).json({ success: false, message: result.message });
    }

    // Re-read so the caller gets the row as it now stands rather than the copy
    // fetched before the update.
    const updated = await Order.findById(req.params.id);
    res.status(200).json({
      success: true,
      data: updated,
      changed: result.changed,
      notified: result.notification || null,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/v1/orders/booking/:orderId/status — the admin panel's status update.
 *
 * The route to prefer: one request per booking, whatever it contains.
 */
export const updateBookingStatus = async (req, res, next) => {
  try {
    const { status, remarks } = req.body;
    const result = await applyBookingStatus({
      orderId: req.params.orderId,
      status,
      remarks,
      actor: req.user,
      req,
    });

    if (!result.ok) {
      return res.status(result.code).json({ success: false, message: result.message });
    }

    res.status(200).json({
      success: true,
      // Whether anything moved. A false here is the "no email for a status that
      // did not actually change" rule being applied, not a failure.
      changed: result.changed,
      message: result.changed
        ? `Booking ${req.params.orderId} moved to "${stageLabel(status)}".`
        : result.message || 'The booking was already at this status.',
      data: {
        orderId: req.params.orderId,
        status: result.status,
        previousStatus: result.previousStatus,
        changedAt: result.changedAt || null,
        lineItemsUpdated: result.lineItemsUpdated || 0,
      },
      notified: result.notification || null,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/v1/orders/booking/:orderId/timeline
 *
 * The booking's lifecycle history. The customer who owns it sees the stages and
 * their timestamps; staff who can see every booking additionally get the
 * notification log — whether each email was sent, skipped or failed, and why.
 * The log is withheld from customers deliberately: their own address and a
 * bounce reason are operational detail they cannot act on.
 */
export const getBookingStatusTimeline = async (req, res, next) => {
  try {
    const orderId = req.params.orderId;
    const rows = await Order.find({ orderId }).sort(LINE_ORDER);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    // Same ownership rule as getOrderById, and the same 404 for a booking that
    // is not the caller's — so this cannot be used to probe which ids exist.
    // `seesEverything` also gates the INTERNAL columns below (who changed it,
    // the notification log), which is the same audience: staff, not customers.
    const seesEverything = seesAllRecords(req.user);
    if (!seesEverything) {
      const isOwner = String(rows[0].user) === String(req.user._id);
      if (!isOwner || !canAccessBrand(req.user, rows[0].brand)) {
        return res.status(404).json({ success: false, message: 'Booking not found.' });
      }
    }

    const events = await getBookingTimeline(orderId, rows);
    const timeline = events.map((e) => ({
      id: String(e._id),
      status: e.status,
      previousStatus: e.previousStatus,
      changedAt: e.changedAt,
      changedByName: seesEverything ? e.changedByName : undefined,
      remarks: e.remarks,
      // Flagged so the client does not offer a resend against an id that
      // belongs to no stored document.
      ...(e.derived ? { derived: true } : {}),
      ...(seesEverything ? { notification: e.notification } : {}),
    }));

    res.status(200).json({
      success: true,
      data: {
        orderId,
        currentStatus: bookingStatusOf(rows),
        timeline,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/v1/orders/booking/:orderId/quantity-history
 *
 * Who changed the quantities on this booking, when, and to what — the detail
 * behind the "i" button on the booking's Total Quantity.
 *
 * Read from the audit trail rather than a field on the order, because the trail
 * is already the thing every quantity write lands in and is the only place the
 * ACTOR is recorded. Both edit actions are returned, each tagged with whether
 * the customer or the desk made it, so the same list answers "did the customer
 * revise this?" for staff and "what did the supplier change?" for the customer.
 *
 * Ownership follows getBookingStatusTimeline: the customer who owns the booking
 * or any internal staff account (utils/dataScope.js), and a 404 for anything
 * else so this cannot be used to probe which booking ids exist.
 */
export const getBookingQuantityHistory = async (req, res, next) => {
  try {
    const orderId = req.params.orderId;
    const rows = await Order.find({ orderId }).sort(LINE_ORDER);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const seesEverything = seesAllRecords(req.user);
    if (!seesEverything) {
      const isOwner = String(rows[0].user) === String(req.user._id);
      if (!isOwner || !canAccessBrand(req.user, rows[0].brand)) {
        return res.status(404).json({ success: false, message: 'Booking not found.' });
      }
    }

    const logs = await AuditLog.find({
      action: { $in: [QTY_EDIT_ACTIONS.desk, QTY_EDIT_ACTIONS.customer] },
      'meta.orderId': orderId,
    }).sort({ createdAt: 1 }).lean();

    // One query for the actors rather than one per entry.
    const actorIds = [...new Set(logs.map((l) => l.user).filter(Boolean).map(String))];
    const actors = new Map(
      (actorIds.length
        ? await User.find({ _id: { $in: actorIds } }).select('user company email role').lean()
        : []
      ).map((u) => [String(u._id), u]),
    );

    const entries = logs.map((log) => {
      const actor = actors.get(String(log.user));
      const byCustomer = log.action === QTY_EDIT_ACTIONS.customer;
      return {
        id: String(log._id),
        at: log.createdAt,
        by: actor?.user || actor?.company || actor?.email || 'Unknown',
        role: actor?.role || (byCustomer ? 'Customer' : 'Sales'),
        // What the reader needs to know first: was this us or them.
        source: byCustomer ? 'customer' : 'staff',
        changes: (log.meta?.changes || []).map((c) => ({
          type: c.type,
          skuCode: c.type === 'sku' ? c.toSku : c.skuCode,
          fromSku: c.type === 'sku' ? c.fromSku : null,
          fromQty: c.fromQty ?? 0,
          toQty: c.toQty ?? 0,
          delta: (c.toQty ?? 0) - (c.fromQty ?? 0),
        })),
      };
    });

    res.status(200).json({
      success: true,
      data: {
        orderId,
        entries,
        // Cheap flags so a caller can render the badge without walking the list.
        changedByCustomer: entries.some((e) => e.source === 'customer'),
        changedByStaff: entries.some((e) => e.source === 'staff'),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/v1/orders/booking/status-events/:eventId/resend
 *
 * Retry a status email the customer never received. Staff only — this is the
 * action side of the notification log.
 */
export const resendBookingStatusEmail = async (req, res, next) => {
  try {
    const result = await resendStatusMail({
      eventId: req.params.eventId,
      actor: req.user,
      req,
    });
    if (!result.ok) {
      return res.status(result.code).json({ success: false, message: result.message });
    }

    res.status(200).json({
      success: result.sent,
      message: result.sent
        ? 'The notification was sent.'
        : `The notification could not be sent — ${result.notification?.error || result.notification?.reason}`,
      notified: result.notification,
    });
  } catch (error) {
    next(error);
  }
};

export const updateOrderPO = async (req, res, next) => {
  try {
    const { poNumber } = req.body;
    const orderNumber = req.params.orderId; 
    
    if (!orderNumber || !poNumber) {
      return res.status(400).json({ success: false, message: 'orderNumber and poNumber required' });
    }

    const rows = await Order.find({ orderId: orderNumber }).sort(LINE_ORDER);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    // Raising a PO here locks the booking exactly as the sales-desk route does,
    // so the two paths cannot disagree about whether a booking is editable.
    if (isBookingLocked(rows) && !canOverrideLock(req.user)) {
      return res.status(423).json({
        success: false,
        message: 'Booking is locked because the PO has already been generated.',
      });
    }

    if (rows.every((r) => r.status === 'Cancelled')) {
      /**
       * An EXPIRED booking gets the expiry sentence, not the cancellation one
       * — the same distinction `raisePo` makes, for the same reason: a desk
       * cancellation might be undone, while an expiry means the units are
       * back in the pool and the only way forward is a fresh booking.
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
     * ── THE SEVEN-DAY DEADLINE, ON THIS ROUTE TOO ──────────────────────────
     *
     * This is the SECOND way a PO is raised, and until now it was the
     * unguarded one. `raisePo` on the sales desk refuses a booking past its
     * deadline both at the entry guard and on its in-transaction re-read;
     * this route checked neither, so a booking eight days old — still 'PO
     * Received' because the hourly settlement run had not reached it — could
     * be committed here, consuming units the job was about to release. The
     * deadline then existed on one route and not the other, which is the same
     * as not existing: the rule has to hold wherever a PO can be raised.
     *
     * Answered rather than thrown, matching `raisePo`, so the `expired` flag
     * survives to the client instead of being flattened by the error handler.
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

    // Same as the sales-desk route: stamp the PO and consume the reserved units
    // in one transaction that re-reads the booking, so a 7-day expiry or a
    // cancellation in the same moment cannot also act on it.
    const now = new Date();
    const stamped = await runInTransaction(async (session) => {
      const opts = session ? { session } : {};
      const fresh = await Order.find({ orderId: orderNumber }, null, opts).lean();
      if (fresh.every((r) => r.status === 'Cancelled')) {
        return { blocked: expiryState(fresh).expired ? 'expired' : 'cancelled' };
      }
      /**
       * RE-CHECKED ON THE RE-READ, because the settlement job may have expired
       * this booking between the guard above and this transaction. The job's
       * own precheck is the mirror image, so whichever commits first wins and
       * the loser sees the result rather than acting on a stale read.
       */
      if (expiryState(fresh).expired) return { blocked: 'expired' };
      await Order.updateMany(
        { orderId: orderNumber },
        { $set: { poNumber, poGeneratedAt: now, poGeneratedBy: req.user._id } },
        opts,
      );

      /*
       * THE DISPATCH DATE: the booking confirmation day + 3 (added 2026-11-24).
       *
       * This route collects no date — it takes a PO number and nothing else —
       * so until now it left `scheduledDate` at whatever confirmation put there,
       * or at null on a booking confirmed before dispatch dates existed. A null
       * prints as an EMPTY "DISPATCH DATE" cell on the delivery-schedule
       * document the customer files their PO against, which is the complaint
       * this change answers.
       *
       * The rule is the one `raisePo` applies, derived per line from that
       * line's own `orderTimestamp`, so the two PO routes cannot date the same
       * booking differently. Because it is a function of the booking day rather
       * than of now, it recomputes to the same date however often a PO is
       * raised against the booking.
       *
       * A DESK-PICKED DATE IS NEVER OVERWRITTEN. `scheduledBy` is the test, not
       * `scheduledDate`: null means the system derived it (so re-deriving is
       * correct), an id means a human chose it, and this route — which cannot
       * carry a human's intent about dates — has no business replacing that.
       */
      const schedulable = await Order.find(
        { orderId: orderNumber, status: { $in: SCHEDULABLE_STATUSES }, scheduledBy: null },
        '_id orderTimestamp createdAt',
        opts,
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
        })), opts);
      }

      return settleBooking({
        orderId: orderNumber,
        action: 'consume',
        session,
        ctx: { workflow: 'po-raise', referenceType: 'booking', referenceId: orderNumber, actor: req.user, req },
      });
    }, { label: 'updateOrderPO' });
    if (stamped.blocked) {
      return res.status(409).json({
        success: false,
        message: stamped.blocked === 'expired'
          ? EXPIRED_BOOKING_MESSAGE
          : 'This booking has been cancelled, so a PO can no longer be raised against it.',
        expired: stamped.blocked === 'expired',
      });
    }

    const indentNumber = orderNumber.replace(/^SO-|^BO-/, 'PI-');
    await Reservation.updateMany({ indentNumber }, { poNumber });

    await recordAudit(
      req.user,
      'PO Generated',
      `PO ${poNumber} raised for booking ${orderNumber}. Booking is now locked.`,
      req,
      {
        // The SKUs this PO actually covers, so the entry is answerable from
        // a SKU's own history and not only from the booking's.
        meta: {
          orderId: orderNumber,
          poNumber,
          skuCodes: (stamped.settled || []).map((l) => l.skuCode),
          lines: (stamped.settled || []).map((l) => ({ skuCode: l.skuCode, quantity: l.confirmedQty })),
        },
      },
    );

    res.status(200).json({ success: true, poNumber });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/v1/orders/:orderId/cancel
 *
 * Cancel a booking, at any stage, and put its units back into stock.
 *
 * How staff undo a booking a customer no longer wants — including one the
 * system raised for them automatically when their indent came back in stock.
 * Without it, an auto-booking could only be undone by waiting out the 7-day PO
 * deadline, which leaves stock sitting reserved against a customer who has
 * already said they do not want it.
 *
 * The release is deliberately identical to what the settlement job does when
 * the deadline expires — `releaseStock`, then `stockState: 'released'`. Two
 * different ways of returning stock would eventually disagree, and `stockState`
 * is what makes both idempotent: a line already consumed or released is skipped,
 * so this can never double-release.
 *
 * CANCELLABLE AT ANY STAGE, PO OR NOT (decided 2026-10-19), by staff only.
 * Lines still only reserved are released; lines whose PO already consumed
 * their stock are taken back into inventory (available and total both rise).
 * The booking's open indent is closed with it.
 *
 * NOT BY THE CUSTOMER (decided 2026-10-27). Customers used to cancel their own
 * bookings from the portal; that option was withdrawn, and a customer who wants
 * one cancelled asks support, who cancel it here on their behalf.
 */
export const cancelBooking = async (req, res, next) => {
  try {
    const orderNumber = req.params.orderId;
    const rows = await Order.find({ orderId: orderNumber }).sort(LINE_ORDER);
    if (!rows.length) {
      // No order rows can still be a booking: an INDENT-ONLY one, where stock
      // covered nothing and the whole booking is its indent.
      return cancelIndentOnlyBooking(req, res, orderNumber);
    }

    // Staff only: admins and anyone holding manage_orders cancel on a
    // customer's behalf, which is how a phone or email request gets actioned.
    // Owning the booking is no longer enough — see the note above.
    const owner = String(rows[0].user);
    const isOwner = owner === String(req.user._id);
    const canActForOthers = isSuperAdmin(req.user)
      || hasPermission(req.user, PERMISSIONS.MANAGE_ORDERS);
    if (!canActForOthers) {
      return res.status(403).json({
        success: false,
        message: isOwner
          ? 'Bookings cannot be cancelled from the portal. Please contact support@shraddhaimpex.net with your Booking ID.'
          : 'This booking belongs to another customer.',
      });
    }

    if (rows.every((r) => r.status === 'Cancelled')) {
      // Cancelled before indents were cancelled with their booking: its indent
      // may still be open. Close it now, so a cancelled booking never keeps one.
      const closed = await closeBookingIndent({
        orderId: orderNumber,
        reason: `Booking ${orderNumber} was already cancelled; its indent is cancelled with it`,
      });
      return res.status(409).json({
        success: false,
        message: `Booking ${orderNumber} is already cancelled.`
          + (closed.length ? ` Its indent (${closed.length} line(s)) has now been cancelled too.` : ''),
        data: { indentsClosed: closed.map((i) => ({ skuCode: i.skuCode, indentNumber: i.indentNumber, quantity: i.quantity })) },
      });
    }

    const now = new Date();
    const reason = String(req.body?.reason || '').trim().slice(0, 300);
    const byName = isOwner ? 'the customer' : `${req.user.name || req.user.email || 'staff'}`;

    /*
     * A BOOKING DELIVERED IN PARTIAL PICKLISTS GIVES BACK ONLY WHAT HAS NOT SHIPPED.
     *
     * Units already Dispatched or Delivered under a Tata partial picklist left
     * inventory at the PO and are with the customer. Releasing the whole
     * confirmedQty would put them back on the shelf — stock that does not
     * exist — and rewrite their batches as released. So for such a booking
     * each line returns only its outstanding units (utils/tataDispatch.js), a
     * line with nothing outstanding is left exactly as it is, and the shipped
     * batches keep the stage they reached. Every other booking is unchanged.
     */
    const customer = await User.findById(
      rows[0].user,
      'customerCategory email user name company preferences bookingCcEmails',
    ).lean();
    const partial = followsPiecewiseDispatch(rows, customer);
    const releaseQtyOf = (row) => (partial ? outstandingQty(row, 'Dispatched') : (row.confirmedQty || 0));

    // Release and cancel in one transaction that re-reads the booking: a second
    // cancel, the 7-day job or a PO raised in the same moment cannot also act
    // on these lines. See utils/stockSettlement.js.
    const { rows: current, settled, blocked, indentsClosed } = await runInTransaction(
      (session) => settleBooking({
        orderId: orderNumber,
        action: 'release',
        session,
        // A PO no longer stops a cancellation: consumed lines come back too.
        includeConsumed: true,
        ...(partial ? {
          // Read on the line as re-read inside the transaction.
          eligible: (row) => outstandingQty(row, 'Dispatched') > 0,
          qtyOf: (row) => outstandingQty(row, 'Dispatched'),
        } : {}),
        // Its open indent goes with it: a cancelled booking's remainder must not
        // be booked later for a customer who no longer wants it.
        closeIndent: `Booking ${orderNumber} cancelled by ${byName}${reason ? ` — ${reason}` : ''}`,
        // `remarks` is DELIBERATELY not touched — see the note in
        // modules/orders/poExpiryJob.js. It used to be rewritten to
        // "Cancelled by X — reason. {original}", which pushed the desk's own
        // note out of view and backdated the cancellation onto the booking's
        // creation row on the Activity screen.
        //
        // `cancellationReason` keeps carrying the REASON and only the reason.
        // WHO cancelled is already recorded three times below — in the audit
        // entry's prose, in its `meta.reason`, and on the status-change
        // timeline row — so nothing is lost by not duplicating it here.
        set: (row) => ({
          status: 'Cancelled',
          cancelledAt: now,
          cancellationReason: reason || null,
          ...releasedAllocations(row, now, { keepShipped: partial }),
          ...releasedDispatches(row, now, { keepShipped: partial }),
        }),
        ctx: {
          workflow: 'booking-cancel',
          referenceType: 'booking',
          referenceId: orderNumber,
          reasonCode: 'REVERSAL',
          actor: req.user,
          req,
        },
      }),
      { label: 'cancelBooking' },
    );

    if (blocked) {
      return res.status(404).json({ success: false, message: blocked });
    }
    if (settled.length === 0) {
      // Already cancelled, expired or settled — by this request's twin, the
      // 7-day job, or earlier. Nothing was released, so nothing is reported.
      return res.status(409).json({
        success: false,
        message: current.every((r) => r.status === 'Cancelled')
          ? `Booking ${orderNumber} is already cancelled.`
          : partial
            ? 'Every unit of this booking has already been dispatched, so there is nothing left to cancel.'
            : 'This booking holds no reserved stock, so there is nothing to cancel.',
      });
    }

    // Read from the lines as they were before this cancellation wrote them.
    const statusBeforeCancel = bookingStatusOf(current);
    /*
     * TWO COPIES, BECAUSE THEY ANSWER TWO DIFFERENT QUESTIONS.
     *
     * `releasedAtTheTime` keeps each row's STAMPED code and goes into the audit
     * entry: the audit trail records what was said when it was said, and
     * msilResolver.js lists it among the things deliberately never resolved.
     *
     * `released` resolves against the Inventory Master and goes to the CALLER.
     * It was the same array as the audit copy, so the cancellation response —
     * and the toast and any client that reads it — quoted a Maruti code the
     * master may have changed months ago. A response is an operational view,
     * not a record, and operational views show the current code.
     */
    // `settled` holds each line as read BEFORE this cancellation wrote it, so
    // releaseQtyOf answers what was actually moved.
    const releasedAtTheTime = settled.map((row) => ({
      skuCode: row.skuCode, quantity: releaseQtyOf(row), msilCode: row.msilCode,
      ...(partial ? { dispatched: shippedQty(row) } : {}),
    }));
    const msilNow = await currentMsilCodes(settled);
    const released = settled.map((row) => ({
      skuCode: row.skuCode,
      quantity: releaseQtyOf(row),
      msilCode: resolveMsil(msilNow, row),
    }));
    const releasedSkus = new Set(released.filter((l) => l.quantity > 0).map((l) => l.skuCode));

    const units = released.reduce((n, l) => n + l.quantity, 0);
    // Already gone out under partial picklists, and staying that way.
    const keptDispatched = partial
      ? current.filter((row) => row.status !== 'Cancelled').reduce((n, row) => n + shippedQty(row), 0)
      : 0;
    const keptNote = keptDispatched
      ? ` ${keptDispatched} unit(s) already dispatched under partial picklists stay recorded as dispatched.`
      : '';

    await recordAudit(
      req.user,
      'Booking Cancelled',
      `Booking ${orderNumber} cancelled by ${byName}. ${units} unit(s) released back to stock.${keptNote}`
        + (reason ? ` Reason: ${reason}` : ''),
      req,
      {
        meta: {
          orderId: orderNumber,
          units,
          ...(partial ? { dispatchedKept: keptDispatched } : {}),
          // The stamped copy — see the note where these two are built.
          lines: releasedAtTheTime,
          // The stock-release record: why, when, and which indents the released
          // units had been allocated from (inward allocations on these lines).
          reason: reason || `Cancelled by ${byName}`,
          releasedAt: now,
          indents: indentsReleased(settled, { keepShipped: partial }),
          // The booking's open indent, closed with it (no stock to release).
          indentsClosed: indentsClosed.map((i) => ({ skuCode: i.skuCode, indentNumber: i.indentNumber, quantity: i.quantity })),
        },
      },
    );

    // Put the cancellation on the lifecycle timeline. No status email goes with
    // it — the stage descriptions and next-step wording are written for the four
    // forward stages, and the customer is already told about a cancellation by
    // the notification below. A timeline that simply stops at the last stage
    // reached, though, reads as a booking still in progress.
    await recordExternalStatusChange({
      orderId: orderNumber,
      status: 'Cancelled',
      previousStatus: statusBeforeCancel,
      rows,
      actor: req.user,
      remarks: `Cancelled by ${byName}${reason ? ` — ${reason}` : ''}`
        + (keptDispatched ? ` (${units} outstanding unit(s) released; ${keptDispatched} already dispatched kept)` : ''),
      changedAt: now,
    });

    notifyUser(rows[0].user, {
      title: 'Booking cancelled',
      message: `Booking ${orderNumber} has been cancelled and ${units} unit(s) returned to stock.`
        + (indentsClosed.length ? ` Its indent (${indentsClosed.reduce((n, i) => n + i.quantity, 0)} unit(s) still awaited) has been closed too.` : ''),
      type: 'order',
    });
    notifyAdmins({
      title: 'Booking Cancelled',
      message: `${orderNumber} (${rows[0].company || 'customer'}) cancelled by ${byName} — ${units} unit(s) released.`,
      type: 'order',
    });

    // The in-app bell above reaches only a customer who is logged in right now;
    // this is the record that reaches them regardless, the same way the 7-day
    // auto-cancel job's own mail does (utils/bookingCancellationMail.js).
    if (customer) {
      await sendBookingCancellationMail({
        customer,
        orderId: orderNumber,
        status: 'Cancelled',
        reason: reason || `Cancelled by ${byName}`,
        automatic: false,
        lines: released.filter((l) => l.quantity > 0),
        stockReturned: units > 0,
        endedAt: now,
        // The staff member who placed the booking for the customer, if the
        // desk did — stamped on the rows themselves (utils/bookingRecipients.js).
        extraCc: creatorEmails(rows),
      }).catch((e) => console.error('[cancelBooking] email error', e));
    }

    io.emit('booking-cancelled', { orderId: orderNumber });

    // The units are back on the shelf, so anyone still waiting on them may now
    // be bookable. This cannot re-raise the booking just cancelled: the indent
    // behind it was closed when that booking was created and is not reopened
    // here, so only indents still waiting are considered.
    let autoBooked = null;
    if (releasedSkus.size) {
      autoBooked = await processAvailableIndents([...releasedSkus]);
    }

    // Lines that had already gone out in full were left live; with the rest
    // cancelled they may be all that remains, and that remainder is complete.
    let completedAs = null;
    if (partial) completedAs = await completeIfFullyShipped({ orderId: orderNumber, req });

    res.status(200).json({
      success: true,
      message: `Booking ${orderNumber} cancelled. ${units} unit(s) released back to stock.${keptNote}`,
      data: {
        orderId: orderNumber, units, lines: released, autoBooked,
        ...(partial ? { dispatchedKept: keptDispatched, completedAs } : {}),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Cancel an INDENT-ONLY booking: one with no order rows, whose every line is
 * an indent (PI-x for BO-x). The Sales Desk lists these and offers Cancel
 * booking on them, but this endpoint only ever looked for order rows and
 * answered 404, so they could not be cancelled at all.
 *
 * Same rules as an order-backed cancel: staff only, a closed booking answers
 * 409. An indent holds no stock, so nothing is released and no ledger movement
 * is written — the open lines are closed 'Cancelled' with the reason, through
 * the same closeBookingIndent an order-backed cancel and the 7-day job use,
 * and the booking then reads Cancelled on the desk and in Booking History
 * (standaloneBookings derives its status from its indent).
 *
 * The mail goes through announceIndentOnlyBookingEnd, whose one-shot claim is
 * shared with the per-line indent cancel — so however the last line closes,
 * the booking is announced once.
 */
const cancelIndentOnlyBooking = async (req, res, orderNumber) => {
  const indentNumber = String(orderNumber).replace(/^BO-/, 'PI-');
  const lines = indentNumber === orderNumber
    ? []
    : await Reservation.find({ indentNumber }, 'customerId status skuCode quantity').lean();
  if (!lines.length) {
    return res.status(404).json({ success: false, message: 'Booking not found.' });
  }

  const customerId = lines[0].customerId;
  const isOwner = String(customerId) === String(req.user._id);
  const canActForOthers = isSuperAdmin(req.user) || hasPermission(req.user, PERMISSIONS.MANAGE_ORDERS);
  if (!canActForOthers) {
    return res.status(403).json({
      success: false,
      message: isOwner
        ? 'Bookings cannot be cancelled from the portal. Please contact support@shraddhaimpex.net with your Booking ID.'
        : 'This booking belongs to another customer.',
    });
  }

  const now = new Date();
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  const byName = `${req.user.name || req.user.email || 'staff'}`;

  const closed = await closeBookingIndent({
    orderId: orderNumber,
    reason: `Booking ${orderNumber} cancelled by ${byName}${reason ? ` — ${reason}` : ''}`,
    status: 'Cancelled',
    at: now,
  });
  if (!closed.length) {
    const state = lines.every((l) => l.status === 'Expired') ? 'expired' : 'already cancelled';
    return res.status(409).json({
      success: false,
      message: `Booking ${orderNumber} is ${state} — its indent has nothing left open.`,
    });
  }

  const units = closed.reduce((n, l) => n + (l.quantity || 0), 0);
  await recordAudit(
    req.user,
    'Booking Cancelled',
    `Indent-only booking ${orderNumber} cancelled by ${byName}. ${closed.length} indent line(s) `
      + `(${units} unit(s)) closed; no stock was held, so none was released.`
      + (reason ? ` Reason: ${reason}` : ''),
    req,
    {
      meta: {
        orderId: orderNumber,
        standaloneIndent: true,
        units: 0,
        stockReleased: 0,
        reason: reason || `Cancelled by ${byName}`,
        releasedAt: now,
        indentsClosed: closed.map((i) => ({ skuCode: i.skuCode, indentNumber: i.indentNumber, quantity: i.quantity })),
      },
    },
  );

  notifyUser(customerId, {
    title: 'Booking cancelled',
    message: `Booking ${orderNumber} has been cancelled. It was waiting for stock, so nothing had been reserved against it.`,
    type: 'order',
  });
  notifyAdmins({
    title: 'Booking Cancelled',
    message: `Indent-only booking ${orderNumber} cancelled by ${byName} — ${closed.length} indent line(s) closed. No stock was held.`,
    type: 'order',
  });

  await announceIndentOnlyBookingEnd({ indentNumber, reason: reason || `Cancelled by ${byName}` });

  io.emit('booking-cancelled', { orderId: orderNumber });

  return res.status(200).json({
    success: true,
    message: `Booking ${orderNumber} cancelled. Its indent (${units} unit(s) awaited) has been closed; no stock was held.`,
    data: {
      orderId: orderNumber,
      units: 0,
      lines: [],
      standaloneIndent: true,
      indentsClosed: closed.map((i) => ({ skuCode: i.skuCode, indentNumber: i.indentNumber, quantity: i.quantity })),
    },
  });
};

/**
 * PUT /api/v1/orders/booking/:orderId/allocation-batches/status
 * Body: { at, status }
 *
 * Move one INWARD ALLOCATION through its stages (PO Received → Ready for
 * Dispatch → Dispatched → Delivered).
 *
 * An inward allocation is everything allocated to this booking in one run —
 * all the indents and SKUs booked together when stock arrived — and it is
 * picked and dispatched as one, with one pick list. Its entries sit on the
 * lines they belong to and share the moment they were allocated (`at`), which
 * is what identifies the batch. Every entry of it moves together; the lines'
 * own statuses do not move.
 *
 * Staff only, behind the same permission as the booking's own status.
 *
 * Also moves a Tata PARTIAL PICKLIST (a 'split' batch) — the same record shape,
 * told apart by `source`. Two rules hold for both kinds:
 *
 *   - REPEATING A STAGE IS A NO-OP. An entry already at the requested stage is
 *     not rewritten, so a double click cannot overwrite WHEN the goods actually
 *     went out, and no second audit entry is written.
 *   - THE AUDIT NAMES THE BATCH as the screen does ("Partial Dispatch 2",
 *     "Inward allocation 1"), with the PO, and each SKU's stage before and after.
 *
 * And one for a partial picklist only: IT MOVES FORWARD. Its units left
 * inventory at the PO; once a batch has been picked or dispatched, the booking
 * may already have completed on the strength of it, and walking it back would
 * leave a booking marked Dispatched with units still on the shelf.
 */
export const updateAllocationBatchStatus = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const { status } = req.body || {};
    const at = new Date(req.body?.at);
    if (stageIndex(status) < 0) {
      return res.status(400).json({ success: false, message: `Unknown status: ${status}` });
    }
    if (Number.isNaN(at.getTime())) {
      return res.status(404).json({ success: false, message: 'Allocation not found.' });
    }

    const rows = await Order.find({ orderId }).sort(LINE_ORDER).lean();
    const entries = rows
      .filter((r) => r.status !== 'Cancelled')
      .flatMap((r) => (r.allocations || [])
        .filter((a) => a.status !== 'Cancelled' && a.at && new Date(a.at).getTime() === at.getTime())
        .map((a) => ({ row: r, a })));
    if (!entries.length) {
      return res.status(404).json({ success: false, message: 'Allocation not found.' });
    }
    const kind = entries.every(({ a }) => a.source === 'split') ? 'split' : 'inward';
    const number = batchNumbers(rows, kind).get(at.getTime()) ?? null;
    const label = kind === 'split' ? `Partial Dispatch ${number}` : `Inward allocation ${number}`;
    const stageOfEntry = (a) => a.status || 'PO Received';

    if (entries.every(({ a }) => stageOfEntry(a) === status)) {
      return res.status(200).json({
        success: true,
        data: { at, status, lines: 0, changed: false },
        message: `${label} is already at "${stageLabel(status)}".`,
      });
    }
    /*
     * An inward allocation that Ready-to-Dispatch picklists have been drawn
     * from (utils/dispatchBatches.js) cannot step back before 'Ready for
     * Dispatch': its units are on those picklists — some perhaps already out —
     * and at 'PO Received' it could be cancelled, handing them back to stock.
     */
    if (kind === 'inward' && stageIndex(status) < stageIndex('Ready for Dispatch')) {
      const drawn = entries.find(({ row, a }) => dispatchesFrom(row, 'inward', a.seq).length > 0);
      if (drawn) {
        return res.status(409).json({
          success: false,
          message: `${label} has units on a dispatch picklist, so it cannot go back before "Ready for Dispatch". `
            + 'Cancel those picklists first if they have not been dispatched.',
        });
      }
    }
    if (kind === 'split') {
      const ahead = entries.find(({ a }) => stageIndex(stageOfEntry(a)) > stageIndex(status));
      if (ahead) {
        return res.status(409).json({
          success: false,
          message: `${label} is already at "${stageLabel(stageOfEntry(ahead.a))}". A partial picklist only moves forward.`,
        });
      }
    }

    const now = new Date();
    const result = await Order.updateMany(
      { orderId, status: { $ne: 'Cancelled' }, 'allocations.at': at },
      {
        $set: {
          'allocations.$[batch].status': status,
          'allocations.$[batch].statusAt': now,
          'allocations.$[batch].statusBy': req.user._id,
        },
      },
      { arrayFilters: [{ 'batch.at': at, 'batch.status': { $nin: ['Cancelled', status] } }] },
    );
    if (!result.matchedCount) {
      return res.status(404).json({ success: false, message: 'Allocation not found.' });
    }
    // A twin request moved it first; it has already written the audit entry.
    if (!result.modifiedCount) {
      return res.status(200).json({ success: true, data: { at, status, lines: 0, changed: false } });
    }

    const moved = entries.filter(({ a }) => stageOfEntry(a) !== status);
    const poNumber = rows.map((r) => r.poNumber).find((p) => !isPlaceholderPo(p)) || null;
    const fromStages = [...new Set(moved.map(({ a }) => stageOfEntry(a)))];
    await recordAudit(
      req.user,
      // Its own action for a Tata partial picklist, so the audit trail and the
      // Activity Log never file a dispatch of reserved units as indent stock.
      kind === 'split' ? 'Partial Picklist Status Updated' : 'Allocation Status Updated',
      `${label} on ${orderId}${poNumber ? ` (PO ${poNumber})` : ''} → ${stageLabel(status)}: `
        + `${moved.map(({ row, a }) => `${row.skuCode} x${a.quantity} (was ${stageLabel(stageOfEntry(a))})`).join(', ')}.`,
      req,
      {
        meta: {
          orderId,
          at,
          status,
          kind,
          batch: number,
          reference: kind === 'split' ? picklistReference(orderId, number) : null,
          poNumber,
          lines: result.modifiedCount,
          units: moved.reduce((n, { a }) => n + (a.quantity || 0), 0),
          previousStatus: fromStages.length === 1 ? fromStages[0] : null,
          newStatus: status,
          skuCodes: [...new Set(moved.map(({ row }) => row.skuCode))],
          entries: moved.map(({ row, a }) => ({
            lineId: String(row._id), skuCode: row.skuCode, seq: a.seq, quantity: a.quantity, from: stageOfEntry(a), to: status,
          })),
        },
      },
    );

    // A Tata split batch reaching Dispatched/Delivered may be the last piece
    // of the booking still outstanding, and one reaching Dispatched is
    // emailed to the customer; a no-op for every other batch and every other
    // customer type. See partialPicklist.service.js.
    await afterBatchStatusChange({ orderId, status, req, at, kind, changedAt: now });

    res.status(200).json({ success: true, data: { at, status, lines: result.modifiedCount, changed: true } });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /orders/booking/:orderId/partial-picklist
 *
 * Tata bookings only. What is left to put on a new partial picklist, per SKU
 * line, plus what is already dispatched or mid-flight.
 */
/*
 * Partial picklists are desk work on the business's bookings. The permission
 * says WHAT may be done; this says it is never done from an account confined
 * to its own records (a customer), whatever a role editor ticks — the same
 * fence utils/dataScope.js draws for every other staff-only reader.
 */
const staffScopeRefusal = (req, res) => (seesAllRecords(req.user)
  ? null
  : res.status(403).json({ success: false, message: 'Partial picklists are managed by staff only.' }));

export const getPartialPicklistView = async (req, res, next) => {
  try {
    if (staffScopeRefusal(req, res)) return undefined;
    const data = await partialPicklistView(req.params.orderId);
    res.status(200).json({ success: true, data });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    next(error);
  }
};

/**
 * POST /orders/booking/:orderId/partial-picklist
 * Body: { lines: [{ lineId, quantity }], requestedDispatchDate, remarks }
 *
 * Draw one partial picklist against a Tata booking — see
 * modules/sales/partialPicklist.service.js.
 */
export const postPartialPicklist = async (req, res, next) => {
  try {
    if (staffScopeRefusal(req, res)) return undefined;
    const { lines, requestedDispatchDate, remarks } = req.body || {};
    const result = await generatePartialPicklist({
      orderId: req.params.orderId, lines, requestedDispatchDate, remarks, actor: req.user, req,
    });
    io.emit('order-updated', { orderId: req.params.orderId });
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    next(error);
  }
};

/**
 * DELETE /orders/booking/:orderId/partial-picklist/:lineId/:seq
 * Body: { reason }
 *
 * Cancel an UNPROCESSED partial picklist batch — see
 * modules/sales/partialPicklist.service.js.
 */
export const deletePartialPicklist = async (req, res, next) => {
  try {
    if (staffScopeRefusal(req, res)) return undefined;
    const result = await cancelPartialPicklist({
      orderId: req.params.orderId,
      lineId: req.params.lineId,
      seq: req.params.seq,
      reason: req.body?.reason,
      actor: req.user,
      req,
    });
    io.emit('order-updated', { orderId: req.params.orderId });
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    next(error);
  }
};

/**
 * PATCH /orders/booking/:orderId/partial-picklist
 * Body: { at, lines?: [{ lineId, quantity }], requestedDispatchDate?, remarks? }
 *
 * Change an UNPROCESSED partial picklist — see
 * modules/sales/partialPicklist.service.js#updatePartialPicklist.
 */
export const patchPartialPicklist = async (req, res, next) => {
  try {
    if (staffScopeRefusal(req, res)) return undefined;
    const { at, lines, requestedDispatchDate, remarks } = req.body || {};
    const result = await updatePartialPicklist({
      orderId: req.params.orderId, at, lines, requestedDispatchDate, remarks, actor: req.user, req,
    });
    if (result.changed) io.emit('order-updated', { orderId: req.params.orderId });
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    next(error);
  }
};

/**
 * PUT /orders/booking/:orderId/schedule
 *
 * Set or clear the expected availability date on individual SKU lines of a
 * booking, then send the customer their delivery schedule.
 *
 * ---------------------------------------------------------------------------
 * DELIBERATELY THE MIRROR OF `scheduleIndent`
 * ---------------------------------------------------------------------------
 *
 * Same request shape (`{ items: [{ id, scheduledDate, note }] }`), same admin
 * gate, same validation, same "write first, mail after" ordering, and the same
 * treatment of a null date as WITHDRAWING a promise rather than as a no-op. An
 * admin who has scheduled an indent should not have to learn a second idiom to
 * schedule a booking, and two screens that behave differently for the same
 * decision is how one of them ends up wrong.
 *
 * The one difference is scope. An indent line is gated by its schedule — it
 * cannot reach the Selection List until the date arrives. A booking is already
 * confirmed and its stock already committed, so the date here is a promise the
 * customer is told about and nothing more. See models/Order.js.
 *
 * It takes a LIST because a booking is a list: an admin scheduling against one
 * inbound delivery sets several dates in one sitting, and that is ONE decision
 * and therefore one email.
 */
export const scheduleBooking = async (req, res, next) => {
  try {
    const orderId = req.params.orderId;
    const items = Array.isArray(req.body?.items) ? req.body.items : null;
    if (!items || items.length === 0) {
      return res.status(400).json({ success: false, message: 'Send an items array of { id, scheduledDate }.' });
    }

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const wanted = [];
    for (const raw of items) {
      const id = typeof raw?.id === 'string' ? raw.id.trim() : null;
      if (!id) continue;

      // A null date CLEARS the schedule — that is how a promise is withdrawn.
      if (raw.scheduledDate === null || raw.scheduledDate === '') {
        wanted.push({ id, date: null, note: null });
        continue;
      }
      const date = new Date(raw.scheduledDate);
      if (Number.isNaN(date.getTime())) {
        return res.status(400).json({ success: false, message: 'One of the dates could not be read.' });
      }
      if (date < startOfToday) {
        return res.status(400).json({
          success: false,
          message: 'An availability date cannot be in the past — it is what the customer is told to expect.',
        });
      }
      wanted.push({ id, date, note: typeof raw.note === 'string' ? raw.note.trim() || null : null });
    }
    if (wanted.length === 0) {
      return res.status(400).json({ success: false, message: 'No valid lines were sent.' });
    }

    // Scoped to the booking in the URL. Without this, an id from another
    // customer's booking would be schedulable through this endpoint.
    const rows = await Order.find({
      _id: { $in: wanted.map((w) => w.id) },
      orderId,
    }).sort(LINE_ORDER);
    const byId = new Map(rows.map((r) => [String(r._id), r]));

    const now = new Date();
    const updated = [];
    const skipped = [];
    let cleared = 0;

    for (const w of wanted) {
      const row = byId.get(w.id);
      if (!row) { skipped.push({ id: w.id, reason: 'Not found on this booking.' }); continue; }
      // A delivered or cancelled line has no delivery ahead of it, so promising
      // one would be telling the customer to expect goods they have had, or that
      // were called off.
      if (!SCHEDULABLE_STATUSES.includes(row.status)) {
        skipped.push({ id: w.id, skuCode: row.skuCode, reason: 'Status is ' + row.status + ', not an open booking line.' });
        continue;
      }
      row.scheduledDate = w.date;
      row.scheduledBy = w.date ? req.user._id : null;
      row.scheduledAt = w.date ? now : null;
      row.scheduleNote = w.note;
      await row.save();
      if (!w.date) cleared += 1;
      updated.push(row);
    }

    /*
     * One email, containing the customer's COMPLETE schedule — the booking lines
     * just set AND any indent lines already dated. That is what makes a customer
     * with items on both receive one delivery picture rather than two partial
     * ones. Only lines that HAVE a date are included, so clearing the last one
     * sends nothing at all rather than an empty table.
     *
     * Naming the booking additionally attaches ITS complete SKU table — every
     * line, dispatched and pending, as a spreadsheet and a PDF — in the format
     * the customer files purchase orders in. The summary above says what changed
     * across everything they hold; the attachment is the document they file
     * against this PO. The indent path passes no orderId and is unchanged.
     */
    const owner = updated[0]?.user ?? rows[0]?.user ?? null;
    const mailed = owner
      ? await sendDeliverySchedule(owner, { orderId })
      : { sent: false, total: 0 };

    await recordAudit(req.user, 'Booking Scheduled',
      'Availability scheduled for ' + updated.length + ' booking line(s).',
      req, { meta: { orderId, updated: updated.length, skipped: skipped.length, emailed: mailed.sent ? 1 : 0 } });

    res.status(200).json({
      success: true,
      message: (cleared === updated.length && cleared > 0
        ? cleared + ' schedule(s) cleared.'
        : updated.length + ' line(s) scheduled.')
        + (mailed.sent ? ' The customer has been emailed their delivery schedule.' : ''),
      data: {
        updated: updated.map((r) => ({
          id: r._id, skuCode: r.skuCode, scheduledDate: r.scheduledDate, scheduleNote: r.scheduleNote,
        })),
        skipped,
        emailed: mailed.sent,
        scheduledItems: mailed.total,
      },
    });
  } catch (error) {
    next(error);
  }
};

/*
 * MSIL PICKLIST ACCESS (rule: utils/picklistAccess.js).
 *
 * After an MSIL booking's Supply Date the customer sees only the SKUs an admin
 * approved, until the day the admin chose. These two endpoints are the
 * customer's side; the desk decides on /sales.
 *
 * Staff are not restricted: for anyone who sees every booking the answer is
 * `applies: false`, so Booking History behaves for them exactly as before.
 * For a customer the ownership rule is the timeline's, with the same 404.
 */
const ownsBooking = async (req, orderId) => {
  const first = await Order.findOne({ orderId }, 'user brand').lean();
  if (!first) return false;
  return String(first.user) === String(req.user._id) && canAccessBrand(req.user, first.brand);
};

export const getPicklistAccess = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    if (seesAllRecords(req.user)) {
      return res.status(200).json({ success: true, data: { applies: false } });
    }
    if (!(await ownsBooking(req, orderId))) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }
    const found = await accessForBooking(orderId);
    if (!found) return res.status(404).json({ success: false, message: 'Booking not found.' });
    res.status(200).json({ success: true, data: found.access });
  } catch (error) {
    next(error);
  }
};

export const requestPicklistAccess = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    if (seesAllRecords(req.user) || !(await ownsBooking(req, orderId))) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }
    await requestAccess({ orderId, note: req.body?.note, actor: req.user, req });
    const found = await accessForBooking(orderId);
    res.status(201).json({ success: true, data: found?.access ?? { applies: false } });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message, code: error.code });
    }
    next(error);
  }
};
