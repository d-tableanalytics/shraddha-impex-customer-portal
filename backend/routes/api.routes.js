import express from 'express';
// The CENTRAL reservation primitive. This route used to move stock with a
// hand-rolled $inc of its own; it now takes the same path every other booking
// takes, so one function decides what a reservation is and posts its movement.
import { reserveStock } from '../utils/stockLedger.js';
import { recordAudit } from '../utils/auditLog.js';
import { defaultDispatchDate } from '../utils/dispatchDate.js';
import mongoose from 'mongoose';
import { createProductModel } from '../models/Product.js';
import { canonicalBrand } from '../utils/brandRegistry.js';
import User from '../models/User.js';
import Order from '../models/Order.js';
import MsilCode from '../models/MsilCode.js';
import Reservation from '../models/Reservation.js';
import { protect } from '../middlewares/auth.js';
import { login } from '../modules/auth/auth.controller.js';
import { loginLimiter } from '../middlewares/rateLimiters.js';
import { allowedBrandModels, brandFilter, canAccessBrand } from '../utils/brandAccess.js';

import { authorize, hasPermission, PERMISSIONS } from '../middlewares/rbac.js';
// Whose records a reader gets. The wildcard is NOT the question — see utils/dataScope.js.
import { seesAllRecords } from '../utils/dataScope.js';
const router = express.Router();

/*
 * THESE ROUTES USED TO NEED NO LOGIN AT ALL.
 *
 * This router is mounted at both /api and /api/v1. Under /api/v1 the module
 * routers mounted first answer these paths, but under /api they were reached
 * directly: POST /api/orders deducted stock and created an order for anyone,
 * and GET /api/orders returned every order with its customer's email. They now
 * carry the same checks as their /api/v1 equivalents:
 *
 *   GET  /products/:brand[/:skuCode]  signed in (as /api/v1/products)
 *   POST /orders                      create_order, for yourself unless you are the desk
 *   GET  /orders                      view_all_bookings — it lists every customer's orders
 */

// Helper to match brand parameter to correct Mongoose model
// Any configured brand (utils/brandRegistry.js), by name or key in any case.
const getProductModel = (brand) => {
  const name = canonicalBrand(brand);
  return name ? createProductModel(name) : null;
};

// 1. GET /api/products/:brand - list products with category filter and search on skuCode
router.get('/products/:brand', protect, authorize('view_catalogue', 'view_inventory', 'create_order', 'view_all_bookings'), async (req, res, next) => {
  try {
    const { brand } = req.params;
    const { category, search, limit } = req.query;
    const Model = getProductModel(brand);

    if (!Model) {
      return res.status(400).json({ success: false, message: `Invalid brand parameter: ${brand}` });
    }

    // The brand check every other catalogue path makes. Without it any signed-in
    // account could list any brand here, including one hidden from it.
    if (!canAccessBrand(req.user, brand)) {
      return res.status(403).json({ success: false, message: 'Access to this brand is restricted for your account.' });
    }

    const query = {};
    if (category) {
      query.category = category;
    }
    if (search) {
      query.skuCode = { $regex: search, $options: 'i' };
    }

    // Default cap 100; callers (e.g. the admin Inventory view) can request more to
    // see the full catalog, including low/zero-stock items. Hard-capped at 5000.
    const max = Math.min(parseInt(limit, 10) || 100, 5000);
    const products = await Model.find(query).limit(max);
    res.status(200).json({ success: true, data: products });
  } catch (error) {
    next(error);
  }
});

// 2. GET /api/products/:brand/:skuCode - single product lookup
router.get('/products/:brand/:skuCode', protect, authorize('view_catalogue', 'view_inventory', 'create_order', 'view_all_bookings'), async (req, res, next) => {
  try {
    const { brand, skuCode } = req.params;
    const Model = getProductModel(brand);

    if (!Model) {
      return res.status(400).json({ success: false, message: `Invalid brand: ${brand}` });
    }

    // The brand check every other catalogue path makes. Without it any signed-in
    // account could list any brand here, including one hidden from it.
    if (!canAccessBrand(req.user, brand)) {
      return res.status(403).json({ success: false, message: 'Access to this brand is restricted for your account.' });
    }

    const product = await Model.findOne({ skuCode });
    if (!product) {
      return res.status(404).json({ success: false, message: `Product ${skuCode} not found` });
    }

    res.status(200).json({ success: true, data: product });
  } catch (error) {
    next(error);
  }
});

// 3. POST /api/orders - create an order and adjust product inventory
router.post('/orders', protect, authorize(PERMISSIONS.CREATE_ORDER), async (req, res, next) => {
  /*
   * TRADEOFF NOTE ON CONRENCY AND CONSISTENCY:
   * To ensure bookedQuantity and availableForSale values remain consistent during parallel purchases,
   * we must use MongoDB multi-document transactions (session.startTransaction()). 
   * However, transactions require MongoDB Replica Sets or Sharded Clusters.
   * If running a standalone Mongo instance, a standard session.withTransaction will error.
   * Below, we use atomic findOneAndUpdate operators as a robust, non-transactional fallback 
   * that runs safely on standalone instances while guaranteeing atomic count adjustments, 
   * or a full Mongoose transaction block if MongoDB replica set is available.
   */
  const session = await mongoose.startSession();

  try {
    session.startTransaction();

    const { brand, skuCode, requestedQty, email, poNumber, remarks, company } = req.body;
    // Generated up front: the ledger movement and the audit entry both quote it.
    const orderId = `SHR-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;

    // Validation refusals end the transaction they opened. Nothing has been
    // written at this point, so no reservation can strand either way; an
    // abandoned session is simply a resource nobody freed.
    const refuse = async (message) => {
      await session.abortTransaction().catch(() => {});
      session.endSession();
      return res.status(400).json({ success: false, message });
    };

    if (!brand || !skuCode || !requestedQty || requestedQty <= 0) {
      return refuse('Brand, SKU, and positive quantity are required.');
    }

    const Model = getProductModel(brand);
    if (!Model) {
      return refuse(`Invalid brand: ${brand}`);
    }

    // Find and update product atomically inside session
    const product = await Model.findOne({ skuCode }).session(session);
    if (!product) {
      throw new Error(`Product SKU ${skuCode} not found.`);
    }

    if (product.availableForSale < requestedQty) {
      throw new Error(`Insufficient stock. Available: ${product.availableForSale}`);
    }

    // MSIL Code Validation — only enforced when a code is actually assigned.
    if (product.msilCode) {
      const msilDoc = await MsilCode.findOne({ code: product.msilCode }).session(session);
      if (!msilDoc || msilDoc.status !== 'Active') {
        throw new Error(`MSIL Code ${product.msilCode} for product ${product.skuCode} is inactive or does not exist.`);
      }
    }

    /*
     * ── RESERVE THROUGH THE CENTRAL PRIMITIVE ────────────────────────────
     *
     * This was a hand-rolled guarded $inc with a hand-rolled ledger posting
     * after the commit. Both were correct in isolation, and that was the
     * problem: a second implementation of "reserve stock" drifts from the one
     * every other booking path uses, and this one had already drifted — see
     * the order row below.
     *
     * reserveStock() performs the SAME guarded $inc (available -> booked,
     * conditional on availableForSale >= qty, so concurrent callers cannot
     * oversell) and posts the RESERVE movement through the outbox itself. The
     * posting now happens inside the transaction, as it does on every other
     * path; utils/dualWrite.js is built for exactly that and never throws.
     *
     * The shortfall check above is untouched, so the 400 and its message are
     * byte-for-byte what they were. A false return here means stock went
     * between the check and the take, and gets the same answer.
     */
    const reserved = await reserveStock(product, requestedQty, session, {
      workflow: 'order-create',
      referenceType: 'booking',
      referenceId: orderId,
      actor: req.user,
      req,
    });
    if (!reserved) {
      // Another booking took the stock between the check and the write. Same
      // message and status as the check above — a caller cannot tell which of
      // the two refused it, and does not need to.
      throw new Error(`Insufficient stock. Available: ${Math.max(0, product.availableForSale)}`);
    }

    // Whose order this is. A customer books for themselves, whatever `email`
    // says; only the desk (view_all_bookings) books on behalf of an account.
    // An unknown email is refused — it used to be charged to the first Admin.
    let userDoc;
    if (hasPermission(req.user, PERMISSIONS.VIEW_ALL_BOOKINGS) && email) {
      const userEmail = String(email).trim().toLowerCase();
      userDoc = await User.findOne({ email: userEmail }).session(session);
      if (!userDoc) {
        throw new Error(`No account with the email ${userEmail}.`);
      }
    } else {
      userDoc = await User.findById(req.user._id).session(session);
    }

    // The CUSTOMER the order is for must carry the brand — the desk may book
    // on someone's behalf, but not a brand that customer cannot see.
    if (!canAccessBrand(userDoc, brand)) {
      throw new Error(`This account does not have access to ${brand}.`);
    }

    /*
     * ── D8: THE ROW HAS TO BE A BOOKING, NOT A NOTE ABOUT ONE ────────────
     *
     * This route wrote `requestedQty` and nothing else, leaving `confirmedQty`
     * at its default of 0 while real units sat in `bookedQuantity`.
     *
     * EVERY settlement path reads `confirmedQty` — utils/stockSettlement.js is
     * literally `const qty = row.confirmedQty || 0`. So cancelling or expiring
     * one of these bookings released ZERO units and the stock stayed booked
     * for ever. Availability was understated permanently, and because
     * `available + booked === total` still held, no integrity check could see
     * it. That is the defect recorded as D8.
     *
     * The three quantity fields now carry what every other booking row carries:
     *
     *   requestedQty  = confirmed, for back-compat (models/Order.js says so)
     *   bookedQty     = what the caller asked for
     *   confirmedQty  = what stock actually covered
     *
     * They are all equal here, and that is not an accident: this endpoint
     * refuses a shortfall outright (the 400 above) rather than splitting the
     * remainder into an indent. That legacy rule is DELIBERATELY left alone.
     *
     * `lineSeq`, `stockState` and `scheduledDate` are the other three fields a
     * booking needs to take part in the lifecycle: the picklist sorts by
     * lineSeq, the expiry job and settleBooking claim on stockState, and the
     * Sales Desk shows an empty Dispatch Date cell without a scheduledDate.
     *
     * `status: 'Booked'` and the `SHR-` id are UNCHANGED. Both are visible in
     * the response, both are part of what a caller may be matching on, and
     * neither obstructs the lifecycle: the expiry job selects on
     * `status != 'Cancelled'` and `stockState`, the PO lock keys on
     * `poNumber`, and 'Booked' is in AMENDABLE_STATUSES.
     */
    const bookedAt = new Date();
    const newOrder = await Order.create([{
      brand: canonicalBrand(brand),
      user: userDoc._id,
      status: 'Booked',
      orderId,
      lineSeq: 0,
      skuCode,
      requestedQty,
      bookedQty: requestedQty,
      confirmedQty: requestedQty,
      pendingQty: 0,
      stockState: 'reserved',
      company: company || userDoc.company,
      poNumber,
      remarks,
      emailId: userDoc.email,
      category: Array.isArray(product.category) ? product.category.join(', ') : (product.category || null),
      msilCode: product.msilCode || null,
      boxNo: product.boxNo || null,
      vendorCode: product.vendorCode || null,
      date: bookedAt,
      orderTimestamp: bookedAt,
      scheduledDate: defaultDispatchDate(bookedAt),
      scheduledAt: bookedAt,
    }], { session });

    /*
     * The audit entry this route never wrote. 'Reservation Confirmed' is the
     * action the Activity Log already knows how to render ("Booking
     * confirmed", module Booking — see AUDIT_ACTIONS in
     * modules/inventory/activity.service.js), so a booking made here reads the
     * same as one made anywhere else rather than falling through to the
     * catch-all. Inside the transaction: a rolled-back booking leaves no trail
     * claiming it happened.
     */
    await recordAudit(
      req.user,
      'Reservation Confirmed',
      `Legacy API booking ${orderId}: ${requestedQty} x ${skuCode} (${canonicalBrand(brand)}).`,
      req,
      { session, meta: { orderId, skuCode, brand: canonicalBrand(brand), quantity: requestedQty, source: 'POST /api/orders' } },
    );

    await session.commitTransaction();
    session.endSession();

    res.status(201).json({ success: true, data: newOrder[0] });
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    res.status(400).json({ success: false, message: error.message });
  }
});

// 4. GET /api/orders - list/filter orders by company and status
router.get('/orders', protect, authorize(PERMISSIONS.VIEW_ALL_BOOKINGS), async (req, res, next) => {
  try {
    const { company, status } = req.query;
    const query = {};

    if (company) {
      query.company = company;
    }
    if (status) {
      query.status = status;
    }

    const orders = await Order.find(query).populate('user', 'email company role').sort({ createdAt: -1 });
    res.status(200).json({ success: true, data: orders });
  } catch (error) {
    next(error);
  }
});

// 5. POST /api/auth/login
//
// This route used to hold a SECOND login implementation: a raw
// `user.password !== String(password)` comparison, no hashing, no rate limit,
// no token, no audit entry. It sat beside the real one in
// modules/auth/auth.controller.js and quietly undid it — an attacker with a
// list of emails could brute-force here while the front door was throttled.
//
// It now delegates to the one secure implementation, so both paths get bcrypt
// verification, the login rate limiter, refresh-cookie issuance, plaintext
// migration and an audit trail. The route is kept rather than deleted so any
// client still calling it keeps working, through the correct flow.
router.post('/auth/login', loginLimiter, login);

// 6. GET /api/dashboard/stats - real KPIs for the dashboard
router.get('/dashboard/stats', protect, authorize('view_dashboard'), async (req, res, next) => {
  try {
    let orderQuery = {};
    /*
     * THE OWNERSHIP FENCE, not the wildcard.
     *
     * This used to read `!isSuperAdmin(req.user)`, which confined every account
     * that is not unrestricted — Sales, Inventory Manager, Management, every
     * custom role — to bookings it OWNS. Staff own none, so the whole dashboard
     * reported zero to anyone the Super Admin had ticked `view_dashboard` for.
     * A customer is still held to their own bookings. See utils/dataScope.js.
     */
    if (req.user && !seesAllRecords(req.user)) {
      orderQuery.user = req.user._id;
    }

    // Order KPIs are brand-scoped too, so a hidden brand's bookings never show
    // up in the dashboard counts.
    Object.assign(orderQuery, brandFilter(req.user));

    const allowedModels = allowedBrandModels(req.user).map(([Model]) => Model);

    // Product counts and low-stock queries across allowed brands only
    const counts = await Promise.all(
      allowedModels.map(async (model) => {
        const [total, low] = await Promise.all([
          model.countDocuments(),
          model.countDocuments({ availableForSale: { $lte: 0 } }),
        ]);
        return { total, low };
      })
    );

    const totalProducts = counts.reduce((sum, c) => sum + c.total, 0);
    const lowStockAlerts = counts.reduce((sum, c) => sum + c.low, 0);

    // Booking status breakdown. "In process" = PO Received + Ready for Dispatch
    // (plus legacy 'Booked' records).
    const [totalOrders, bookedOrders, dispatchedOrders, deliveredOrders] = await Promise.all([
      Order.countDocuments(orderQuery),
      Order.countDocuments({ ...orderQuery, status: { $in: ['PO Received', 'Ready for Dispatch', 'Booked'] } }),
      Order.countDocuments({ ...orderQuery, status: 'Dispatched' }),
      Order.countDocuments({ ...orderQuery, status: 'Delivered' }),
    ]);

    // Active users
    const activeUsers = await User.countDocuments({ status: 'Active' });

    // Pending backorders (unfulfilled reservation quantities). Admin sees all;
    // customers see only their own.
    const pendingReservationFilter = { status: { $in: ['Pending', 'Partially Confirmed'] } };
    if (req.user && !seesAllRecords(req.user)) {
      pendingReservationFilter.customerId = req.user._id;
    }
    const [pendingBackorders, pendingBackorderAgg, indentAgg] = await Promise.all([
      Reservation.countDocuments(pendingReservationFilter),
      Reservation.aggregate([
        { $match: pendingReservationFilter },
        { $group: { _id: null, qty: { $sum: '$quantity' } } }
      ]),
      /**
       * Indents, counted the way the Indent History screen counts them.
       *
       * An indent is a GROUP of pending lines sharing one indentNumber — the
       * remainder of a single booking confirmation — not one line. Counting
       * documents instead, which is what `pendingBackorders` above does, gives
       * a bigger number for the same thing: a five-SKU indent counts as five.
       * The two screens then disagree about how many indents exist, and the
       * dashboard is the one that looks wrong, because Indent History is where
       * you go to count them by hand.
       *
       * `$ifNull: ['$indentNumber', '$_id']` puts each ungrouped legacy row in
       * a bucket of its own, exactly as groupIndents() does in the browser.
       */
      Reservation.aggregate([
        { $match: pendingReservationFilter },
        { $group: { _id: { $ifNull: ['$indentNumber', '$_id'] }, qty: { $sum: '$quantity' } } },
        { $group: { _id: null, count: { $sum: 1 }, qty: { $sum: '$qty' } } }
      ])
    ]);
    const pendingBackorderQty = pendingBackorderAgg[0]?.qty || 0;
    // Total Indent Count / Total Indent Quantity, for the dashboard tiles.
    const totalIndentCount = indentAgg[0]?.count || 0;
    const totalIndentQty = indentAgg[0]?.qty || 0;

    // ── Booking-to-Order conversion analytics ──────────────────────────────
    // The funnel mirrors the customer flow:
    //   Add to selection list  → Reserved      (in list, awaiting confirmation)
    //   Confirm the list       → Confirmed     (fulfilled from stock)  → an Order
    //   Stock unavailable      → Pending       (backorder)
    //
    // Booked (total demand) = Reserved + Confirmed + Pending — everything that
    // ever entered the funnel. Confirmed / Pending are outcomes of confirmation.
    //   Reserved  = Σ Reservation.quantity where status 'Reserved'
    //   Confirmed = Σ Order.confirmedQty
    //   Pending   = Σ Reservation.quantity where status Pending / Partially Confirmed
    // Each demand unit is counted in exactly one bucket, so the three sum to Booked.
    // (Order.bookedQty already contains a partial's confirmed + pending remainder,
    //  so we add only fully-Pending reservations to it, never the partial remainder.)
    const reservedFilter = { status: 'Reserved' };
    const fullyPendingFilter = { status: 'Pending' };
    if (req.user && !seesAllRecords(req.user)) {
      reservedFilter.customerId = req.user._id;
      fullyPendingFilter.customerId = req.user._id;
    }

    const [orderTotalsAgg, fullyPendingAgg, reservedAgg] = await Promise.all([
      Order.aggregate([
        { $match: orderQuery },
        {
          $group: {
            _id: null,
            booked: { $sum: { $ifNull: ['$bookedQty', '$requestedQty'] } },
            confirmed: { $sum: { $ifNull: ['$confirmedQty', '$requestedQty'] } }
          }
        }
      ]),
      Reservation.aggregate([
        { $match: fullyPendingFilter },
        { $group: { _id: null, qty: { $sum: '$quantity' } } }
      ]),
      Reservation.aggregate([
        { $match: reservedFilter },
        { $group: { _id: null, qty: { $sum: '$quantity' } } }
      ])
    ]);

    const ordersBooked = orderTotalsAgg[0]?.booked || 0;
    const totalConfirmed = orderTotalsAgg[0]?.confirmed || 0;
    const fullyPendingQty = fullyPendingAgg[0]?.qty || 0;
    const totalReserved = reservedAgg[0]?.qty || 0;   // in selection list, not yet confirmed
    const totalPending = pendingBackorderQty;        // Pending + Partially Confirmed
    // Booked demand = confirmed + partial-pending (in ordersBooked) + fully-pending + reserved
    const totalBooked = ordersBooked + fullyPendingQty + totalReserved;
    const conversionRate = totalBooked > 0
      ? Math.round((totalConfirmed / totalBooked) * 10000) / 100
      : 0;

    // Demand-vs-fulfilment trend over a selectable range. Short ranges group by
    // day; longer ranges group by month.
    //   ?range=15d | 1m | 3m | 6m (default) | 12m
    const RANGES = {
      '15d': { unit: 'day', count: 15 },
      '1m': { unit: 'day', count: 30 },
      '3m': { unit: 'month', count: 3 },
      '6m': { unit: 'month', count: 6 },
      '12m': { unit: 'month', count: 12 },
    };
    const range = RANGES[req.query.range] || RANGES['6m'];

    const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const byDay = range.unit === 'day';

    // Window start.
    const startDate = new Date();
    startDate.setHours(0, 0, 0, 0);
    if (byDay) {
      startDate.setDate(startDate.getDate() - (range.count - 1));
    } else {
      startDate.setMonth(startDate.getMonth() - (range.count - 1));
      startDate.setDate(1);
    }

    // Grouping key: by day (year-month-day) or by month (year-month).
    const groupId = byDay
      ? { year: { $year: '$FIELD' }, month: { $month: '$FIELD' }, day: { $dayOfMonth: '$FIELD' } }
      : { year: { $year: '$FIELD' }, month: { $month: '$FIELD' } };
    const idFor = (field) => JSON.parse(JSON.stringify(groupId).replace(/\$FIELD/g, field));

    const [orderTrend, pendingTrend, reservedTrend] = await Promise.all([
      Order.aggregate([
        { $match: { ...orderQuery, createdAt: { $gte: startDate } } },
        {
          $group: {
            _id: idFor('$createdAt'),
            count: { $sum: 1 },
            booked: { $sum: { $ifNull: ['$bookedQty', '$requestedQty'] } },
            confirmed: { $sum: { $ifNull: ['$confirmedQty', '$requestedQty'] } }
          }
        }
      ]),
      Reservation.aggregate([
        { $match: { ...fullyPendingFilter, updatedAt: { $gte: startDate } } },
        { $group: { _id: idFor('$updatedAt'), booked: { $sum: '$quantity' } } }
      ]),
      Reservation.aggregate([
        { $match: { ...reservedFilter, createdAt: { $gte: startDate } } },
        { $group: { _id: idFor('$createdAt'), booked: { $sum: '$quantity' } } }
      ])
    ]);

    const keyOf = (id) => byDay ? `${id.year}-${id.month}-${id.day}` : `${id.year}-${id.month}`;
    const orderMap = new Map(orderTrend.map(o => [keyOf(o._id), o]));
    const pendMap = new Map(pendingTrend.map(p => [keyOf(p._id), p]));
    const resvMap = new Map(reservedTrend.map(r => [keyOf(r._id), r]));

    const trendFormatted = [];
    const cursor = new Date(startDate);
    for (let i = 0; i < range.count; i++) {
      const y = cursor.getFullYear();
      const m = cursor.getMonth() + 1;
      const d = cursor.getDate();
      const key = byDay ? `${y}-${m}-${d}` : `${y}-${m}`;
      const o = orderMap.get(key);
      const p = pendMap.get(key);
      const rv = resvMap.get(key);
      const confirmed = o?.confirmed || 0;
      const booked = (o?.booked || 0) + (p?.booked || 0) + (rv?.booked || 0);
      trendFormatted.push({
        name: byDay ? `${d} ${MONTH_NAMES[m - 1]}` : MONTH_NAMES[m - 1],
        booked,
        confirmed,
        unfulfilled: Math.max(0, booked - confirmed), // reserved (in list) + pending backorder
        orders: o?.count || 0, // retained for back-compat (CSV export)
        qty: confirmed
      });
      if (byDay) cursor.setDate(cursor.getDate() + 1);
      else cursor.setMonth(cursor.getMonth() + 1);
    }

    // Recent orders for the activity feed (fixed-height scrollable list)
    const recentOrders = await Order.find(orderQuery)
      .sort({ createdAt: -1 })
      .limit(15)
      .select('orderId skuCode status company createdAt orderTimestamp date brand requestedQty bookedQty confirmedQty pendingQty')
      .lean();

    res.status(200).json({
      success: true,
      data: {
        totalProducts,
        lowStockAlerts,
        totalOrders,
        bookedOrders,
        dispatchedOrders,
        deliveredOrders,
        activeUsers,
        pendingBackorders,
        pendingBackorderQty,
        // Indents as the Indent History screen counts them — grouped, not per
        // line. `pendingBackorders` above stays as it was for anything still
        // reading it, but the dashboard tiles use these.
        totalIndentCount,
        totalIndentQty,
        // The lines behind those indents, so a tile can say "12 indents across
        // 30 lines" without a second request.
        totalIndentLines: pendingBackorders,
        // Booking-to-Order conversion metrics
        totalBooked,
        totalConfirmed,
        totalPending,
        totalReserved, // in selection list, awaiting confirmation
        conversionRate,
        monthlyTrend: trendFormatted,
        recentOrders,
      }
    });
  } catch (error) {
    next(error);
  }
});

export default router;
