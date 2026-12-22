/**
 * What the UI offers the signed-in user.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE SERVER IS NOW THE SOURCE; THIS IS THE FALLBACK
 * ─────────────────────────────────────────────────────────────────────────
 *
 * This file used to be a hand-maintained MIRROR of the backend's role map, with
 * a comment asking whoever touched one to remember the other. That works until
 * roles become editable at runtime, which is the entire point of the new model:
 * a Super Admin can now invent a role this file has never heard of, and a
 * mirror cannot mirror something that did not exist when it was written.
 *
 * So /auth/me returns the user's resolved permissions, and permissionsFor()
 * reads them. The map below is kept only as a FALLBACK, for the window between
 * the app booting and the profile arriving, and for an older server that does
 * not send the field yet. It is deliberately still accurate for the seven
 * built-in roles, so that window shows the right menu rather than an empty one.
 *
 * NEVER THE ENFORCEMENT POINT. Every sales and inventory endpoint re-checks
 * permissions and the PO lock server-side, so hiding a button here is a
 * convenience, not a control.
 */

import { CLOSED_BOOKING_STATUSES } from "../constants/bookingLifecycle";

export const PERMISSIONS = {
  CREATE_ORDER: "create_order",
  MANAGE_ORDERS: "manage_orders",
  MANAGE_INVENTORY: "manage_inventory",
  MANAGE_USERS: "manage_users",
  MANAGE_CUSTOMER_USERS: "manage_customer_users",
  MANAGE_ROLES: "manage_roles",
  VIEW_REPORTS: "view_reports",
  VIEW_ALL_BOOKINGS: "view_all_bookings",
  EDIT_BOOKING_PRE_PO: "edit_booking_pre_po",
  RAISE_PO: "raise_po",
  OVERRIDE_PO_LOCK: "override_po_lock",
  // Add a product or move a quantity on a booking whose PO is already out.
  // Narrower than OVERRIDE_PO_LOCK and held by Sales — see the note in
  // backend/config/permissions.js, which this mirrors.
  AMEND_BOOKING_POST_PO: "amend_booking_post_po",
  // See the four tier prices and choose which one a customer is offered.
  // MIRRORS backend/config/permissions.js — the server refuses the pricing
  // routes without it, so this only decides what the screen offers.
  VIEW_PRICING: "view_pricing",
  // Change the price schedule (Update Stock -> Pricing, SKU Pricing import).
  MANAGE_PRICING: "manage_pricing",

  // Inventory Management System. The full set is mirrored so the map does not
  // need reopening for each module; only the M1 four are used by any screen yet.
  VIEW_INVENTORY: "view_inventory",
  // Per-screen view keys. MIRRORS backend/config/permissions.js.
  VIEW_INVENTORY_DASHBOARD: "view_inventory_dashboard",
  VIEW_INVENTORY_HEALTH: "view_inventory_health",
  VIEW_INVENTORY_IMPORT: "view_inventory_import",
  MANAGE_INVENTORY_MASTER: "manage_inventory_master",
  MANAGE_BOX_NUMBER: "manage_box_number",
  CONFIGURE_INVENTORY: "configure_inventory",
  EXPORT_INVENTORY: "export_inventory",
  VIEW_STOCK_LEDGER: "view_stock_ledger",
  POST_STOCK_IN: "post_stock_in",
  // Indent Stock Assignment: which customer indent arriving stock goes to.
  ASSIGN_INDENT_STOCK: "assign_indent_stock",
  // Re-assign or cancel an inward allocation already made. The server accepts
  // this OR assign_indent_stock (inventory.routes.js MAY_AMEND_ALLOCATION).
  AMEND_INDENT_ALLOCATION: "amend_indent_allocation",
  // Tata customers: draw, modify or cancel a partial picklist against a
  // booking's own reserved quantity. MIRRORS backend/config/permissions.js.
  GENERATE_PARTIAL_PICKLIST: "generate_partial_picklist",
  POST_STOCK_OUT: "post_stock_out",
  ADJUST_STOCK: "adjust_stock",
  APPROVE_ADJUSTMENT: "approve_adjustment",
  PERFORM_COUNT: "perform_count",
  APPROVE_COUNT: "approve_count",
  TRANSFER_STOCK: "transfer_stock",
  // Admin-only. Its own permission because deleting a catalogue entry is
  // not master-data maintenance - see the note in rbac.js.
  DELETE_SKU: "delete_sku",

  // Customer Portal. These name access that used to be decided by the sidebar
  // with no permission behind it - see config/permissions.js on the server.
  VIEW_DASHBOARD: "view_dashboard",
  VIEW_ORDERS: "view_orders",
  VIEW_CATALOGUE: "view_catalogue",
  VIEW_PROFILE: "view_profile",
  EDIT_PROFILE: "edit_profile",
  VIEW_HELP: "view_help",

  // HRMS entry tiers. MIRRORS backend/config/permissions.js.
  //
  // These decide which HRMS ROLES an account holds, not what it may do once it
  // holds them - that lives with HRMS, in the Employee Portal,
  // which useHrmsPermissions reads from the actor the server resolved. So no
  // HRMS screen should ever ask about a key below; ask `can(module, action,
  // scope)` instead. They are here so the permission matrix and the role
  // fallback can name them.
  // Per-action Administration keys. MIRRORS backend/config/permissions.js.
  CREATE_USERS: "create_users",
  EDIT_USERS: "edit_users",
  DELETE_USERS: "delete_users",
  CREATE_ROLES: "create_roles",
  EDIT_ROLES: "edit_roles",
  DELETE_ROLES: "delete_roles",
  // Order-to-Dispatch. MIRRORS backend/config/permissions.js.
  VIEW_O2D: "view_o2d",
  CREATE_O2D_ORDER: "create_o2d_order",
  WORK_O2D_STAGE: "work_o2d_stage",
  HOLD_O2D: "hold_o2d",
  OVERRIDE_O2D: "override_o2d",
  EXIT_O2D: "exit_o2d",
  VIEW_O2D_ANALYTICS: "view_o2d_analytics",
  MANAGE_O2D_MASTERS: "manage_o2d_masters",
  /**
   * The Process Coordinator's two FMS keys. MIRRORS backend/config/permissions.js,
   * where the reasoning for each is written out. FMS itself is Employee-Portal
   * only; the keys are mirrored here for the same reason the Sales Desk key is -
   * this file is what the role matrix compiles against, and a key missing from
   * it is a grant this portal would silently drop when a role is saved.
   */
  ASSIGN_O2D_STAGE: "assign_o2d_stage",
  ACT_ON_BEHALF_O2D: "act_on_behalf_o2d",
  // Work Queue. MIRRORS backend/config/permissions.js.
  VIEW_WORK_QUEUE: "view_work_queue",
  CREATE_WORK_QUEUE_TASK: "create_work_queue_task",
  ASSIGN_WORK_QUEUE_TASK: "assign_work_queue_task",
  /**
   * Work and complete a task assigned to SOMEBODY ELSE, without becoming its
   * owner. Held by the PC role and the wildcards, and by nobody else.
   */
  ACT_ON_BEHALF_WORK_QUEUE: "act_on_behalf_work_queue",
  EDIT_WORK_QUEUE_TASK: "edit_work_queue_task",
  COMPLETE_WORK_QUEUE_TASK: "complete_work_queue_task",
  MANAGE_WORK_QUEUE: "manage_work_queue",
  MANAGE_WORK_QUEUE_TRASH: "manage_work_queue_trash",
  /**
   * Works the WHOLE Work Queue - everybody's tasks, not just your own, and the
   * reassign/verify/stop controls. MIRRORS backend/config/permissions.js.
   * Deliberately not MANAGE_WORK_QUEUE, which every task-doer holds.
   */
  ADMINISTER_WORK_QUEUE: "administer_work_queue",
  VIEW_WORK_QUEUE_ACTIVITY: "view_work_queue_activity",

  /**
   * ── READ-ONLY VIEW KEYS ─────────────────────────────────────────────────
   *
   * MIRRORS backend/config/permissions.js. Eight screens used to spell their
   * View cell with the key that also authorises writing them, so "View only"
   * was not a thing they could be granted. Each has a read key now; the old key
   * stays a `legacyView` admitter on its cell, so nothing a role reaches today
   * stops being reachable.
   */
  VIEW_CREATE_BOOKING: "view_create_booking",
  VIEW_PRODUCT_CONTENT: "view_product_content",
  VIEW_BRANDS: "view_brands",
  VIEW_INDENT_ASSIGNMENT: "view_indent_assignment",
  VIEW_O2D_MASTERS: "view_o2d_masters",
  VIEW_WORK_QUEUE_TRASH: "view_work_queue_trash",
  VIEW_ADMIN_OVERVIEW: "view_admin_overview",
  VIEW_CUSTOMER_USERS: "view_customer_users",
  VIEW_USERS: "view_users",
  VIEW_ROLES: "view_roles",

  /** Customer Management's writes, split per action. MIRRORS the backend. */
  CREATE_CUSTOMER_USERS: "create_customer_users",
  EDIT_CUSTOMER_USERS: "edit_customer_users",
  DELETE_CUSTOMER_USERS: "delete_customer_users",
  // Admin → Email Settings (backend/config/permissions.js).
  VIEW_EMAIL_SETTINGS: "view_email_settings",
  MANAGE_EMAIL_SETTINGS: "manage_email_settings",

  /** Choose which tier price a booking is quoted at. MIRRORS the backend. */
  SET_BOOKING_PRICING: "set_booking_pricing",

  ACCESS_HRMS: "access_hrms",
  MANAGE_HRMS_TEAM: "manage_hrms_team",
  MANAGE_HRMS_PEOPLE: "manage_hrms_people",
  MANAGE_HRMS_PAYROLL: "manage_hrms_payroll",
  MANAGE_HRMS_HIRING: "manage_hrms_hiring",
  MANAGE_HRMS_ASSETS: "manage_hrms_assets",
  AUDIT_HRMS: "audit_hrms",
  ADMINISTER_HRMS: "administer_hrms",
};

/** Open to any signed-in account. Mirrors PORTAL_BASICS on the server. */
const PORTAL_BASICS = [
  PERMISSIONS.VIEW_DASHBOARD,
  PERMISSIONS.VIEW_CATALOGUE,
  PERMISSIONS.VIEW_PROFILE,
  PERMISSIONS.EDIT_PROFILE,
  PERMISSIONS.VIEW_HELP,
];

/**
 * The backend's task-doer bundle (backend/config/permissions.js WORK_QUEUE_DOER):
 * every role that does tasks holds the same five Work Queue keys.
 *
 * ASSIGN_WORK_QUEUE_TASK IS DELIBERATELY NOT HERE. It was, and that is what
 * let any team hand work to other people: every role that does tasks held the
 * key deciding WHO does them. Naming a doer is a scheduling decision rather
 * than part of doing your own work, so it belongs to PC and the wildcards.
 */
const WORK_QUEUE_DOER = [
  PERMISSIONS.VIEW_WORK_QUEUE,
  PERMISSIONS.CREATE_WORK_QUEUE_TASK,
  PERMISSIONS.EDIT_WORK_QUEUE_TASK,
  PERMISSIONS.COMPLETE_WORK_QUEUE_TASK,
  PERMISSIONS.MANAGE_WORK_QUEUE,
];

/**
 * Fallback only. See the note at the top of the file: this answers for the
 * built-in roles while the profile is in flight, and the server answers for
 * everyone once it arrives.
 *
 * A COPY of BASELINE_ROLE_PERMISSIONS in backend/config/permissions.js, where
 * the reasoning for each role is written out. permissions.test.js asserts the
 * two are equal, so a change on the server fails the build until it is copied
 * here. SYSTEM_ROLE_NAMES (and so isCustomRole) is derived from these keys.
 */
export const FALLBACK_ROLE_PERMISSIONS = {
  "Super Admin": ["*"],
  Admin: ["*"],
  HR: [...PORTAL_BASICS, PERMISSIONS.ADMINISTER_HRMS],
  /**
   * PC - the Process Coordinator: the only role that SCHEDULES work.
   *
   * The doer bundle like everybody else, plus the two keys nobody else has -
   * naming a task's doer, and working a task assigned to someone else. NOT an
   * administrative role: no ADMINISTER_WORK_QUEUE, so the routine catalogue,
   * the scoreboards and the trash stay closed to it.
   */
  PC: [
    ...PORTAL_BASICS,
    ...WORK_QUEUE_DOER,
    PERMISSIONS.ASSIGN_WORK_QUEUE_TASK,
    PERMISSIONS.ACT_ON_BEHALF_WORK_QUEUE,
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.WORK_O2D_STAGE,
    // The same two capabilities on the FMS side: scheduling a stage, and
    // working one that is somebody else's.
    PERMISSIONS.ASSIGN_O2D_STAGE,
    PERMISSIONS.ACT_ON_BEHALF_O2D,
  ],
  Billing: [
    ...PORTAL_BASICS,
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.WORK_O2D_STAGE,
    ...WORK_QUEUE_DOER,
  ],
  Accounts: [
    ...PORTAL_BASICS,
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.WORK_O2D_STAGE,
    ...WORK_QUEUE_DOER,
  ],
  "Billing Head": [
    ...PORTAL_BASICS,
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.WORK_O2D_STAGE,
    PERMISSIONS.HOLD_O2D,
    PERMISSIONS.OVERRIDE_O2D,
    PERMISSIONS.EXIT_O2D,
    PERMISSIONS.VIEW_O2D_ANALYTICS,
    ...WORK_QUEUE_DOER,
  ],
  Sales: [
    ...PORTAL_BASICS,
    PERMISSIONS.VIEW_ORDERS,
    PERMISSIONS.VIEW_ALL_BOOKINGS,
    PERMISSIONS.MANAGE_CUSTOMER_USERS,
    PERMISSIONS.EDIT_BOOKING_PRE_PO,
    PERMISSIONS.RAISE_PO,
    PERMISSIONS.AMEND_BOOKING_POST_PO,
    PERMISSIONS.MANAGE_ORDERS,
    PERMISSIONS.VIEW_PRICING,
    PERMISSIONS.VIEW_REPORTS,
    PERMISSIONS.VIEW_INVENTORY,
    PERMISSIONS.VIEW_INVENTORY_DASHBOARD,
    PERMISSIONS.VIEW_INVENTORY_HEALTH,
    PERMISSIONS.VIEW_INVENTORY_IMPORT,
    PERMISSIONS.ASSIGN_INDENT_STOCK,
    PERMISSIONS.GENERATE_PARTIAL_PICKLIST,
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.CREATE_O2D_ORDER,
    PERMISSIONS.WORK_O2D_STAGE,
    ...WORK_QUEUE_DOER,
    PERMISSIONS.MANAGE_PRICING,
  ],
  "Inventory Manager": [
    ...PORTAL_BASICS,
    PERMISSIONS.VIEW_INVENTORY,
    PERMISSIONS.VIEW_INVENTORY_DASHBOARD,
    PERMISSIONS.VIEW_INVENTORY_HEALTH,
    PERMISSIONS.VIEW_INVENTORY_IMPORT,
    PERMISSIONS.VIEW_STOCK_LEDGER,
    PERMISSIONS.MANAGE_INVENTORY_MASTER,
    PERMISSIONS.EXPORT_INVENTORY,
    PERMISSIONS.POST_STOCK_IN,
    PERMISSIONS.POST_STOCK_OUT,
    PERMISSIONS.ADJUST_STOCK,
    PERMISSIONS.PERFORM_COUNT,
    PERMISSIONS.APPROVE_COUNT,
    PERMISSIONS.TRANSFER_STOCK,
    PERMISSIONS.VIEW_REPORTS,
    PERMISSIONS.MANAGE_PRICING,
  ],
  "Warehouse User": [
    ...PORTAL_BASICS,
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.WORK_O2D_STAGE,
    PERMISSIONS.VIEW_INVENTORY,
    PERMISSIONS.VIEW_INVENTORY_DASHBOARD,
    PERMISSIONS.VIEW_INVENTORY_HEALTH,
    PERMISSIONS.VIEW_INVENTORY_IMPORT,
    PERMISSIONS.VIEW_STOCK_LEDGER,
    PERMISSIONS.EXPORT_INVENTORY,
    PERMISSIONS.POST_STOCK_IN,
    PERMISSIONS.PERFORM_COUNT,
    PERMISSIONS.TRANSFER_STOCK,
    ...WORK_QUEUE_DOER,
  ],
  Management: [
    ...PORTAL_BASICS,
    // Works the whole Work Queue. MIRRORS backend/config/permissions.js.
    PERMISSIONS.ADMINISTER_WORK_QUEUE,
    PERMISSIONS.VIEW_WORK_QUEUE_ACTIVITY,
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.VIEW_O2D_ANALYTICS,
    PERMISSIONS.HOLD_O2D,
    PERMISSIONS.OVERRIDE_O2D,
    PERMISSIONS.EXIT_O2D,
    PERMISSIONS.VIEW_INVENTORY,
    PERMISSIONS.VIEW_INVENTORY_DASHBOARD,
    PERMISSIONS.VIEW_INVENTORY_HEALTH,
    PERMISSIONS.VIEW_INVENTORY_IMPORT,
    PERMISSIONS.VIEW_STOCK_LEDGER,
    PERMISSIONS.EXPORT_INVENTORY,
    PERMISSIONS.APPROVE_ADJUSTMENT,
    PERMISSIONS.APPROVE_COUNT,
    PERMISSIONS.VIEW_REPORTS,
    ...WORK_QUEUE_DOER,
    PERMISSIONS.MANAGE_PRICING,
  ],
  /**
   * Import Team - maintains the catalogue and holds no ordering or booking
   * permission, which is what makes the sales and booking menus disappear.
   */
  "Import Team": [
    ...PORTAL_BASICS,
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.VIEW_INVENTORY,
    PERMISSIONS.VIEW_INVENTORY_DASHBOARD,
    PERMISSIONS.VIEW_INVENTORY_HEALTH,
    PERMISSIONS.VIEW_INVENTORY_IMPORT,
    PERMISSIONS.MANAGE_INVENTORY_MASTER,
    PERMISSIONS.EXPORT_INVENTORY,
    PERMISSIONS.VIEW_STOCK_LEDGER,
    PERMISSIONS.POST_STOCK_IN,
    PERMISSIONS.ASSIGN_INDENT_STOCK,
    PERMISSIONS.MANAGE_PRICING,
  ],
  Customer: [...PORTAL_BASICS, PERMISSIONS.CREATE_ORDER, PERMISSIONS.VIEW_ORDERS],
};

/** Roles that work the business's own stock rather than their own orders. */
export const INVENTORY_ROLES = ["Inventory Manager", "Warehouse User", "Management", "Import Team"];

/** The roles the code itself knows by name. Anything else is a custom role. */
export const SYSTEM_ROLE_NAMES = Object.keys(FALLBACK_ROLE_PERMISSIONS);

/** A role a Super Admin invented, which this bundle knows nothing about. */
export const isCustomRole = (user) =>
  Boolean(user?.role) && !SYSTEM_ROLE_NAMES.includes(user.role);

/**
 * The user's permissions.
 *
 * Prefers what the SERVER resolved. That is the only answer that accounts for
 * database roles, per-user grants and roles invented after this bundle was
 * built - and it is the same computation the API will run when the request
 * actually arrives, so the button and the endpoint agree by construction.
 */
export const permissionsFor = (user) => {
  if (Array.isArray(user?.permissions)) return user.permissions;
  return FALLBACK_ROLE_PERMISSIONS[user?.role] || [];
};

export const hasPermission = (user, permission) => {
  const perms = permissionsFor(user);
  return perms.includes("*") || perms.includes(permission);
};

/**
 * Matrix-shaped question: may this user take `action` on this sub-module?
 *
 * Answered from the `grants` the server sends alongside the permission list, so
 * a screen can ask about a cell without shipping its own copy of the module
 * registry. Returns false when grants have not arrived - the safe direction for
 * a check that decides whether to render a Delete button.
 */
export const canAction = (user, moduleKey, submoduleKey, action) => {
  if (hasPermission(user, "*")) return true;
  const grants = user?.grants;
  if (!Array.isArray(grants)) return false;
  return grants.some(
    (g) => g.module === moduleKey && g.submodule === submoduleKey && g.actions?.includes(action),
  );
};

/** Full access to the entire ERP. */
export const isSuperAdmin = (user) =>
  user?.role === "Super Admin" || user?.role === "Admin" || hasPermission(user, "*");

/**
 * Kept as the name 20-odd screens already import. 'Super Admin' is the same
 * authority under the name the client asked for, so it answers true here too -
 * otherwise every existing isAdmin() check would quietly exclude the very role
 * that is supposed to be able to do everything.
 */
export const isAdmin = (user) => user?.role === "Admin" || user?.role === "Super Admin";
export const isSales = (user) => user?.role === "Sales";
/** Anyone who works the sales desk - Sales, plus Super Admin via the wildcard. */
export const canUseSalesDesk = (user) => hasPermission(user, PERMISSIONS.VIEW_ALL_BOOKINGS);

/**
 * Whether Confirm Booking opens the "Are you sure?" review popup first.
 *
 * Sales only (2026-11-03) - the desk books on a customer's behalf, so it checks
 * every line before committing. A customer's Confirm Booking books straight
 * away. Asked of view_all_bookings, the sales-desk permission, so a custom role
 * granted the desk gets the popup too, and Super Admin through the wildcard.
 */
export const seesBookingReview = (user) => canUseSalesDesk(user);

/**
 * Whether this user works ORDERS at all - bookings, the selection list, bulk
 * upload, booking and indent history.
 *
 * True for customers (who order for themselves), for Sales and Super Admin (who
 * order on a customer's behalf), and false for every internal stock role, which
 * holds no ordering permission and never has.
 *
 * The sidebar has always used this idea to decide which menu items to build;
 * naming it means the ROUTES can use the same answer, so an ordering screen a
 * user cannot see is also an ordering screen they cannot reach by typing its
 * URL. That is the difference between hidden and blocked, and the requirement
 * asks for both.
 *
 * Not the enforcement point: every booking write path re-checks server-side.
 */
export const canUseOrdering = (user) =>
  hasPermission(user, PERMISSIONS.CREATE_ORDER)
  || hasPermission(user, PERMISSIONS.VIEW_ALL_BOOKINGS)
  || hasPermission(user, PERMISSIONS.VIEW_ORDERS);

/**
 * Where a role's portal starts.
 *
 * The main dashboard is a BOOKING dashboard - bookings in process, the
 * conversion funnel, demand against fulfilment, recent bookings. Import Team
 * holds no ordering permission, so those panels are hidden for them and what
 * remains is a single stock tile. Landing them there means every session opens
 * on an empty page and one more click.
 *
 * So their home is the INVENTORY dashboard, which is the screen their work
 * actually starts from. Stated once, as a path, because three places need the
 * same answer - the router, the sidebar's first menu item, and where a guard
 * sends someone it turns away - and three copies would drift.
 *
 * Deliberately keyed by ROLE rather than derived from permissions. "Which
 * screen should this person open on" is a judgement about their job, not a
 * consequence of what they may click; the other internal roles keep the main
 * dashboard because that is what they are used to, and moving them is a
 * decision for whoever owns those roles, not a side effect of this map.
 *
 * A CUSTOM role gets a computed home instead: the first destination its menu
 * offers. A role invented after this file was written cannot appear in a map
 * written before it existed, and landing such a user on a dashboard they hold
 * no permission for would bounce them straight back out.
 */
export const HOME_PATH_BY_ROLE = {
  "Import Team": "/inventory/dashboard",
};

export const homePathFor = (user) => {
  const mapped = HOME_PATH_BY_ROLE[user?.role];
  if (mapped) return mapped;

  // Built-in roles all start at the main dashboard, as they always have.
  if (!isCustomRole(user)) return "/";

  // A custom role starts wherever it can actually go.
  if (hasPermission(user, PERMISSIONS.VIEW_DASHBOARD)) return "/";
  const firstItem = user?.menu?.[0]?.items?.[0]?.path;
  return firstItem || "/settings";
};

/**
 * Whether THIS booking may be edited by THIS user right now.
 * Mirrors assertBookingEditable() on the server, with no options.
 *
 * This is the WIDE question — "may this person reopen the booking", the one
 * that governs rearranging the lines and correcting the submitted details.
 * Once the PO is raised only OVERRIDE_PO_LOCK clears it, which is the
 * separation of duties Sales is deliberately held to.
 *
 * For adding a product or moving a quantity, ask canAmendBookingItems() below:
 * that is a narrower authority and Sales holds it.
 */
export const canEditBooking = (user, booking) => {
  if (!booking) return false;
  if (booking.locked) return hasPermission(user, PERMISSIONS.OVERRIDE_PO_LOCK);
  return hasPermission(user, PERMISSIONS.EDIT_BOOKING_PRE_PO);
};

/**
 * Whether the ITEMS of this booking may be changed right now — a product
 * added, a quantity moved, a line removed.
 *
 * Mirrors assertBookingEditable(rows, user, { itemsOnly: true, checkStatus: true }).
 * Three conditions, and the screen is the authority for none of them:
 *
 *   1. ADMIN AND SALES ONLY. A customer cannot revise a booking once it is
 *      placed — they ask the desk, and the desk is emailed-of-record for the
 *      adjustment.
 *   2. AFTER THE PO, the narrow key. Sales holds AMEND_BOOKING_POST_PO, which
 *      reopens the items and nothing else; Admin holds OVERRIDE_PO_LOCK, which
 *      reopens everything.
 *   3. BEFORE THE WAREHOUSE DOOR. A delivered or cancelled booking is closed
 *      to everyone; a dispatched one is amendable, bounded server-side by the
 *      quantity that has shipped. `amendable` comes from the server with the
 *      booking (utils/bookingLock.js). A payload from before that field
 *      existed has it undefined, which reads as "no objection" and leaves such
 *      a client exactly as permissive as it was — the server still refuses.
 */
export const canAmendBookingItems = (user, booking) => {
  if (!booking) return false;
  if (booking.amendable === false) return false;
  if (booking.locked) {
    return hasPermission(user, PERMISSIONS.OVERRIDE_PO_LOCK)
      || hasPermission(user, PERMISSIONS.AMEND_BOOKING_POST_PO);
  }
  return hasPermission(user, PERMISSIONS.EDIT_BOOKING_PRE_PO);
};

/**
 * Who may amend the QUANTITIES on this booking right now.
 *
 * The same question as canAmendBookingItems, kept as its own name because the
 * screens that gate a quantity field read better asking it.
 */
export const canEditBookingQuantity = (user, booking) => canAmendBookingItems(user, booking);

/**
 * May a PO be raised against this booking?
 *
 * THREE CONDITIONS, and the third is new: the seven-day deadline. A booking
 * past it cannot take a PO whatever the permission says, because its reserved
 * units are forfeit — released already if the settlement job has run, and due
 * to be released if it has not. The server refuses either way
 * (sales.controller.js raisePo), so this does not enforce the rule; it stops
 * the desk being offered a button that can only fail.
 *
 * `booking.canRaisePo` is the server's own answer (booking.shape.js) and wins
 * where it is present. The `expiry` fallback beneath it covers a payload
 * cached from before this shipped, so an old response cannot re-enable the
 * button.
 */
export const canRaisePo = (user, booking) => {
  if (!booking || booking.locked) return false;
  if (!hasPermission(user, PERMISSIONS.RAISE_PO)) return false;
  if (booking.canRaisePo === false) return false;
  if (booking.expiry?.expired) return false;
  // A CANCELLED booking has nothing to raise a PO against either. The expiry
  // test above does not cover it: a booking cancelled yesterday is not expired,
  // so the action stayed on offer and could only ever be refused by the server.
  // 'Expired' is here as well because a STANDALONE booking reports its indent's
  // status and has no order rows at all.
  if (CLOSED_BOOKING_STATUSES.includes(booking.status)) return false;
  return true;
};

/** Why the Raise PO action is absent, for the sentence shown in its place. */
export const poBlockedReason = (booking) => {
  if (!booking) return null;
  if (booking.locked) return null;
  if (booking.expiry?.expired || booking.status === 'Expired') {
    return 'This booking has expired. The reserved stock has been released. '
      + 'Please create a new booking.';
  }
  if (booking.status === 'Cancelled') {
    return 'This booking was cancelled. Its stock has been released, so no PO '
      + 'can be raised against it. Please create a new booking.';
  }
  return null;
};

/**
 * Who may cancel a booking or an open indent.
 *
 * STAFF ONLY - Admin, and anyone holding manage_orders (Sales). Customers could
 * once cancel their own from Booking History and Indent History; that was
 * withdrawn (2026-10-27) and they now ask support. Mirrors `canActForOthers` in
 * cancelBooking and cancelReservation on the server, which refuse a customer
 * either way. A customer still removes lines from their own selection list -
 * that is not an indent, and is not gated by this.
 */
export const canCancelBookings = (user) =>
  isSuperAdmin(user) || hasPermission(user, PERMISSIONS.MANAGE_ORDERS);

/**
 * Who may see what we charge, and pick the rate a customer is quoted.
 *
 * Admin and Sales by baseline; anyone else only if a Super Admin ticks
 * Sales Desk > Customer Pricing in the permission matrix. The four tier prices
 * appear on exactly one screen (the PO dialog) and in exactly one response
 * (GET /sales/bookings/:id/pricing), and both are behind this.
 *
 * NOT the same question as "may this customer see their own price". That is
 * decided on the server, which strips the rate from anyone who is not the owner
 * of a booking whose PO has been raised - see utils/pricingVisibility.js.
 */
export const canViewPricing = (user) => hasPermission(user, PERMISSIONS.VIEW_PRICING);

/**
 * May change a SKU's tier prices (and so see a SKU's current ones in the editor).
 * Admin, Sales, Inventory Manager, Management and Import Team by default — never
 * Warehouse User. Other roles through the matrix's Customer Pricing → Edit.
 */
export const canManagePricing = (user) => hasPermission(user, PERMISSIONS.MANAGE_PRICING);

/**
 * Ask a matrix cell, falling back to its one permission key when the server
 * sent no grants (an older backend, or a login response without them). The
 * server derives every grant from the permission list, so for a one-key cell
 * the two answers agree.
 */
const cellOrKey = (user, moduleKey, submoduleKey, action, key) =>
  (Array.isArray(user?.grants)
    ? canAction(user, moduleKey, submoduleKey, action)
    : hasPermission(user, key));

/**
 * Whether to offer the IMS master screens: the inventory.master View cell.
 *
 * This used to be a ROLE question (Admin or one of INVENTORY_ROLES; the matrix
 * was asked only for custom roles), so the Admin's matrix was ignored for every
 * built-in role: Sales was offered the Inventory Dashboard by the server menu
 * and the route guard, then bounced by the page. It now follows the matrix for
 * everyone (audit F4). If a role must not see these screens, untick the cell
 * in its role row rather than encoding it here.
 */
export const canUseInventoryMaster = (user) =>
  cellOrKey(user, "inventory", "master", "view", PERMISSIONS.VIEW_INVENTORY);

/**
 * Whether the Inventory Master SCREEN opens at all. Wider than the rule above,
 * which still decides the other IMS screens.
 *
 * Sales was let in only through Manage Pricing (for the Update Stock pricing
 * tab). That key is newer than many stored Sales role records, and a stored
 * role is the whole answer (backend utils/roleResolver.js), so the page sent
 * Sales back to Home while the sidebar and the route guard both offered it.
 *
 * The screen now opens for anyone the route guard admits: View Inventory, or
 * the inventory.master view cell when the server sends grants. Customers hold
 * neither. The server already serves this list to View Inventory (no prices,
 * no costs), and every action on the page keeps its own permission check, so
 * a Sales user without more sees the list read-only.
 */
export const canOpenInventoryMaster = (user) =>
  canUseInventoryMaster(user) || canManagePricing(user);

/**
 * Whether to offer user management at all.
 *
 * Two permissions lead here: Admin manages every account, Sales manages
 * CUSTOMER accounts only. The screen is the same; what it shows and offers is
 * decided per account by canManageAccount() below.
 */
export const canOpenUserManagement = (user) =>
  hasPermission(user, PERMISSIONS.MANAGE_USERS)
  || hasPermission(user, PERMISSIONS.MANAGE_CUSTOMER_USERS);

/** Whether to offer the role and permission screens. */
export const canManageRoles = (user) => hasPermission(user, PERMISSIONS.MANAGE_ROLES);

/** Admin: every account, any role. */
export const canManageAllUsers = (user) => hasPermission(user, PERMISSIONS.MANAGE_USERS);

/**
 * Whether THIS actor may act on THIS account.
 *
 * Mirrors denyIfOutOfScope() in backend/modules/users/user.controller.js. The
 * server is the authority - it re-checks every read and write - and this exists
 * so a salesperson is not shown an Edit button that will 403.
 */
export const canManageAccount = (user, account, action = "edit") => {
  const isCustomerAccount = (account?.role || "Customer") === "Customer";
  // An older server sends no grants; keep the old rule rather than hide every button.
  if (!Array.isArray(user?.grants)) {
    // Delete (Suspend) is never the customer-desk key: customers.delete is
    // manage_users and users.delete is delete_users in the registry.
    if (action === "delete") {
      return isCustomerAccount
        ? canManageAllUsers(user)
        : hasPermission(user, PERMISSIONS.DELETE_USERS);
    }
    return canManageAllUsers(user) || isCustomerAccount;
  }
  // The same cell the server checks (user.controller.js denyIfOutOfScope):
  // customers.<action> for a Customer account, users.<action> for staff.
  return canAction(user, "administration", isCustomerAccount ? "customers" : "users", action);
};

/**
 * Roles this actor may assign when creating an account.
 *
 * The built-in list is the User schema enum. `extraRoles` carries the custom
 * roles the Super Admin has created since - passed in by the caller, which has
 * them from the roles API, rather than fetched here, so this stays a pure
 * function the way its 20-odd callers expect.
 */
/**
 * The roles this user may pick for an account.
 *
 * Mirrors the server's rule (backend utils/accessGuard.js): only an account
 * with full access assigns a full-access role. Anything else beyond what the
 * actor holds is refused by the server with the reason; the list does not try
 * to predict a custom role's contents.
 */
const FULL_ACCESS_ROLES = ["Super Admin", "Admin"];
const BUILT_IN_ROLES = [
  "Super Admin", "Admin", "Sales", "Inventory Manager", "Warehouse User", "Management",
  "Import Team", "HR", "Billing", "Accounts", "Billing Head", "Customer",
];

export const assignableRolesFor = (user, extraRoles = []) => {
  if (!canManageAllUsers(user)) return ["Customer"];
  const full = hasPermission(user, "*");
  return [
    ...BUILT_IN_ROLES,
    ...extraRoles.filter((r) => !BUILT_IN_ROLES.includes(r) && !SYSTEM_ROLE_NAMES.includes(r)),
  ].filter((r) => full || !FULL_ACCESS_ROLES.includes(r));
};

export const canEditPlanning = (user) =>
  hasPermission(user, PERMISSIONS.MANAGE_INVENTORY_MASTER);

/**
 * Who may add or change the SKU -> box number mapping. Admin only.
 *
 * Deliberately narrower than canEditPlanning: an Inventory Manager maintains
 * planning inputs but must not move a SKU's box, because the box number is
 * quoted on every PO and read off by the warehouse. Sales cannot reach the
 * inventory master at all and so never sees the field as editable.
 */
export const canEditBoxNo = (user) =>
  hasPermission(user, PERMISSIONS.MANAGE_BOX_NUMBER);

/**
 * Who sees the box number ON THE INVENTORY SCREENS - the master list, the
 * catalogue and their exports. Everyone who works the business's own stock:
 * Admin, Sales, and the inventory roles who pick and count against it.
 * Customers are excluded; it is an internal picking location.
 */
// The inventory.master View cell (was role names; audit F5). Every baseline role
// that holds view_inventory sees it, as before; customers hold no inventory cell.
export const canViewBoxNo = (user) => canUseInventoryMaster(user);

/**
 * Who sees the box number ON A BOOKING'S LINE ITEMS - the sales desk, the order
 * drawer, the SKU picker that feeds them. SALES AND ADMIN ONLY, which is
 * narrower than canViewBoxNo above.
 *
 * The two rules are separate on purpose. A line item belongs to a customer's
 * booking, and the order drawer that renders it is the customer's own order
 * history screen - so the audience there is not "internal staff" but
 * specifically the desk that acts on the booking. Widening this to match the
 * inventory rule would put a picking location in front of the customer who
 * placed the order.
 */
// The sales desk cell (sales.bookings.view = view_all_bookings), not role names.
export const canViewLineItemBoxNo = (user) => canUseSalesDesk(user);

export const canConfigureInventory = (user) =>
  hasPermission(user, PERMISSIONS.CONFIGURE_INVENTORY);

// Posting a hand adjustment is the same act as posting a counted variance -
// correcting recorded stock to reality - so it reuses that permission rather
// than introducing a second one that would inevitably drift out of step.
export const canAdjustStock = (user) =>
  hasPermission(user, PERMISSIONS.ADJUST_STOCK);

export default {
  PERMISSIONS,
  INVENTORY_ROLES,
  SYSTEM_ROLE_NAMES,
  isCustomRole,
  hasPermission,
  permissionsFor,
  canAction,
  isAdmin,
  isSuperAdmin,
  isSales,
  canUseSalesDesk,
  seesBookingReview,
  canUseOrdering,
  homePathFor,
  canEditBooking,
  canEditBookingQuantity,
  canRaisePo,
  canCancelBookings,
  canViewPricing,
  canUseInventoryMaster,
  canOpenInventoryMaster,
  canOpenUserManagement,
  canManageRoles,
  canManageAllUsers,
  canManageAccount,
  assignableRolesFor,
  canEditPlanning,
  canEditBoxNo,
  canViewBoxNo,
  canViewLineItemBoxNo,
  canConfigureInventory,
  canAdjustStock,
  canManagePricing,
};
