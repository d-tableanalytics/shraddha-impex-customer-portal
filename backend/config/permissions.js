/**
 * The permission vocabulary, and the BASELINE each built-in role starts from.
 *
 * WHY THIS MOVED OUT OF middlewares/rbac.js
 *
 * It did not change - every key and every role's list is carried over
 * verbatim, and rbac.js re-exports both, so the ~145 call sites and every
 * `import { PERMISSIONS } from '.../rbac.js'` keep working exactly as before.
 * It moved because the resolver now needs to read it and rbac.js needs to read
 * the resolver, and a leaf module both can import is how that stops being a
 * cycle.
 *
 * WHAT "BASELINE" MEANS, AND WHY IT IS A FLOOR RATHER THAN A DEFAULT
 *
 * Requirement 7 is that no existing access is lost. The safe way to honour that
 * is not to copy these lists into the database once and hope the copy was
 * faithful - it is to keep reading them at runtime, and treat the database as
 * something that can only ADD.
 *
 * So a user's effective permissions are:
 *
 *     baseline(user.role)  UNION  whatever their DB role grants
 *
 * A migration bug, a half-finished matrix, an admin who unticks a box they did
 * not understand - none of them can take away what the role could do the day
 * before this system shipped. The Super Admin composes access on top of a floor
 * they cannot fall through.
 *
 * The cost is honest and worth stating: a permission in the baseline cannot be
 * REVOKED through the matrix. That is the deal - it is what "preserve all
 * existing access" asks for. Revoking one means editing this file, which is a
 * code review, which is the right weight for taking away access that the
 * business has been relying on. Roles created AFTER this point carry no
 * baseline at all, so they are fully editable in both directions.
 */

export const PERMISSIONS = {
  CREATE_ORDER: 'create_order',
  MANAGE_ORDERS: 'manage_orders',             // admin booking lifecycle (status changes)
  MANAGE_INVENTORY: 'manage_inventory',       // legacy umbrella; superseded by the granular set below
  MANAGE_USERS: 'manage_users',                // every account, any role
  MANAGE_CUSTOMER_USERS: 'manage_customer_users', // CUSTOMER accounts only
  MANAGE_ROLES: 'manage_roles',

  /**
   * ── ADMINISTRATION, SPLIT PER ACTION ───────────────────────────────────
   *
   * `manage_users` and `manage_roles` used to back ALL FOUR actions on their
   * sub-modules - view, create, edit and delete were the same key. So the
   * matrix showed four checkboxes that could not disagree: granting View
   * compiled to `manage_users`, and `manage_users` is what the POST, PATCH and
   * PUT routes asked for. A read-only user administrator could create accounts,
   * which is the exact failure "View only means view only" describes.
   *
   * The two originals keep their meaning - ENTRY to the screen - and each
   * write gets a key of its own.
   *
   * Nobody loses anything on the day this ships: `manage_users` and
   * `manage_roles` are held only by Super Admin and Admin, both of which
   * resolve to the wildcard, and the wildcard satisfies every key ever written.
   * Any other role reaching these screens does so through the matrix, where the
   * new cells are ticked or not on purpose.
   *
   * DELETE_USERS is deliberately separate from EDIT_USERS rather than folded
   * into it. Removing an account is not a correction - it orphans every
   * document that points at it - and it is the one action here with no undo.
   */
  CREATE_USERS: 'create_users',
  EDIT_USERS: 'edit_users',
  DELETE_USERS: 'delete_users',
  CREATE_ROLES: 'create_roles',
  EDIT_ROLES: 'edit_roles',
  DELETE_ROLES: 'delete_roles',
  VIEW_REPORTS: 'view_reports',
  // Sales-desk capabilities
  VIEW_ALL_BOOKINGS: 'view_all_bookings',     // see other customers' bookings
  EDIT_BOOKING_PRE_PO: 'edit_booking_pre_po', // amend lines until the PO is raised
  RAISE_PO: 'raise_po',                       // generate the PO number (locks the booking)
  OVERRIDE_PO_LOCK: 'override_po_lock',       // edit a booking after the PO exists
  /**
   * Add a product to a booking, or change a line's quantity, AFTER the PO has
   * been raised. Held by Sales.
   *
   * A NARROWER KEY THAN OVERRIDE_PO_LOCK, ON PURPOSE.
   *
   * The separation of duties recorded below — Sales raises the PO and is then
   * locked out of the booking it committed — exists so that the paperwork
   * cannot be rewritten by the person who issued it. Handing Sales
   * OVERRIDE_PO_LOCK to let them add a line would dissolve that rule entirely:
   * the same key also reopens the PO number, the customer, the GST and the
   * shipping address on a committed booking, and lets the PO be raised a second
   * time over the top of the first.
   *
   * This key grants exactly one thing: the ITEMS of an already-committed
   * booking may be amended — a line added, a quantity moved up or down, a line
   * removed — with every change going through the same stock ledger,
   * transaction and audit path a pre-PO amendment already uses, and the
   * customer emailed about it. Everything else the lock protects stays shut.
   *
   * It is bounded by the order status as well as by the lock: a dispatched,
   * delivered or cancelled booking is closed to this key and to the wildcard
   * alike (see utils/bookingLock.js). Goods that have left the building are not
   * an amendment, they are a return.
   */
  AMEND_BOOKING_POST_PO: 'amend_booking_post_po',
  /**
   * See the four tier prices, and choose which one a customer is offered.
   *
   * Its own key rather than a corner of RAISE_PO, because "may raise the PO"
   * and "may see what we charge everyone else" are different questions and the
   * requirement asks for the second to be grantable on its own. A holder can
   * read Product.prices and set the price on a booking; nobody else can do
   * either, and the tier figures appear in no other response in the app.
   *
   * A customer never holds it and never needs it: the price they were given is
   * copied onto their own order rows, which they may already read.
   */
  VIEW_PRICING: 'view_pricing',
  /**
   * Change the price schedule itself - the four tier prices on Product.prices,
   * one SKU at a time from Inventory Master or in bulk through the SKU Pricing
   * import. Seeing a SKU's current prices comes with it: the editor shows them.
   *
   * Separate from VIEW_PRICING because quoting from the schedule and rewriting
   * it are different authorities. Held by Admin (wildcard), Sales, Inventory
   * Manager, Management and Import Team (decided 2026-10-21); NOT by Warehouse
   * User, which must not see pricing. Grantable to other roles through the
   * Customer Pricing row's Edit cell.
   */
  MANAGE_PRICING: 'manage_pricing',

  // ── Inventory Management System ─────────────────────────────────────────
  // The full set is declared here in one pass rather than being reopened for
  // each module, so the role matrix below is complete and reviewable now. Only
  // the four marked (M1) are enforced by any route today; the rest are carried
  // by the roles that will need them when their module ships.
  VIEW_INVENTORY: 'view_inventory',                     // (M1) list, detail, health, dashboard
  // One view key per routed Inventory screen, so ticking the Dashboard cell in
  // the matrix no longer opens the Master, Health and Import screens as well
  // (they all shared view_inventory, and compiling one cell lit up the others).
  VIEW_INVENTORY_DASHBOARD: 'view_inventory_dashboard',
  VIEW_INVENTORY_HEALTH: 'view_inventory_health',
  VIEW_INVENTORY_IMPORT: 'view_inventory_import',
  MANAGE_INVENTORY_MASTER: 'manage_inventory_master',   // (M1) edit planning parameters
  MANAGE_BOX_NUMBER: 'manage_box_number',               // (M1) add/change the SKU -> box number mapping
  CONFIGURE_INVENTORY: 'configure_inventory',           // (M1) thresholds, reason codes, locations
  EXPORT_INVENTORY: 'export_inventory',                 // (M1) export lists and reports
  VIEW_STOCK_LEDGER: 'view_stock_ledger',               // (M2) movement history
  POST_STOCK_IN: 'post_stock_in',                       // (M7) receipts and opening stock
  POST_STOCK_OUT: 'post_stock_out',                     // (M7) manual issues
  ADJUST_STOCK: 'adjust_stock',                         // (M7) create adjustments
  APPROVE_ADJUSTMENT: 'approve_adjustment',             // (M7) approve above threshold
  PERFORM_COUNT: 'perform_count',                       // (M7) enter counts
  APPROVE_COUNT: 'approve_count',                       // (M7) approve variances and post
  // Choose which customer indent gets arriving stock — run the FIFO auto-assign,
  // assign to a specific indent, or move an allocation to another indent.
  ASSIGN_INDENT_STOCK: 'assign_indent_stock',
  TRANSFER_STOCK: 'transfer_stock',                     // (M7) inter-location transfers
  /**
   * Draw, modify or cancel a partial picklist against a Tata customer's
   * booking: the full quantity is reserved at confirmation, and this is what
   * lets it be picked and dispatched in pieces instead of all at once — see
   * modules/sales/partialPicklist.service.js. Its own key rather than a reuse
   * of ASSIGN_INDENT_STOCK or MANAGE_ORDERS: it is neither "choose which
   * indent gets arriving stock" nor "move the booking's own stage", and a
   * Super Admin composing a role should be able to grant exactly this.
   */
  GENERATE_PARTIAL_PICKLIST: 'generate_partial_picklist',
  /**
   * (M1) Remove a SKU from the catalogue entirely.
   *
   * Its own permission, and Admin-only, for the same reason MANAGE_BOX_NUMBER
   * is: an Inventory Manager maintains what a SKU says, and deleting one is not
   * maintenance - it is the removal of a business key that orders, movements
   * and counts refer to by name. The service refuses outright to delete a SKU
   * anything has ever referenced, so this permission governs only the removal
   * of catalogue entries created in error.
   */
  DELETE_SKU: 'delete_sku',

  // ── Customer Portal ─────────────────────────────────────────────────────
  //
  // NEW KEYS, describing access that until now was simply not permissioned:
  // the dashboard, the catalogue, booking history, the profile screen and help
  // were shown to whoever the sidebar decided to show them to, with no key
  // behind the decision.
  //
  // That was fine while the only question was "customer or staff". It is not
  // fine once a Super Admin is expected to compose a role out of sub-modules:
  // a Customer Portal you cannot grant or withhold section by section is not a
  // module, it is a hardcoded menu.
  //
  // Each key is seeded below to exactly the roles that can reach that screen
  // today, so naming them changes nobody's access on the day they ship.
  VIEW_DASHBOARD: 'view_dashboard',       // the main (booking) dashboard
  VIEW_ORDERS: 'view_orders',             // booking + indent history, read
  VIEW_CATALOGUE: 'view_catalogue',       // the product catalogue at /inventory
  VIEW_PROFILE: 'view_profile',           // own profile and settings
  EDIT_PROFILE: 'edit_profile',           // change own profile and settings
  VIEW_HELP: 'view_help',                 // help and support

  // ── HRMS ────────────────────────────────────────────────────────────────
  //
  // HRMS enforces module x action x scope, not these flat strings, so these
  // keys authorise NOTHING inside HRMS by themselves. Each one is a way for the
  // Super Admin to say "this role holds that HRMS role", and
  // utils/hrmsAccessBridge.js is where the sentence is translated. The HRMS
  // guard, the scopes and the matrix in shared/permissions/ are untouched.
  //
  // WHY A TIER PER HRMS ROLE, RATHER THAN ONE `access_hrms` SWITCH
  //
  // HRMS already models eight roles whose grants were ported wholesale from the
  // reference and reviewed as a set - a payroll admin sees bank details, a
  // recruiter sees candidates, an auditor sees everything and writes nothing.
  // Re-deriving those distinctions as portal cells would be inventing a second,
  // worse copy of a matrix that already exists. So the portal grants ENTRY at
  // the granularity HRMS itself is built on, and HRMS keeps deciding what each
  // tier means.
  //
  // None of these may begin with `hrms_`: that prefix is what isHrmsRoleKey()
  // uses to recognise a role key inside User.roles[], and user.controller.js
  // refuses extra grants that compile to one.
  // ── O2D / FMS (Order to Dispatch) ───────────────────────────────────────
  //
  // CAPABILITIES, not stages. Which ROLE owns stage 7 is configuration — it
  // lives in `o2d_stage_master` and an administrator can change it without a
  // deploy (§37). Baking twelve `complete_stage_7`-shaped keys in here would
  // freeze that configuration into the permission vocabulary and defeat the
  // point of having a master at all.
  //
  // So the vocabulary answers a different question: what KIND of thing may this
  // person do? The engine then asks the master who owns the stage in front of
  // them. `WORK_O2D_STAGE` means "may complete stages I own"; it is not a
  // licence to complete anybody's.
  VIEW_O2D: 'view_o2d',                             // see orders, tracker, Order 360
  CREATE_O2D_ORDER: 'create_o2d_order',             // stage 1 — key a customer PO in
  WORK_O2D_STAGE: 'work_o2d_stage',                 // complete a stage this role owns
  HOLD_O2D: 'hold_o2d',                             // pause / resume an order
  OVERRIDE_O2D: 'override_o2d',                     // out-of-order completion, proceed-anyway,
                                                    // timestamp correction — §20, §28, §33
  EXIT_O2D: 'exit_o2d',                             // cancel / void, and revive
  VIEW_O2D_ANALYTICS: 'view_o2d_analytics',         // delay analytics, department KPIs
  MANAGE_O2D_MASTERS: 'manage_o2d_masters',         // SLA, calendar, escalation config

  /**
   * HAND AN FMS STAGE TO A NAMED EMPLOYEE — AND TAKE IT BACK.
   *
   * Its own key because the assign endpoints used to ride on WORK_O2D_STAGE,
   * which is the DOER's key: Billing, Accounts, Billing Head, Sales and the
   * Warehouse all hold it, so every one of them could re-point anybody's stage
   * — and with it the Checklist / Delegation task mirrored off that stage.
   * Deciding who does a piece of work is scheduling, not doing it, exactly as
   * `assign_work_queue_task` is separate from the Work Queue doer bundle.
   *
   * Granted to PC alone (the wildcard roles satisfy it like any other key, for
   * the break-glass reason written against PC below). There is deliberately NO
   * legacy admitter on its cell: admitting `work_o2d_stage` would preserve
   * precisely the access this key exists to withdraw.
   *
   * It does NOT widen what may be done to a stage. An assigner who cannot work
   * the stage still cannot complete it; see ACT_ON_BEHALF_O2D for that.
   */
  ASSIGN_O2D_STAGE: 'assign_o2d_stage',

  /**
   * WORK AN FMS STAGE THAT IS SOMEBODY ELSE'S.
   *
   * The FMS half of ACT_ON_BEHALF_WORK_QUEUE, and the same promise: it widens
   * WHOSE stage may be worked, never WHAT may be done to it. Every ordering
   * check, every required evidence field, every SLA consequence applies to the
   * PC exactly as it applies to the person the stage is assigned to, because
   * the PC goes through the same `completeStage` they do.
   *
   * A separate key from the Work Queue one because FMS is a separate module in
   * the matrix, and a business that wants a coordinator for checklists but not
   * for the twelve-stage workflow must be able to say so. `act_on_behalf_work_
   * queue` is a LEGACY ADMITTER on the cell (config/moduleRegistry.js), so the
   * PC role as it stands today gains FMS cover with no role migration.
   *
   * Holding it does NOT make the holder the stage's owner: `assignedTo` never
   * moves, the KPI stays with the assigned employee, and the audit log records
   * both names — see `stage.engine.js`.
   */
  ACT_ON_BEHALF_O2D: 'act_on_behalf_o2d',

  // ── Work Queue (Delegation / My Day / Checklist) ────────────────────────
  //
  // Until now the whole delegation router (My Day, Delegation, Checklist, the
  // Trash Bin) was gated on the single blanket key VIEW_O2D - view, create,
  // edit, complete and delete were all the same question. These six keys let
  // the Super Admin compose that access instead of granting it as one lump.
  VIEW_WORK_QUEUE: 'view_work_queue',               // task lists, My Day, drilldowns
  CREATE_WORK_QUEUE_TASK: 'create_work_queue_task', // delegate a new task
  ASSIGN_WORK_QUEUE_TASK: 'assign_work_queue_task', // set or change who a task is delegated to

  /**
   * ACT ON BEHALF OF THE PERSON A TASK IS ASSIGNED TO.
   *
   * The Process Coordinator's key. It answers "may I work somebody else's
   * task", which nothing could express before: the only predicate that widened
   * a task's audience was `administer_work_queue` (see `isManager` in the
   * Delegation and Checklist controllers), and that is the whole queue —
   * the trash bin's neighbours, the routine catalogue, the department
   * scoreboards. A PC needs none of that.
   *
   * It grants the DOER's powers on another person's row, and deliberately not
   * the ASSIGNER's: the PC may move the work along and finish it, and may not
   * rewrite the terms of it (title, due date, whether it needs verifying) or
   * sign off their own completion. Every mandatory field, evidence rule and
   * verification gate applies to them exactly as it applies to the doer.
   *
   * The row's `doerId` never moves — see `relationTo`. Who actually pressed
   * the button is recorded on the row and in the activity log.
   */
  ACT_ON_BEHALF_WORK_QUEUE: 'act_on_behalf_work_queue',
  EDIT_WORK_QUEUE_TASK: 'edit_work_queue_task',     // subtasks, remarks, due date, reminders, follow-ups
  COMPLETE_WORK_QUEUE_TASK: 'complete_work_queue_task', // verify & complete
  MANAGE_WORK_QUEUE: 'manage_work_queue',           // delete a task, and bulk status/delete
  /**
   * The Trash Bin: OTHER PEOPLE'S deleted tasks, and putting them back.
   *
   * Split from MANAGE_WORK_QUEUE because that key was answering two questions
   * at once. Deleting a task you own is ordinary work - the roles that run the
   * queue have always been able to do it, and it is recoverable. Reading the
   * bin is not: it is the one screen in the module that shows every deleted
   * task in the company regardless of who raised it, and restoring one undoes
   * somebody else's decision.
   *
   * With one key behind both, granting the Work Queue at all put a "Deleted
   * Tasks" entry in every task-doer's sidebar. Two keys let the delete stay
   * with the doer and the bin stay with an administrator.
   */
  MANAGE_WORK_QUEUE_TRASH: 'manage_work_queue_trash',

  /**
   * WORKS THE WHOLE QUEUE - sees everybody's tasks rather than their own,
   * reassigns them, verifies them, moves their dates, stops a routine.
   *
   * Its own key because the predicate behind it was a hardcoded list of four
   * ROLE NAMES - `['Super Admin', 'Admin', 'Management', 'HR']` - compiled into
   * checklist.controller.js and delegation.controller.js. Nothing a Super Admin
   * ticked could add a role to it or take one out, which is the defect: a
   * supervisory role granted Work Queue -> View opened the screen and saw only
   * the rows it happened to own, usually none.
   *
   * Deliberately NOT `manage_work_queue`, which is the obvious candidate and
   * the wrong one: that key is part of WORK_QUEUE_DOER, so Billing, Accounts
   * and Warehouse User all hold it, and using it here would hand every
   * task-doer the whole queue.
   */
  ADMINISTER_WORK_QUEUE: 'administer_work_queue',

  /**
   * ── WRITE ACTIONS THAT USED TO SHARE ONE KEY ────────────────────────────
   *
   * A cell's Create, Edit, Delete and Approve are meant to be independently
   * grantable. Several named the SAME key for two of them, and because `can()`
   * admits on ANY of a cell's keys, ticking either lit both: unticking Create
   * on Indent Stock Assignment left the Assign button working, because Edit
   * still carried `assign_indent_stock`.
   *
   * Each action has its own key here. The old key stays a `legacy<Action>`
   * admitter on every action it used to cover (config/moduleRegistry.js), so no
   * stored role loses anything and no route had to change: the three cells
   * below are guarded by their CELL, which resolves through the admitting list.
   */
  ASSIGN_INDENT_ALLOCATION: 'assign_indent_allocation',   // give arriving stock to an indent
  AMEND_INDENT_ALLOCATION: 'amend_indent_allocation',     // move or cancel one already given
  PURGE_WORK_QUEUE_TRASH: 'purge_work_queue_trash',       // empty the bin for good
  RESTORE_WORK_QUEUE_TRASH: 'restore_work_queue_trash',   // take a task back out of it
  BULK_DELETE_WORK_QUEUE: 'bulk_delete_work_queue',       // bulk-delete other people's tasks
  BULK_UPDATE_WORK_QUEUE: 'bulk_update_work_queue',       // bulk status change on them

  /**
   * The Activities log: who changed what, across the Work Queue.
   *
   * Split from VIEW_WORK_QUEUE for the same reason the Trash Bin was split from
   * MANAGE_WORK_QUEUE. The cell used to ride on `view_work_queue`, which every
   * task-doer holds - so a Billing or Warehouse account got an "Activities" link
   * in the rail, passed the route and the API, and was then turned away by the
   * page itself. An audit trail of everybody's changes is oversight, not a thing
   * a doer needs in order to do tasks.
   */
  VIEW_WORK_QUEUE_ACTIVITY: 'view_work_queue_activity',

  /**
   * ── READ-ONLY VIEW KEYS ─────────────────────────────────────────────────
   *
   * Eight screens used to spell their View cell with the key that also
   * authorises writing them, because they had no read key of their own:
   *
   *     Product Details      view = manage_inventory_master
   *     Brands               view = configure_inventory
   *     Indent Assignment    view = assign_indent_stock
   *     FMS Masters          view = manage_o2d_masters
   *     Deleted Tasks        view = manage_work_queue_trash
   *     Customer Management  view = manage_customer_users | manage_users
   *     Internal Users       view = manage_users
   *     Roles & Permissions  view = manage_roles
   *
   * So "View only" was not a thing those screens could be granted: ticking the
   * View box handed out the write key, and unticking Create or Edit revoked
   * nothing while View stayed ticked. Each now has a key that grants READING
   * AND NOTHING ELSE.
   *
   * NOBODY LOSES ACCESS ON THE DAY THIS SHIPS, and no role has to be re-seeded
   * first. The old key is listed as a `legacyView` admitter on its cell (see
   * config/moduleRegistry.js), so it still opens the screen it has always
   * opened - it simply can no longer be ACQUIRED by ticking a View box.
   *
   * VIEW_CREATE_BOOKING is the same idea on the booking form: its View cell was
   * `create_order`, so ticking "may look at the booking screen" granted "may
   * submit a booking".
   */
  VIEW_CREATE_BOOKING: 'view_create_booking',
  VIEW_PRODUCT_CONTENT: 'view_product_content',
  VIEW_BRANDS: 'view_brands',
  VIEW_INDENT_ASSIGNMENT: 'view_indent_assignment',
  VIEW_O2D_MASTERS: 'view_o2d_masters',
  VIEW_WORK_QUEUE_TRASH: 'view_work_queue_trash',
  VIEW_ADMIN_OVERVIEW: 'view_admin_overview',
  VIEW_CUSTOMER_USERS: 'view_customer_users',
  VIEW_USERS: 'view_users',
  VIEW_ROLES: 'view_roles',

  /**
   * Customer Management's writes, split per action the way Internal User
   * Management's already were. All three used to compile to
   * `manage_customer_users` OR `manage_users`, and because ticking a cell
   * grants ALL of its keys, ticking any of them on the customer desk handed out
   * `manage_users` - the unrestricted account-administration key, which widens
   * the INTERNAL user list. `manage_customer_users` remains a legacy admitter
   * on each write, so Sales keeps the screen it has always had.
   */
  CREATE_CUSTOMER_USERS: 'create_customer_users',
  EDIT_CUSTOMER_USERS: 'edit_customer_users',
  DELETE_CUSTOMER_USERS: 'delete_customer_users',

  /**
   * Admin → Email Settings (Customer Portal). View reads every email's switch,
   * template, recipients, report schedules and the change history; Manage
   * changes them, resets templates and sends test emails. No built-in role
   * holds either - Super Admin has them through the wildcard, everyone else
   * only when ticked in Roles & Permissions. SMTP credentials are never part
   * of this: they stay in .env.
   */
  VIEW_EMAIL_SETTINGS: 'view_email_settings',
  MANAGE_EMAIL_SETTINGS: 'manage_email_settings',

  /**
   * Choose which tier price a booking is quoted at.
   *
   * `PUT /sales/bookings/:id/pricing` was behind VIEW_PRICING, so the box that
   * is supposed to mean "may read what we charge" also authorised changing what
   * a customer is charged. Separated, with MANAGE_PRICING and RAISE_PO kept as
   * legacy admitters so every account that prices bookings today still does.
   */
  SET_BOOKING_PRICING: 'set_booking_pricing',

  ACCESS_HRMS: 'access_hrms',                       // employee self-service
  MANAGE_HRMS_TEAM: 'manage_hrms_team',             // reporting manager
  MANAGE_HRMS_PEOPLE: 'manage_hrms_people',         // HR admin
  MANAGE_HRMS_PAYROLL: 'manage_hrms_payroll',       // payroll admin
  MANAGE_HRMS_HIRING: 'manage_hrms_hiring',         // recruiter
  MANAGE_HRMS_ASSETS: 'manage_hrms_assets',         // IT / asset admin
  AUDIT_HRMS: 'audit_hrms',                         // auditor, read-only
  ADMINISTER_HRMS: 'administer_hrms',               // the whole of HRMS
};

/**
 * Every screen in the portal that has always been open to any signed-in
 * account. Named once so the seven baselines below cannot disagree about it.
 *
 * EDIT_PROFILE is in here because it is self-service: it changes the actor's
 * own display name, avatar and notification preferences and nothing else (see
 * updateMe in the auth controller, which refuses email, company, role and
 * category outright). Withholding it would be withholding a user's ability to
 * set their own avatar.
 */
const PORTAL_BASICS = [
  PERMISSIONS.VIEW_DASHBOARD,
  PERMISSIONS.VIEW_CATALOGUE,
  PERMISSIONS.VIEW_PROFILE,
  PERMISSIONS.EDIT_PROFILE,
  PERMISSIONS.VIEW_HELP,
];

/**
 * What a task-DOER holds: everything needed to run the queue day to day.
 *
 * Granted as a block to every role that reached the delegation router through
 * the old blanket VIEW_O2D gate, so splitting that gate into separate keys does
 * not, on its own, stop anybody doing their job. MANAGE_WORK_QUEUE is in here
 * for exactly that reason - these roles have always been able to delete a task
 * and bulk-update statuses, and that is recoverable work rather than
 * administration.
 *
 * MANAGE_WORK_QUEUE_TRASH IS DELIBERATELY NOT HERE. The Trash Bin shows every
 * deleted task in the company and puts them back; a task-doer needs neither in
 * order to do tasks, and including it is what put a "Deleted Tasks" entry in
 * every Billing, Accounts, Sales and Warehouse sidebar.
 *
 * Super Admin and Admin hold it through the wildcard. Any other role that needs
 * it gets it as a deliberate tick in the matrix, which is the difference
 * between granting it and defaulting to it.
 */
const WORK_QUEUE_DOER = [
  PERMISSIONS.VIEW_WORK_QUEUE,
  PERMISSIONS.CREATE_WORK_QUEUE_TASK,
  /**
   * ASSIGN_WORK_QUEUE_TASK IS DELIBERATELY NOT HERE ANY MORE.
   *
   * It was, and that is what let the Billing team hand work to other people:
   * every role that does tasks held the key that decides WHO does them. Naming
   * a doer is a scheduling decision, not part of doing your own work, so it
   * now belongs to the PC role alone (plus the wildcard — see the note on PC
   * in BASELINE_ROLE_PERMISSIONS below).
   *
   * Nothing a doer does day to day needs it. Completing, remarking, revising
   * subtasks, attaching evidence and submitting for verification all answer to
   * the keys that remain. The one thing it costs a non-PC role is creating a
   * delegated task for somebody else, which is the restriction.
   */
  PERMISSIONS.EDIT_WORK_QUEUE_TASK,
  PERMISSIONS.COMPLETE_WORK_QUEUE_TASK,
  PERMISSIONS.MANAGE_WORK_QUEUE,
];

/**
 * Role -> permission baseline.
 *
 * Two separation-of-duties rules are enforced structurally here, not by policy:
 *
 *  - Sales holds RAISE_PO but not OVERRIDE_PO_LOCK - raising the PO locks the
 *    booking against the very role that raised it. Only the wildcard clears it.
 *    Sales DOES hold AMEND_BOOKING_POST_PO, which reopens the booking's ITEMS
 *    and nothing else: the PO number, the customer and the submitted details
 *    stay frozen, and a second PO still cannot be raised over the first. The
 *    rule being protected is "the paperwork cannot be rewritten by whoever
 *    issued it", and adding a line the customer has asked for does not rewrite
 *    it - every change is stock-moved, audited and emailed to the customer.
 *  - Inventory Manager holds ADJUST_STOCK but NOT APPROVE_ADJUSTMENT, and
 *    Management holds the approval without the ability to create. Nobody can
 *    both make and approve their own stock correction.
 *
 * MANAGE_CUSTOMER_USERS is the third structural rule. Sales can create and
 * maintain CUSTOMER accounts and nothing else - not an Admin, not another
 * salesperson, not itself. Privilege escalation through user management is the
 * obvious attack on a role that can create logins, so the restriction is on the
 * TARGET's role and is checked in the controller for every read and write.
 *
 * CONFIGURE_INVENTORY is Admin-only: a threshold change silently reclassifies
 * thousands of SKUs, so it sits with the role that already owns global settings.
 *
 * MANAGE_BOX_NUMBER is Admin-only for the same reason, and is deliberately NOT
 * granted to Inventory Manager despite that role holding
 * MANAGE_INVENTORY_MASTER. The box number is the physical picking location for
 * a SKU: it is quoted on every PO and read off by the warehouse, so it must
 * stay stable and change only when the packing actually changes. Splitting it
 * out of the planning permission is what stops it drifting as an ordinary
 * master-data edit. Sales holds neither permission and so cannot reach it at
 * all.
 */
export const BASELINE_ROLE_PERMISSIONS = {
  /**
   * Super Admin - requirement 2. The wildcard, and the name the client asked
   * for. `Admin` below is the SAME authority under the name this system has
   * used since it was built; both are kept so that renaming nobody's account is
   * a prerequisite for shipping this.
   */
  'Super Admin': ['*'],
  Admin: ['*'],

  /**
   * HR - the whole of HRMS, and the ordinary portal screens.
   *
   * The one new role. It holds ADMINISTER_HRMS, which the bridge reads as
   * `hrms_super_admin`, so "full access to the HRMS module" is a single grant
   * rather than eight that have to be kept in step.
   *
   * It deliberately holds NO sales, inventory or user-administration
   * permission. HR is not a portal administrator: someone who needs both is
   * given both, which is what the matrix is for.
   *
   * Note what this means for Super Admin and Admin, and that it is a DELIBERATE
   * REVERSAL - of the stance in shared/permissions/matrix.js, which held that
   * the portal's `Admin: ['*']` wildcard must not reach HRMS because it would
   * silently hand every portal administrator payroll, PAN and bank-detail
   * access. The requirement now asks for exactly that: "HR, Admin, and Super
   * Admin should be able to access and use the complete HRMS functionality". So
   * the wildcard satisfies ADMINISTER_HRMS like any other key, and all three
   * roles come away with the same HRMS access.
   *
   * It is no longer SILENT, which was the actual objection: HRMS is a visible
   * block of cells in the permission matrix, and an admin who does not want a
   * role to have it can build a role without it.
   *
   * This is not a reversal of AD-3 itself. That decision record specifies
   * effective permissions as the "union of all entries in roles[] PLUS role" -
   * the implementation is what narrowed it to roles[] alone. The bridge
   * restores the union AD-3 described.
   */
  HR: [
    ...PORTAL_BASICS,
    PERMISSIONS.ADMINISTER_HRMS,
  ],

  /**
   * PC - the Process Coordinator.
   *
   * The only role that SCHEDULES work. It holds the doer bundle like everybody
   * else, plus the two keys nobody else has:
   *
   *   assign_work_queue_task     naming or changing a task's doer - creating a
   *                              delegated task for somebody else, editing a
   *                              buddy chain, reassigning a checklist
   *                              occurrence, pinning a buddy row
   *   act_on_behalf_work_queue   working and completing a task that is
   *                              assigned to somebody else, without becoming
   *                              its owner
   *
   * It is NOT an administrative role. It does not hold administer_work_queue,
   * so the routine catalogue, the department scoreboards, the trash bin and
   * the whole-company task list stay closed to it; and it does not hold a
   * single key outside the Work Queue and FMS. "PC may act for employees" is
   * two capabilities, not a promotion.
   *
   * The wildcard roles (Super Admin, Admin) also satisfy both keys. That is a
   * deliberate, confirmed exception: break-glass has to exist, or an absent PC
   * leaves nobody in the business able to re-point a task.
   */
  PC: [
    ...PORTAL_BASICS,
    ...WORK_QUEUE_DOER,
    PERMISSIONS.ASSIGN_WORK_QUEUE_TASK,
    PERMISSIONS.ACT_ON_BEHALF_WORK_QUEUE,
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.WORK_O2D_STAGE,
    // The same two capabilities again, on the FMS side of the house. See the
    // notes on the keys themselves: assignment is the PC's alone, and acting
    // on behalf is the doer's powers on somebody else's row.
    PERMISSIONS.ASSIGN_O2D_STAGE,
    PERMISSIONS.ACT_ON_BEHALF_O2D,
  ],

  /**
   * ── THREE ROLES ADDED FOR O2D ───────────────────────────────────────────
   *
   * The portal had no Billing, Accounts or Billing Head. Those three own eight
   * of O2D's twelve stages between them, so the workflow could not express its
   * own ownership without them — and "who owns this delay?" is the question the
   * whole module exists to answer.
   *
   * They carry PORTAL_BASICS for the same reason HR does: an internal member of
   * staff who lands in the customer portal should see their own profile rather
   * than an empty shell. The domain fence in `utils/roleResolver.js` removes the
   * O2D keys there and the portal keys in the employee domain, so neither set
   * leaks into the wrong navigation.
   */

  /** Raises the PI, the order list, the invoice and the closing paperwork. */
  Billing: [
    ...PORTAL_BASICS,
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.WORK_O2D_STAGE,
    ...WORK_QUEUE_DOER,
  ],

  /**
   * Records advance payments — stage 5 and nothing else.
   *
   * Deliberately NOT given OVERRIDE_O2D. "Proceed anyway" on a partial payment
   * is the decision §8 reserves for Billing Head or MD, and the role that
   * records the shortfall must not also be the role that waives it.
   */
  Accounts: [
    ...PORTAL_BASICS,
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.WORK_O2D_STAGE,
    ...WORK_QUEUE_DOER,
  ],

  /**
   * Billing's supervisor: everything Billing can do, plus the authority §8, §19,
   * §28 and §29 reserve for an approver — proceed-anyway on a short payment,
   * hold and resume, out-of-order completion, cancellation.
   *
   * Holding OVERRIDE_O2D without CREATE_O2D_ORDER is deliberate. Approving an
   * exception is a different job from raising the order the exception applies
   * to, and a single person able to do both can approve their own.
   */
  'Billing Head': [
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
    // Sales onboards its own customers. Deliberately NOT MANAGE_USERS: that
    // would also let a salesperson create an Admin or promote themselves.
    // The narrower permission is enforced on the target account's role in
    // user.controller.js - a permission alone cannot express "only Customers".
    PERMISSIONS.MANAGE_CUSTOMER_USERS,
    PERMISSIONS.EDIT_BOOKING_PRE_PO,
    PERMISSIONS.RAISE_PO,
    // Amend the ITEMS of a booking whose PO is already out — add a product,
    // move a quantity — which the desk needs when a customer revises an order
    // after committing it. Deliberately NOT OVERRIDE_PO_LOCK: the PO number,
    // the customer and the booking's details stay frozen against the role that
    // raised them. A DELIVERED or cancelled booking is closed to this too; a
    // dispatched one is amendable (product decision 2026-12-11) but cannot be
    // reduced below what has shipped. See utils/shippedQuantity.js.
    PERMISSIONS.AMEND_BOOKING_POST_PO,
    // Booking status is moved on the Sales Desk (decided 2026-10-19), and with
    // it the delivery schedule and cancelling on a customer's behalf.
    PERMISSIONS.MANAGE_ORDERS,
    // Sales quotes the customer, so Sales sees the price schedule. Admin holds
    // it through the wildcard. No other built-in role does — a warehouse or
    // import user has no reason to know what anyone is charged — and a Super
    // Admin can grant it to a role they invent through the matrix, which is
    // what "other specifically authorized users" means here.
    PERMISSIONS.VIEW_PRICING,
    PERMISSIONS.VIEW_REPORTS,
    // Sales needs to know what can be sold - availability only, never the
    // ledger, costs or adjustments.
    PERMISSIONS.VIEW_INVENTORY,
    PERMISSIONS.VIEW_INVENTORY_DASHBOARD,
    PERMISSIONS.VIEW_INVENTORY_HEALTH,
    PERMISSIONS.VIEW_INVENTORY_IMPORT,
    // Sales decides which customer's indent arriving stock goes to.
    PERMISSIONS.ASSIGN_INDENT_STOCK,
    // Sales draws and manages Tata customers' partial picklists.
    PERMISSIONS.GENERATE_PARTIAL_PICKLIST,
    // O2D stages 1 and 2: Sales receives the customer PO and hands it to
    // Billing. No override — amending a booking is not approving an exception.
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.CREATE_O2D_ORDER,
    PERMISSIONS.WORK_O2D_STAGE,
    ...WORK_QUEUE_DOER,
    // Updates the SKU price schedule (decided 2026-10-21).
    PERMISSIONS.MANAGE_PRICING,
  ],

  'Inventory Manager': [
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
    // Updates the SKU price schedule (decided 2026-10-21).
    PERMISSIONS.MANAGE_PRICING,
  ],

  'Warehouse User': [
    ...PORTAL_BASICS,
    // O2D stage 7 (the picking acknowledgement, which is stage 7's ACTUAL
    // timestamp) and stage 9, the dispatch itself. §20 is explicit that the
    // warehouse must not see pricing or invoice values; no key here grants it.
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

  // Oversight: read everything, approve, create nothing.
  Management: [
    ...PORTAL_BASICS,
    // Works the whole Work Queue: everybody's tasks, not just its own. This
    // was a compiled-in role name until the authority got a key - see
    // ADMINISTER_WORK_QUEUE above.
    PERMISSIONS.ADMINISTER_WORK_QUEUE,
    // Oversight over O2D: sees everything, approves exceptions, owns no stage.
    // Consistent with the role's existing shape — it approves adjustments and
    // counts without being able to create them.
    // Oversight reads the audit trail of who changed what; task-doers do not.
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
    // Updates the SKU price schedule (decided 2026-10-21).
    PERMISSIONS.MANAGE_PRICING,
  ],

  /**
   * Import Team - maintains the catalogue, and touches nothing else.
   *
   * The narrowest of the internal roles by design. It exists for the people who
   * load and correct product data in bulk: the inventory master, the product
   * content, the import wizard behind both, and the reads that make them
   * usable. It holds NO ordering or booking permission at all, which is what
   * makes "hide sales and booking from this user" a fact about the role rather
   * than a decision the UI has to remember to take.
   *
   * What it deliberately does NOT have:
   *
   *  - CREATE_ORDER / VIEW_ORDERS / VIEW_ALL_BOOKINGS / EDIT_BOOKING_PRE_PO /
   *    RAISE_PO / AMEND_BOOKING_POST_PO - every booking write path is refused,
   *    and the sales desk is invisible.
   *  - MANAGE_BOX_NUMBER - Admin-only for everyone (see the note above); a box
   *    number is a physical picking location quoted on every PO, and the import
   *    is not the way around that. An import that CREATES a SKU may still set
   *    its first box, which is a rule about new SKUs, not about this role.
   *  - ADJUST_STOCK / PERFORM_COUNT / APPROVE_* - correcting a counted balance
   *    is warehouse and management work. This role loads data; it does not
   *    decide that the shelf disagrees with the system.
   *  - CONFIGURE_INVENTORY - thresholds and reason codes reclassify the whole
   *    catalogue, and stay with the role that owns global settings.
   *
   * POST_STOCK_IN is included because the Inventory Master sheet carries a
   * Quantity column: importing one posts a receipt through the ledger, and a
   * role that may run that import must hold the permission the movement needs.
   */
  'Import Team': [
    ...PORTAL_BASICS,
    // §20: "Imports — View orders from Stage 06". Read-only, and no stage of
    // their own: they are notified when the order list is created so they can
    // plan procurement, not so they can move the order along.
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.VIEW_INVENTORY,
    PERMISSIONS.VIEW_INVENTORY_DASHBOARD,
    PERMISSIONS.VIEW_INVENTORY_HEALTH,
    PERMISSIONS.VIEW_INVENTORY_IMPORT,
    PERMISSIONS.MANAGE_INVENTORY_MASTER,
    PERMISSIONS.EXPORT_INVENTORY,
    PERMISSIONS.VIEW_STOCK_LEDGER,
    PERMISSIONS.POST_STOCK_IN,
    // They receive the stock, so they may say which indent it goes to.
    PERMISSIONS.ASSIGN_INDENT_STOCK,
    // Updates the SKU price schedule (decided 2026-10-21).
    PERMISSIONS.MANAGE_PRICING,
  ],

  /**
   * Customer - requirement 1. The Customer Portal, and nothing else.
   *
   * Every key here belongs to the customer_portal module, and the Customer role
   * carries portalOnly, so the resolver refuses to hand it anything outside
   * that module no matter what the matrix says.
   */
  Customer: [
    ...PORTAL_BASICS,
    PERMISSIONS.CREATE_ORDER,
    PERMISSIONS.VIEW_ORDERS,
  ],
};

/**
 * Internal staff roles. They act on the business's own inventory rather than
 * their own orders, so they see every brand - the per-user brandAccess flags
 * exist to scope CUSTOMERS. Sales is deliberately excluded: its brand
 * visibility is already decided separately by the sales-desk rules.
 */
export const INVENTORY_ROLES = ['Inventory Manager', 'Warehouse User', 'Management', 'Import Team'];

/** Roles the code itself references by name, and which therefore cannot be deleted. */
export const SYSTEM_ROLE_NAMES = Object.keys(BASELINE_ROLE_PERMISSIONS);

/** The two names that mean unrestricted access. */
export const SUPER_ADMIN_ROLES = ['Super Admin', 'Admin'];

/**
 * Roles confined to the Customer Portal - requirement 1, as a compiled-in fact.
 *
 * The Role document carries a `portalOnly` flag too, and it is the flag the
 * Super Admin can set on a role they invent. This list is the part that does
 * not depend on the database being readable.
 *
 * That distinction is the whole reason it exists. The fence is a CEILING on
 * what a role can come away holding, and a ceiling that disappears when a
 * query fails is not a ceiling. With this list compiled in, a customer account
 * stays inside the portal on a cold process, an empty roles collection, or a
 * Mongo outage - the same conditions the baseline is designed to survive.
 */
export const PORTAL_ONLY_ROLES = ['Customer'];

export const isPortalOnlyRoleName = (name) => PORTAL_ONLY_ROLES.includes(name);

export const isSuperAdminRoleName = (name) => SUPER_ADMIN_ROLES.includes(name);

export const baselineFor = (roleName) => BASELINE_ROLE_PERMISSIONS[roleName] || [];

export default {
  PERMISSIONS,
  BASELINE_ROLE_PERMISSIONS,
  INVENTORY_ROLES,
  SYSTEM_ROLE_NAMES,
  SUPER_ADMIN_ROLES,
  PORTAL_ONLY_ROLES,
  isSuperAdminRoleName,
  isPortalOnlyRoleName,
  baselineFor,
};
