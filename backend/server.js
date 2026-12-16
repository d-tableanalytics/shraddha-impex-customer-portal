import dotenv from 'dotenv';
import http from 'http';
import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import app from './app.js';
import User from './models/User.js';
import { connectDatabase } from './config/database.js';
import { describePortal } from './config/portal.js';
import { runReservationExpiryChecks } from './modules/reservations/reservationExpiryJob.js';
import { runPoSettlement } from './modules/orders/poExpiryJob.js';
import { seedDefaultRoles } from './config/seedRoles.js';
import { startRoleSync, resolveUserPermissions } from './utils/roleResolver.js';
import { isAccountActive, sweepSuspendedSockets } from './utils/accountStatus.js';
import { seedBrands, loadBrands } from './utils/brandRegistry.js';
// Imported for its side effect: registers a product model per brand as the
// brand list loads, before anything asks for one.
import './utils/brandAccess.js';
import { seedInventoryDefaults } from './config/seedInventory.js';
import { seedAlertRules } from './config/seedAlertRules.js';
import { subscribeAlerts } from './modules/inventory/alert.subscriber.js';
import { sweepOverdueShipments } from './modules/inventory/upcomingAlert.service.js';
import { onEvent, EVENTS } from './utils/eventBus.js';
import { sweepUploads } from './middlewares/importUpload.js';
import { runWeeklyInventoryReport } from './modules/inventory/inventoryReport.job.js';
import { readInventoryReportConfig, describeInventoryReportConfig } from './config/inventoryReport.js';
import { runWeeklyHistoryReport } from './modules/orders/historyReport.job.js';
import { readHistoryReportConfig, describeHistoryReportConfig } from './config/historyReport.js';
import cron from 'node-cron';

import { startOutboxDrain } from './modules/inventory/outboxDrain.js';
import StockOutbox from './models/StockOutbox.js';

import { isSuperAdmin } from './middlewares/rbac.js';
dotenv.config();

const PORT = process.env.PORT || 5000;

const server = http.createServer(app);

const allowedOrigins = process.env.FRONTEND_URL ? [process.env.FRONTEND_URL] : ['http://localhost:5173'];
export const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ['GET', 'POST'],
    credentials: true
  }
});

// Controllers reach the socket server through req.app.get('io') (stock
// refreshes, the brand list). Nothing registered it, so every such broadcast
// was silently skipped.
app.set('io', io);

// Authenticate the socket handshake (same JWT as the REST API) so notifications
// can be delivered to the right person. A client without a valid token still
// connects, but joins no rooms and therefore receives nothing — it stays silent
// rather than seeing everyone's notifications.
io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    if (!token) return next();
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    // An access token only, as middlewares/auth.js requires for the REST API.
    if (decoded.type && decoded.type !== 'access') return next();
    const user = await User.findById(decoded.id).select('role status extraGrants accessMode userGrants userPermissions');
    // Status gate at the handshake, through the same predicate the REST side
    // uses — a suspended account is archived out of `users`, so `user` is null
    // for it and the socket connects anonymous (no rooms, no pushes).
    if (isAccountActive(user) && user) {
      socket.data.userId = String(user._id);
      socket.data.role = user.role;
      // Decided once per connection; the browser reconnects when its access
      // changes (frontend services/accessSync.js).
      const perms = resolveUserPermissions(user);
      socket.data.desk = perms.includes('*') || perms.includes('view_all_bookings');
    }
  } catch {
    // Invalid/expired token → connect as anonymous (no rooms).
  }
  next();
});

io.on('connection', (socket) => {
  const { userId, role } = socket.data || {};
  console.log(`[Socket] Client connected: ${socket.id}${userId ? ` (user ${userId})` : ' (anonymous)'}`);

  // Personal room for own notifications; admins additionally get the firehose.
  if (userId) {
    socket.join(`user:${userId}`);
    // The firehose is for unrestricted accounts. Asked of the permission set
    // rather than the role string so 'Super Admin' and any custom full-access
    // role join it too.
    if (isSuperAdmin({ role })) socket.join('admins');
    socket.join('authenticated');
    if (socket.data.desk) socket.join('desk');
  }

  socket.on('disconnect', () => {
    console.log(`[Socket] Client disconnected: ${socket.id}`);
  });
});

/**
 * WHO HEARS A BROADCAST.
 *
 * Controllers announce changes with `io.emit(event, payload)`. That used to
 * reach every connected browser - including ones that never signed in, and
 * every customer - so booking ids, PO numbers and customer ids of all bookings
 * went to anyone holding a socket. Rather than edit every call site, a plain
 * broadcast is routed here, by event:
 *
 *   - stock, brand and upcoming-stock refresh signals go to signed-in users
 *     (the catalogue a customer browses listens for them);
 *   - everything else (bookings, orders, indents, POs) goes to the booking
 *     desk only: users who may see all bookings.
 *
 * Targeted sends (`io.to(room).emit`) are unaffected; they never came here.
 */
const SIGNED_IN_EVENTS = new Set([
  'inventory:stock-updated', 'inventory:upcoming-updated', 'brands:updated',
]);
const broadcast = io.emit.bind(io);
io.emit = (event, ...args) => {
  if (event === 'connection' || event === 'connect') return broadcast(event, ...args);
  const room = SIGNED_IN_EVENTS.has(event) ? 'authenticated' : 'desk';
  return io.to(room).emit(event, ...args);
};

/**
 * Alert → socket bridge (Module M8).
 *
 * The alert engine writes notifications and announces them on the event bus; it
 * does not know sockets exist. This is the ONLY place the two meet, and it lives
 * here because `io` is created here.
 *
 * That direction is deliberate. The audit found `utils/notify.js` importing `io`
 * from this file, which drags HTTP startup into every module that touches a
 * notification and makes those modules untestable without booting a server. The
 * bus inverts it: modules depend on a leaf that depends on nothing.
 */
onEvent(EVENTS.NOTIFICATION_CREATED, ({ notifications, title, message, severity, alertId }) => {
  for (const n of notifications || []) {
    io.to(`user:${n.user}`).emit('inventory:alert', {
      id: n.id, alertId, severity, title, message, at: new Date().toISOString(),
    });
  }
});

/**
 * Indent → booking bridge.
 *
 * An indent becomes booked stock on four paths (the automatic FIFO pass, Indent
 * Stock Assignment, a reassignment, and the Sales Desk's Convert), and until
 * this bridge existed none of them told a single open screen. The Sales Desk
 * went on showing the indent as pending, and the booking's quantities and its
 * pick list stayed as they were, until someone reloaded the page.
 *
 * TWO broadcasts, because two different audiences are now wrong:
 *
 *   indent:converted         the booking changed — its lines, its indent
 *                            remainder and the pick list derived from them.
 *                            Booking data, so the wrapper above keeps it to
 *                            the desk room.
 *   inventory:stock-updated  the conversion reserved stock, so every free
 *                            figure on screen moved. The existing event, so
 *                            Inventory Master and the catalogue need no new
 *                            listener; `source` says what moved it. Goes to
 *                            signed-in users, as stock events always have.
 *
 * Here rather than in the service for the reason the alert bridge above is
 * here: `io` is created in this file, and the service must stay free of it.
 */
onEvent(EVENTS.INDENT_CONVERTED, (payload) => {
  io.emit('indent:converted', payload);
  if (payload?.skuCodes?.length) {
    io.emit('inventory:stock-updated', {
      skuCodes: payload.skuCodes,
      count: payload.skuCodes.length,
      source: 'indent-conversion',
      orderId: payload.orderId,
    });
  }
});

/**
 * Price → desk bridge.
 *
 * A price edited in Inventory Master changed what an open quote, a booking's
 * indent valuation and the desk's totals would read. Booking-desk only (the
 * wrapper above routes it there): customers are never shown tier prices, and
 * the payload holds SKU codes, not amounts. A booking that was already priced
 * keeps its stamped rate (pricing.service.js applyPricing), so this refreshes
 * what is DISPLAYED — it never reprices anything.
 */
onEvent(EVENTS.PRICES_UPDATED, (payload) => {
  if (payload?.skuCodes?.length) io.emit('pricing:updated', payload);
});

// Start Application
const startServer = async () => {
  await connectDatabase();

  // Seed the default RBAC roles if the collection is empty.
  await seedDefaultRoles();

  /*
   * Keep the role cache in step with writes made ELSEWHERE.
   *
   * The resolver answers from an in-memory copy of `roles`, refreshed at boot
   * and after this process's own role saves. The Employee Portal writes the
   * same collection from its own Roles & Permissions screen, and
   * `npm run roles:baseline:apply` writes it directly — neither reached this
   * process until a restart. startRoleSync() checks a two-field fingerprint
   * every few seconds and reloads only on a change (utils/roleResolver.js), so
   * a revoked permission stops working here within seconds of any save.
   */
  await startRoleSync();

  /*
   * ── DROPPING SOCKETS FOR ACCOUNTS THAT STOPPED BEING ACTIVE ─────────────
   *
   * A socket is authorised once, at connect. The server that performs a
   * suspension cuts that user's sockets itself (utils/accountStatus.js), but
   * it can only reach the sockets IT holds. Both portals run their own server
   * over one database, so a suspension in the Employee Portal leaves the
   * Customer Portal streaming to a suspended account until that socket happens
   * to drop.
   *
   * This is the same cross-process problem as the role cache, and it is solved
   * the same way: poll. One query per sweep over the distinct users currently
   * holding a socket, not one per socket, and nothing at all when no socket is
   * authenticated.
   */
  const socketSweepMs = Number(process.env.ACCOUNT_STATUS_SWEEP_MS) || 15_000;
  const socketSweep = setInterval(() => {
    sweepSuspendedSockets(io, User).catch((error) =>
      console.error(`[Socket] Account status sweep failed: ${error.message}`));
  }, socketSweepMs);
  socketSweep.unref?.();

  /*
   * The brand list (utils/brandRegistry.js), on the same terms: the built-in
   * brands are made sure of, the list is loaded before the first request, and
   * it is re-read on the same cadence so a brand added through the Employee
   * Portal reaches every brand dropdown here within a minute.
   */
  await seedBrands();
  setInterval(() => { loadBrands(); }, Number(process.env.BRAND_CACHE_REFRESH_MS) || 60_000).unref();

  // Seed the IMS master data (default stock location, global inventory
  // configuration). Idempotent — only fires when the collections are empty.
  await seedInventoryDefaults();

  // Seed one alert rule per declared type. Idempotent per type, so a newly
  // added type is seeded on the next boot without touching tuned rules.
  await seedAlertRules();

  // Bind the alert engine to the event bus. Until this runs, the projection
  // modules still emit — nobody is listening, so nothing is alerted. Deliberate:
  // a script or migration importing a service gets no alerts as a side effect.
  subscribeAlerts();

  // Clear import uploads left behind by requests that died mid-flight. The
  // service deletes each file once its rows are staged, so anything still on
  // disk is debris — and debris nobody reads accumulates until the disk fills.
  await sweepUploads();

  // Initial check on boot
  await runReservationExpiryChecks();
  // Settle the stock held by confirmed bookings: consume it where a PO was
  // raised, release it where the 7-day PO deadline has passed.
  await runPoSettlement();

  /*
    Catch up the overdue-shipment alerts on boot as well as at midnight.

    Without this, a process restarted at 09:00 would not notice a shipment that
    went past its ETA overnight until the NEXT midnight — a day and a half of
    silence on a condition the Imports team is meant to hear about promptly.
    The daily cron owns the steady state; this owns the gap a deploy leaves.
  */
  await sweepOverdueShipments();

  /**
   * The outbox's indexes must exist BEFORE the first request is served.
   *
   * `idempotencyKey` is unique, and that uniqueness is the whole reason a
   * ledger posting can be retried safely. Mongoose builds indexes in the
   * background, so without awaiting it a booking taken in the first seconds
   * after a restart could write a row the index is not yet protecting. This
   * blocks the boot until the index is in place — on an empty or small
   * collection, effectively instantly.
   *
   * Placed before startOutboxDrain() for the same reason: a worker claiming
   * rows against a half-built index is a race nobody should have to think
   * about at four in the morning.
   */
  await StockOutbox.init();

  // Drain the stock-ledger outbox. Every row is a posting whose stock mutation
  // has already committed, so this only writes history and the projection
  // derived from it — it moves no stock, sends no mail and fulfils no indent.
  // Safe to run on every instance: rows are claimed atomically, so two workers
  // cannot post the same one.
  startOutboxDrain();

  // Daily cron scheduler (runs at 00:00 every day)
  // The 7-day PO deadline is measured in elapsed hours, so it is checked every
  // hour: a booking made at 10:00 expires within the hour after its deadline,
  // not at the next midnight. Safe to repeat — see runPoSettlement.
  cron.schedule('0 * * * *', () => {
    runPoSettlement();
  });

  cron.schedule('0 0 * * *', () => {
    console.log('[Cron] Running daily reservation expiry checks...');
    runReservationExpiryChecks();
    sweepUploads();
    /*
      Inbound shipments whose ETA has passed — the red rows on Upcoming Stock.

      DAILY, AND ON THIS CRON RATHER THAN A FASTER ONE, because the condition
      has a one-day granularity: `isOverdue` compares IST day starts, so a
      shipment cannot become late at any moment other than midnight. Checking
      hourly would re-ask a question whose answer provably cannot have changed.

      Safe to repeat regardless — the dedupe index means a second run inside
      the same day touches the existing alert instead of raising (and so
      mailing) a second one.
    */
    sweepOverdueShipments();
    /*
     * THE HRMS RETENTION SWEEP IS NO LONGER RUN HERE.
     *
     * It used to sit on this cron, deleting expired audit rows, attendance
     * selfies, employee documents and inbox items. HRMS now lives in the
     * Employee Portal, which owns that job — and because both portals share one
     * database, running it in two places would have been two processes deleting
     * the same rows at the same minute.
     *
     * ⚠ THE HANDOVER IS ONLY HALF DONE UNTIL SOMEBODY ACTS.
     * The Employee Portal ships the sweep DISABLED (HRMS_RETENTION_CRON is not
     * 'enabled' in its .env). Between this deploy and that switch being flipped,
     * NOBODY runs it and retention is paused. That fails safe — nothing is
     * over-deleted — but it is unbounded, so it needs doing rather than
     * discovering. See Employee portal module/SHARED-CONTRACT.md §4.
     */
  });

  /**
   * Weekly inventory health report.
   *
   * Its own schedule rather than a passenger on the daily job: the whole point
   * is that the day and time are configurable, and folding it into a fixed
   * midnight sweep would make "send it on Monday at 08:00" impossible to
   * express. Read once here so a bad cron expression or a missing support
   * address is reported at boot, next to everything else that failed to start,
   * rather than at 08:00 on a Monday inside a detached job.
   *
   * The job NEVER throws at this callback — see the note at the top of
   * inventoryReport.job.js. An unhandled rejection here would take the portal
   * down over a spreadsheet.
   */
  const reportConfig = readInventoryReportConfig();
  describeInventoryReportConfig(reportConfig);
  if (reportConfig.usable) {
    cron.schedule(
      reportConfig.schedule,
      () => {
        console.log('[Cron] Running the weekly inventory health report...');
        runWeeklyInventoryReport({ trigger: 'schedule' });
      },
      { timezone: reportConfig.timezone },
    );
  }

  /**
   * Weekly Booking & Indent History report.
   *
   * A second, independent schedule rather than a passenger on the inventory
   * one: different audience question, different window, and a configuration an
   * operator can move without touching the other. Each job claims its own
   * period in ReportRun, so neither can send twice and neither can block the
   * other.
   *
   * Like the inventory report, this callback never throws — see the note at the
   * top of historyReport.job.js.
   */
  const historyConfig = readHistoryReportConfig();
  describeHistoryReportConfig(historyConfig);
  if (historyConfig.usable) {
    cron.schedule(
      historyConfig.schedule,
      () => {
        console.log('[Cron] Running the weekly booking & indent history report...');
        runWeeklyHistoryReport({ trigger: 'schedule' });
      },
      { timezone: historyConfig.timezone },
    );
  }
  
  server.listen(PORT, () => {
    // Named at boot because it decides which modules this process will serve.
    // A deployment pointed at the wrong domain is otherwise only discovered by
    // a user finding a screen they should not have.
    console.log(describePortal());
    console.log(`[Server] ERP Backend running on port ${PORT}`);
    console.log(`[Server] Environment: ${process.env.NODE_ENV || 'development'}`);
  });
};
// Process Error Handling
process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err);
  process.exit(1);
});

process.on('unhandledRejection', (err) => {
  console.error('[Process] Unhandled Rejection:', err);
  server.close(() => {
    process.exit(1);
  });
});

startServer();