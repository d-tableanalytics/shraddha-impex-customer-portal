/**
 * Proves the new role model did not take anything away.
 *
 *   node scripts/verify-rbac.js
 *
 * Runs with NO database. That is the point: the compiled-in baseline is what
 * guarantees requirement 7, so it has to hold before Mongo is even reachable.
 * Everything checked here is true of a cold process with an empty roles
 * collection.
 *
 * The snapshot below is the role map exactly as it stood in
 * backend/middlewares/rbac.js at commit 318a9d2, immediately before the RBAC
 * work began. It is duplicated here on purpose rather than imported: importing
 * the current map would make this test assert that the code equals itself.
 * A frozen copy is the only thing that can catch a permission going missing.
 */

import assert from 'node:assert';
import {
  PERMISSIONS,
  BASELINE_ROLE_PERMISSIONS,
  baselineFor,
} from '../config/permissions.js';
import {
  MODULES,
  compileGrants,
  grantsFromPermissions,
  availableActions,
  keysAdmittingOn,
  allRegistryKeys,
  allAdmittingKeys,
  portalsOf,
  PORTALS,
  PORTAL_LIST,
} from '../config/moduleRegistry.js';
import { resolveRolePermissions, resolveUserPermissions, can, menuFor } from '../utils/roleResolver.js';

/**
 * The read-only keys the View split introduced (see `legacyView` in
 * config/moduleRegistry.js). Migrating a role that already reaches one of those
 * screens ticks its View cell, which compiles to the NEW key - so these turn up
 * in a round trip without widening anything, because each admits to exactly the
 * cell its legacy counterpart already admitted to.
 */
const SPLIT_VIEW_KEYS = new Set([
  PERMISSIONS.VIEW_CREATE_BOOKING,
  PERMISSIONS.VIEW_PRODUCT_CONTENT,
  PERMISSIONS.VIEW_BRANDS,
  PERMISSIONS.VIEW_INDENT_ASSIGNMENT,
  PERMISSIONS.VIEW_O2D_MASTERS,
  PERMISSIONS.VIEW_WORK_QUEUE_TRASH,
  PERMISSIONS.VIEW_ADMIN_OVERVIEW,
  PERMISSIONS.VIEW_CUSTOMER_USERS,
  PERMISSIONS.VIEW_USERS,
  PERMISSIONS.VIEW_ROLES,
  PERMISSIONS.CREATE_CUSTOMER_USERS,
  PERMISSIONS.EDIT_CUSTOMER_USERS,
  PERMISSIONS.DELETE_CUSTOMER_USERS,
  PERMISSIONS.SET_BOOKING_PRICING,
  // The second round: write actions that used to share one key within a cell.
  PERMISSIONS.ASSIGN_INDENT_ALLOCATION,
  PERMISSIONS.AMEND_INDENT_ALLOCATION,
  PERMISSIONS.PURGE_WORK_QUEUE_TRASH,
  PERMISSIONS.RESTORE_WORK_QUEUE_TRASH,
  PERMISSIONS.BULK_DELETE_WORK_QUEUE,
  PERMISSIONS.BULK_UPDATE_WORK_QUEUE,
]);

/**
 * ── DOMAIN-AWARE CAPABILITY CHECKS ────────────────────────────────────────
 *
 * `can()` and `menuFor()` resolve through `resolveUserPermissions`, which fences
 * a user to the modules THIS DEPLOYMENT'S portal serves. That is correct at
 * runtime and wrong here: this script verifies the compiled-in ROLE MODEL, which
 * is a fact about a role rather than about a deployment. Run unchanged in the
 * Employee Portal it reported that Sales could not raise a PO — true of the
 * employee domain, and nothing to do with the role contract it is asserting.
 *
 * So each question is asked in the domain that actually serves the module it is
 * about, taken from the registry rather than hardcoded. The script then gives
 * the same answers in both repositories, which is the point of a shared contract
 * check.
 */
const domainOf = (moduleKey) => {
  const mod = MODULES.find((m) => m.key === moduleKey);
  return portalsOf(mod)[0];
};

const inDomain = (portal, fn) => {
  const previous = process.env.PORTAL;
  process.env.PORTAL = portal;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.PORTAL;
    else process.env.PORTAL = previous;
  }
};

/** `can()`, asked in the domain that serves `moduleKey`. */
const canIn = (user, moduleKey, submoduleKey, action) =>
  inDomain(domainOf(moduleKey), () => can(user, moduleKey, submoduleKey, action));

/** `menuFor()`, in a named domain. */
const menuIn = (portal, user) => inDomain(portal, () => menuFor(user));

// ── The frozen "before" picture ────────────────────────────────────────────
const BEFORE = {
  Admin: ['*'],
  Sales: [
    'view_all_bookings', 'manage_customer_users', 'edit_booking_pre_po',
    'raise_po', 'view_reports', 'view_inventory',
  ],
  'Inventory Manager': [
    'view_inventory', 'view_stock_ledger', 'manage_inventory_master',
    'export_inventory', 'post_stock_in', 'post_stock_out', 'adjust_stock',
    'perform_count', 'approve_count', 'transfer_stock', 'view_reports',
  ],
  'Warehouse User': [
    'view_inventory', 'view_stock_ledger', 'export_inventory',
    'post_stock_in', 'perform_count', 'transfer_stock',
  ],
  Management: [
    'view_inventory', 'view_stock_ledger', 'export_inventory',
    'approve_adjustment', 'approve_count', 'view_reports',
  ],
  'Import Team': [
    'view_inventory', 'manage_inventory_master', 'export_inventory',
    'view_stock_ledger', 'post_stock_in',
  ],
  Customer: ['create_order'],
};

let passed = 0;
let failed = 0;

const check = (label, condition, detail = '') => {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label}${detail ? `\n        ${detail}` : ''}`);
  }
};

const section = (title) => console.log(`\n${title}\n${'-'.repeat(title.length)}`);

// ───────────────────────────────────────────────────────────────────────────
section('1. Every permission each role held before, it still holds');

for (const [role, before] of Object.entries(BEFORE)) {
  const now = resolveRolePermissions(role);
  const lost = before.filter((p) => !(now.includes('*') || now.includes(p)));
  check(
    `${role} kept all ${before.length} of its permissions`,
    lost.length === 0,
    lost.length ? `lost: ${lost.join(', ')}` : '',
  );
}

// ───────────────────────────────────────────────────────────────────────────
section('2. Nothing gained a permission it did not have (beyond the named portal keys)');

// The only additions are the Customer Portal keys, which name access these
// roles already had through an unpermissioned sidebar. Any OTHER new key on a
// role would be a privilege escalation introduced by this change.
const PORTAL_ADDITIONS = new Set([
  PERMISSIONS.VIEW_DASHBOARD, PERMISSIONS.VIEW_CATALOGUE, PERMISSIONS.VIEW_PROFILE,
  PERMISSIONS.EDIT_PROFILE, PERMISSIONS.VIEW_HELP, PERMISSIONS.VIEW_ORDERS,
]);

/**
 * Capabilities a role was DELIBERATELY given after this snapshot was taken.
 *
 * Kept apart from PORTAL_ADDITIONS, which name access that already existed
 * without a key behind it. These are genuinely new powers, listed one by one
 * with the role that has them, so the check above keeps its teeth: anything a
 * role picks up that is not on either list still fails, which is the escalation
 * this section exists to catch.
 *
 *   view_pricing (Sales) — the customer pricing feature. Sales quotes the
 *   customer, so Sales sees the price schedule; no other non-wildcard role
 *   holds it, which the pricing suite asserts directly.
 */
// What a task-doer holds — see WORK_QUEUE_DOER in config/permissions.js.
// MANAGE_WORK_QUEUE_TRASH is not in it: the Trash Bin shows every deleted task
// in the company, so a role gains it by a tick in the matrix rather than by
// holding the Work Queue at all. Kept in step with the Employee Portal's copy
// of this script.
const WORK_QUEUE_DOER = [
  PERMISSIONS.VIEW_WORK_QUEUE,
  PERMISSIONS.CREATE_WORK_QUEUE_TASK,
  PERMISSIONS.ASSIGN_WORK_QUEUE_TASK,
  PERMISSIONS.EDIT_WORK_QUEUE_TASK,
  PERMISSIONS.COMPLETE_WORK_QUEUE_TASK,
  PERMISSIONS.MANAGE_WORK_QUEUE,
];

// Changing the price schedule (Update Stock -> Pricing, SKU Pricing import).
// Decided 2026-10-21 for Sales, Inventory Manager, Management and Import Team;
// never Warehouse User. See MANAGE_PRICING in config/permissions.js.
const PRICING_EDITORS = [PERMISSIONS.MANAGE_PRICING];

const DELIBERATE_ADDITIONS = {
  'Inventory Manager': new Set([...PRICING_EDITORS]),
  Sales: new Set([
    ...PRICING_EDITORS,
    PERMISSIONS.VIEW_PRICING,
    // O2D stages 1 and 2 — Sales receives the customer PO and hands it over.
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.CREATE_O2D_ORDER,
    PERMISSIONS.WORK_O2D_STAGE,
    // Indent Stock Assignment: which customer's indent arriving stock goes to.
    PERMISSIONS.ASSIGN_INDENT_STOCK,
    // Booking status on the Sales Desk (Customer Portal).
    PERMISSIONS.MANAGE_ORDERS,
    /**
     * Add a product or move a quantity on a booking whose PO is already out.
     *
     * DELIBERATE, AND DELIBERATELY NARROW. Sales still does NOT hold
     * OVERRIDE_PO_LOCK — the check below this one asserts that — so raising a
     * second PO, rewriting the submitted details and rearranging the lines
     * remain shut to the role that raised the PO. What this opens is the
     * booking's items, through the same stock ledger, transaction and audit
     * path a pre-PO amendment already uses, and the customer is emailed every
     * change. A delivered or cancelled booking is closed to it and
     * to the wildcard alike (utils/bookingLock.js).
     */
    PERMISSIONS.AMEND_BOOKING_POST_PO,
    // Tata bookings: draw, modify or cancel a partial picklist against the
    // customer's own already-reserved quantity.
    PERMISSIONS.GENERATE_PARTIAL_PICKLIST,
    ...WORK_QUEUE_DOER,
  ]),
  // O2D stage 7's acknowledgement and stage 9's dispatch.
  'Warehouse User': new Set([PERMISSIONS.VIEW_O2D, PERMISSIONS.WORK_O2D_STAGE, ...WORK_QUEUE_DOER]),
  // Oversight and approval; owns no stage.
  Management: new Set([
    PERMISSIONS.VIEW_WORK_QUEUE_ACTIVITY,
    PERMISSIONS.VIEW_O2D,
    PERMISSIONS.VIEW_O2D_ANALYTICS,
    PERMISSIONS.HOLD_O2D,
    PERMISSIONS.OVERRIDE_O2D,
    ...WORK_QUEUE_DOER,
    PERMISSIONS.EXIT_O2D,
    ...PRICING_EDITORS,
    /*
     * Works the WHOLE Work Queue. Not new access: Management was one of four
     * role NAMES hardcoded into the Work Queue controllers as "manager". The
     * authority has a key now, so the matrix can grant it and take it away;
     * giving Management the key is what keeps its behaviour identical. See
     * ADMINISTER_WORK_QUEUE in config/permissions.js.
     */
    PERMISSIONS.ADMINISTER_WORK_QUEUE,
  ]),
  // §20: read-only visibility from stage 6.
  // ...and Indent Stock Assignment: they receive the stock.
  'Import Team': new Set([PERMISSIONS.VIEW_O2D, PERMISSIONS.ASSIGN_INDENT_STOCK, ...PRICING_EDITORS]),
};

for (const [role, before] of Object.entries(BEFORE)) {
  if (before.includes('*')) continue;
  const now = resolveRolePermissions(role);
  const allowed = DELIBERATE_ADDITIONS[role] || new Set();
  // The per-screen Inventory view keys split view_inventory; a role that held
  // view_inventory holding them too is the same access, not a gain.
  const splitFromViewInventory = (p) => before.includes(PERMISSIONS.VIEW_INVENTORY)
    && [PERMISSIONS.VIEW_INVENTORY_DASHBOARD, PERMISSIONS.VIEW_INVENTORY_HEALTH, PERMISSIONS.VIEW_INVENTORY_IMPORT].includes(p);
  const gained = now.filter((p) =>
    !before.includes(p) && !PORTAL_ADDITIONS.has(p) && !allowed.has(p) && !splitFromViewInventory(p));
  check(
    `${role} gained nothing unexpected`,
    gained.length === 0,
    gained.length ? `unexpectedly gained: ${gained.join(', ')}` : '',
  );
}

// VIEW_ORDERS is booking history. It must NOT reach the internal stock roles,
// which have never been able to see bookings.
for (const role of ['Inventory Manager', 'Warehouse User', 'Management', 'Import Team']) {
  const now = resolveRolePermissions(role);
  check(
    `${role} still cannot see bookings`,
    !now.includes(PERMISSIONS.VIEW_ORDERS) && !now.includes(PERMISSIONS.VIEW_ALL_BOOKINGS),
  );
}

// ───────────────────────────────────────────────────────────────────────────
section('3. Migrating a role through the matrix never over-grants');

/**
 * grantsFromPermissions() writes the seeded matrix; compileGrants() reads it
 * back. The round trip must not WIDEN what the role may do - a matrix that
 * resolves to more than the role started with would hand somebody access
 * during a migration.
 *
 * "More keys" and "more access" stopped being the same thing when the View
 * cells were split (see `legacyView` in config/moduleRegistry.js). A role
 * holding `manage_customer_users` reaches `administration.customers` view,
 * create and edit; migrating it ticks those three cells, and compiling them
 * back yields `view_customer_users`, `create_customer_users` and
 * `edit_customer_users` - three keys the role did not literally hold, each of
 * which admits to exactly the cell the old key already admitted to. Nothing was
 * widened; the same doors are open.
 *
 * So the question asked is the one that matters: after the round trip, is there
 * any CELL the role can satisfy that it could not satisfy before? That is
 * answerable without knowing which key is new, and it catches the real failure
 * the subset rule was written for - the booking screens used to list
 * `view_all_bookings` as a grantable View key, so migrating a Customer (who
 * reaches those screens through `create_order`) would have handed them the
 * sales desk.
 */
const cellsSatisfiedBy = (permissions) => {
  const held = new Set(permissions);
  const out = new Set();
  if (held.has('*')) return out; // unrestricted: not a meaningful comparison
  for (const mod of MODULES) {
    for (const sub of mod.submodules) {
      for (const action of availableActions(sub)) {
        const keys = keysAdmittingOn(sub, action);
        if (keys.length && keys.some((k) => held.has(k))) {
          out.add(`${mod.key}.${sub.key}:${action}`);
        }
      }
    }
  }
  return out;
};

for (const [role, before] of Object.entries(BEFORE)) {
  if (before.includes('*')) continue;
  const baseline = baselineFor(role);
  const roundTripped = [...compileGrants(grantsFromPermissions(baseline))];

  // 1. No cell becomes reachable that was not reachable before.
  const was = cellsSatisfiedBy(baseline);
  const now = cellsSatisfiedBy(roundTripped);
  const widened = [...now].filter((c) => !was.has(c));
  check(
    `${role}: matrix round-trip opens no new cell`,
    widened.length === 0,
    widened.length ? `would have opened: ${widened.join(', ')}` : '',
  );

  // 2. And no key the role did not hold, unless it is one of the read-only
  //    keys the View split introduced - which by construction admit nowhere
  //    the old key did not. Listing them keeps the check honest: a key that is
  //    NOT in this set and is NOT in the baseline still fails.
  const extra = roundTripped.filter((p) => !baseline.includes(p) && !SPLIT_VIEW_KEYS.has(p));
  check(
    `${role}: matrix round-trip grants nothing outside the View split`,
    extra.length === 0,
    extra.length ? `would have added: ${extra.join(', ')}` : '',
  );

  // 3. Nothing is LOST either - the point of the legacy lists.
  const narrowed = [...was].filter((c) => !now.has(c));
  check(
    `${role}: matrix round-trip closes no cell`,
    narrowed.length === 0,
    narrowed.length ? `would have closed: ${narrowed.join(', ')}` : '',
  );
}

// ───────────────────────────────────────────────────────────────────────────
section('4. Super Admin has everything, permanently');

for (const role of ['Super Admin', 'Admin']) {
  const now = resolveRolePermissions(role);
  check(`${role} resolves to the wildcard`, now.includes('*'));
  check(
    `${role} satisfies every permission in the vocabulary`,
    Object.values(PERMISSIONS).every((p) => now.includes('*') || now.includes(p)),
  );
  check(
    `${role} can take every action in every module`,
    MODULES.every((m) =>
      m.submodules.every((s) =>
        availableActions(s).every((a) => canIn({ role }, m.key, s.key, a)),
      ),
    ),
  );
}

// ───────────────────────────────────────────────────────────────────────────
section('5. Customers reach the Customer Portal and nothing else');

const customer = resolveRolePermissions('Customer');
const portalKeys = new Set();
for (const sub of MODULES.find((m) => m.key === 'customer_portal').submodules) {
  for (const a of availableActions(sub)) for (const k of sub.actions[a]) portalKeys.add(k);
}

check(
  'every permission a Customer holds belongs to the Customer Portal',
  customer.every((p) => portalKeys.has(p)),
  customer.filter((p) => !portalKeys.has(p)).join(', '),
);

for (const [mod, sub, action] of [
  ['inventory', 'master', 'view'],
  ['inventory', 'master', 'edit'],
  ['inventory', 'ledger', 'view'],
  ['sales', 'bookings', 'view'],
  ['administration', 'users', 'view'],
  ['administration', 'roles', 'edit'],
]) {
  check(`Customer refused ${mod}.${sub}:${action}`, !canIn({ role: 'Customer' }, mod, sub, action));
}

check(
  'a Customer still books, and still reads their own bookings',
  canIn({ role: 'Customer' }, 'customer_portal', 'create_booking', 'create')
  && canIn({ role: 'Customer' }, 'customer_portal', 'booking_history', 'view'),
);

// The fence is a CEILING, not a default. A per-user grant pointing outside the
// portal is refused even though extraGrants is otherwise additive.
//
// Asserted with NO database on purpose. The Role document carries a portalOnly
// flag, but PORTAL_ONLY_ROLES in config/permissions.js carries the same fact
// compiled in - because a ceiling that only exists while a query succeeds is
// not a ceiling. This check failed the first time it was run, which is how that
// hole was found.
const smuggled = resolveUserPermissions({
  role: 'Customer',
  extraGrants: [{ module: 'inventory', submodule: 'master', actions: ['view', 'edit'] }],
});
check(
  'a Customer given inventory access by mistake still holds none',
  // Without a DB the baseline is already portal-only, so the grant is the only
  // way anything could leak in; with a DB, portalOnly filters it out.
  smuggled.every((p) => portalKeys.has(p)),
  smuggled.filter((p) => !portalKeys.has(p)).join(', '),
);

// ───────────────────────────────────────────────────────────────────────────
section('6. Separation of duties survived');

check('Sales raises a PO', canIn({ role: 'Sales' }, 'sales', 'bookings', 'approve'));
check('Sales cannot override the PO lock it creates',
  !canIn({ role: 'Sales' }, 'sales', 'bookings', 'delete'));
check('Inventory Manager creates adjustments',
  canIn({ role: 'Inventory Manager' }, 'inventory', 'adjustments', 'create'));
check('Inventory Manager cannot approve its own adjustments',
  !canIn({ role: 'Inventory Manager' }, 'inventory', 'adjustments', 'approve'));
check('Management approves adjustments',
  canIn({ role: 'Management' }, 'inventory', 'adjustments', 'approve'));
check('Management cannot create adjustments',
  !canIn({ role: 'Management' }, 'inventory', 'adjustments', 'create'));
check('Box numbers stay with Super Admin alone',
  ['Sales', 'Inventory Manager', 'Warehouse User', 'Management', 'Import Team', 'Customer']
    .every((r) => !canIn({ role: r }, 'inventory', 'box_numbers', 'edit')));
check('Sales cannot manage staff accounts',
  !resolveRolePermissions('Sales').includes(PERMISSIONS.MANAGE_USERS));
check('Sales can still manage customer accounts',
  resolveRolePermissions('Sales').includes(PERMISSIONS.MANAGE_CUSTOMER_USERS));
check('Import Team holds no ordering permission',
  !resolveRolePermissions('Import Team').includes(PERMISSIONS.CREATE_ORDER));

// ───────────────────────────────────────────────────────────────────────────
section('7. The registry is coherent');

const registryKeys = new Set(allRegistryKeys());
const vocabulary = new Set(Object.values(PERMISSIONS));

const unknown = [...registryKeys].filter((k) => !vocabulary.has(k));
check('every key the matrix can grant is a real permission', unknown.length === 0,
  unknown.join(', '));

// A permission with no cell cannot be granted or withheld from the admin
// screen. MANAGE_INVENTORY is the known, deliberate exception: it is the dead
// legacy umbrella, superseded by the granular inventory set and enforced
// nowhere.
/*
 * MANAGE_INVENTORY is the dead legacy umbrella, superseded by the granular
 * inventory set and enforced nowhere.
 *
 * The three MANAGE keys below are LEGACY ADMITTERS (config/moduleRegistry.js).
 * They still open every screen they always opened, and every route that asked
 * for them still accepts them - but they are deliberately no longer GRANTABLE,
 * because handing one out was the bug: `manage_users` was Internal User
 * Management's View key AND the key the customer desk's cells compiled to, so
 * ticking View anywhere in Administration granted unrestricted account
 * administration. Their replacements (`view_users`, `view_customer_users`,
 * `view_roles` and the per-action customer keys) are what the matrix offers.
 *
 * Asserted below rather than merely excused: each must still be reachable as an
 * admitter, so removing one from its cell's legacy list fails here.
 */
const LEGACY_ADMIT_ONLY = new Set([
  PERMISSIONS.MANAGE_USERS,
  PERMISSIONS.MANAGE_CUSTOMER_USERS,
  PERMISSIONS.MANAGE_ROLES,
  // Second round: the key two write actions of one cell used to share.
  PERMISSIONS.ASSIGN_INDENT_STOCK,
  PERMISSIONS.MANAGE_WORK_QUEUE_TRASH,
]);
const admittingKeys = new Set(allAdmittingKeys());
const lostLegacy = [...LEGACY_ADMIT_ONLY].filter((k) => !admittingKeys.has(k));
check('every legacy admit-only key still admits somewhere', lostLegacy.length === 0,
  lostLegacy.join(', '));

const EXPECTED_UNMAPPED = new Set([PERMISSIONS.MANAGE_INVENTORY, ...LEGACY_ADMIT_ONLY]);
const unmapped = [...vocabulary].filter((k) => !registryKeys.has(k) && !EXPECTED_UNMAPPED.has(k));
check('every live permission has a cell in the matrix', unmapped.length === 0,
  unmapped.length ? `unreachable from the admin screen: ${unmapped.join(', ')}` : '');

const dupes = [];
const seen = new Set();
for (const m of MODULES) {
  for (const s of m.submodules) {
    const id = `${m.key}.${s.key}`;
    if (seen.has(id)) dupes.push(id);
    seen.add(id);
  }
}
check('no duplicate module.submodule keys', dupes.length === 0, dupes.join(', '));

check('every sub-module offers at least one action',
  MODULES.every((m) => m.submodules.every((s) => availableActions(s).length > 0)));

// ───────────────────────────────────────────────────────────────────────────
section('8. The sidebar a role gets matches the access it has');

for (const role of Object.keys(BEFORE)) {
  // BOTH domains: an unpinned menuFor() would only ever exercise whichever
  // portal this repository happens to be, and a dead link in the other one
  // would go unnoticed until somebody deployed there.
  const menu = PORTAL_LIST.flatMap((portal) => menuIn(portal, { role }));
  const bad = [];
  for (const mod of menu) {
    for (const item of mod.items) {
      if (!item.path) bad.push(`${mod.key}.${item.key} has no path`);
    }
  }
  check(`${role}: every menu entry is a real destination`, bad.length === 0, bad.join('; '));
}

const customerMenu = menuIn(PORTALS.CUSTOMER, { role: 'Customer' });
check('a Customer sees exactly one module, the Customer Portal',
  customerMenu.length === 1 && customerMenu[0].key === 'customer_portal',
  customerMenu.map((m) => m.key).join(', '));

// Every module with at least one VISIBLE screen. A sub-module that is
// capability-only (path: null) or not yet advertised (hidden) contributes no
// menu entry, so a module made up entirely of those correctly does not appear -
// which is the case for Reports while its screen is still a stub.
/*
 * Asked PER DOMAIN, because no single deployment serves every module any more.
 *
 * An unrestricted account must see everything ITS domain offers — which is the
 * property that matters — and nothing from the other, which the portal-boundary
 * suite asserts separately.
 */
for (const portal of PORTAL_LIST) {
  const expected = MODULES.filter(
    (m) => portalsOf(m).includes(portal) && m.submodules.some((s) => {
      const subPortals = s.portals ?? m.portals;
      return s.path && !s.hidden && portalsOf({ portals: subPortals }).includes(portal);
    }),
  );
  const adminMenu = menuIn(portal, { role: 'Admin' });
  check(`a Super Admin sees every ${portal}-domain module that has visible screens`,
    adminMenu.length === expected.length,
    `saw ${adminMenu.length} of ${expected.length}: ${adminMenu.map((m) => m.key).join(', ')}`);
}

check('no menu entry points at a hidden or capability-only sub-module',
  menuIn(PORTALS.EMPLOYEE, { role: 'Admin' }).concat(menuIn(PORTALS.CUSTOMER, { role: 'Admin' })).every((mod) => {
    const registered = MODULES.find((m) => m.key === mod.key);
    return mod.items.every((item) => {
      const sub = registered.submodules.find((s) => s.key === item.key);
      return sub && sub.path && !sub.hidden;
    });
  }));

// ───────────────────────────────────────────────────────────────────────────
console.log(`\n${'='.repeat(60)}`);
console.log(`${passed} passed, ${failed} failed`);
console.log('='.repeat(60));

assert.strictEqual(failed, 0, `${failed} RBAC check(s) failed`);
