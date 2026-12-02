import Role from '../models/Role.js';
import { currentPortal } from '../config/portal.js';
import {
  MODULES,
  servesPortal,
  compileGrants,
  availableActions,
  keysAdmitting,
  keysAdmittingOn,
} from '../config/moduleRegistry.js';
import {
  BASELINE_ROLE_PERMISSIONS,
  baselineFor,
  isSuperAdminRoleName,
  isPortalOnlyRoleName,
} from '../config/permissions.js';

/**
 * Turns a role into the flat permission set the rest of the code enforces.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS IS A SYNCHRONOUS CACHE AND NOT AN AWAIT
 * ─────────────────────────────────────────────────────────────────────────
 *
 * hasPermission(user, key) is called synchronously in ~25 controllers, often
 * inside a map over query results:
 *
 *     const seesEverything = hasPermission(req.user, PERMISSIONS.VIEW_ALL_BOOKINGS);
 *
 * Making permissions database-backed the obvious way - `await Role.findOne()`
 * inside the check - would require making all of those async, which means
 * touching every controller that calls them and every function that calls
 * those. It would also put a database round trip on the hot path of a request
 * that already has its answer.
 *
 * So the roles table is mirrored in memory. It is small (single-digit rows), it
 * changes only when a Super Admin saves the matrix, and every write path in
 * role.controller.js refreshes it before responding. Reads stay synchronous and
 * free, and the ~145 existing call sites keep the exact signature they had.
 *
 * The cache is authoritative only for the ADDITIVE half of the answer. The
 * baseline (config/permissions.js) is compiled into the process, so even a
 * completely empty or unreachable roles collection leaves every built-in role
 * working exactly as it did before this system existed. A database problem
 * cannot lock the business out of its own ERP; at worst it freezes permissions
 * at the baseline until the next successful load.
 */

// ── Cache ──────────────────────────────────────────────────────────────────

/** name -> plain role document */
let rolesByName = new Map();
/** id (string) -> plain role document */
let rolesById = new Map();
/** name -> frozen array of resolved permission keys */
let resolvedByName = new Map();

let loadedAt = null;

/**
 * Every flat key a module or sub-module list can reach.
 *
 * `keysAdmittingOn`, so a `legacy` key counts as reachable. These two sets are
 * FENCES - what a portal-only role may keep, and what this deployment serves -
 * and a fence computed from the grant list alone would strip exactly the keys
 * the legacy lists exist to honour: `manage_customer_users` stopped being a
 * customer_portal key the moment Customer Management's View cell got a read key
 * of its own, so Sales lost the screen on the next resolve.
 */
const keysOf = (modules) => {
  const keys = new Set();
  for (const mod of modules) {
    for (const sub of mod.submodules || []) {
      for (const action of availableActions(sub)) {
        for (const key of keysAdmittingOn(sub, action)) keys.add(key);
      }
    }
  }
  return keys;
};

/**
 * Every flat key reachable from inside the customer_portal MODULE.
 *
 * The ceiling a `portalOnly` ROLE is held to — a Customer account, or any role
 * a Super Admin marks portal-only. Distinct from PORTAL_MODULE_KEYS below, and
 * the two are easy to confuse:
 *
 *   CUSTOMER_MODULE_KEYS  a property of the ROLE. A Customer is fenced into the
 *                         customer_portal module wherever they sign in.
 *   PORTAL_MODULE_KEYS    a property of the DEPLOYMENT. Nobody, whatever their
 *                         role, sees another domain's modules from here.
 *
 * Both are computed from the registry rather than listed by hand, so a
 * sub-module added later lands inside or outside each fence automatically.
 */
/*
 * Minus the DESK keys that live in customer_portal cells for the staff who work
 * those screens: seeing every customer's bookings, editing a booking before its
 * PO, and moving its status / cancelling it. They are customer_portal keys only
 * by location; on a customer they would mean "act on everybody's bookings". The
 * built-in Customer role holds none of them, so ticking e.g. Booking History >
 * Delete on a portal-only role can no longer hand them to every customer.
 */
const DESK_ONLY_KEYS = new Set(['view_all_bookings', 'edit_booking_pre_po', 'manage_orders']);
const CUSTOMER_MODULE_KEYS = new Set(
  [...keysOf(MODULES.filter((m) => m.key === 'customer_portal'))].filter((key) => !DESK_ONLY_KEYS.has(key)),
);

/**
 * Every flat key this DEPLOYMENT's portal is allowed to serve, per portal.
 *
 * Computed once per portal and cached, because `resolveUserPermissions` runs on
 * every authenticated request and must not be walking the registry each time.
 *
 * Sub-modules narrow: `administration` is served by both portals, but its
 * `roles` sub-module is employee-only and its `customers` sub-module is
 * customer-only — so a key reachable ONLY through a sub-module the current
 * portal does not serve is outside the fence even though its parent module is
 * inside it.
 */
const PORTAL_KEY_CACHE = new Map();

const portalKeys = (portal) => {
  if (PORTAL_KEY_CACHE.has(portal)) return PORTAL_KEY_CACHE.get(portal);
  const keys = new Set();
  for (const mod of MODULES) {
    if (!servesPortal(mod, portal)) continue;
    for (const sub of mod.submodules || []) {
      // A sub-module inherits its module's portals unless it names its own.
      if (!servesPortal({ portals: sub.portals ?? mod.portals }, portal)) continue;
      for (const action of availableActions(sub)) {
        // Admitting, not granting — see keysOf above.
        for (const key of keysAdmittingOn(sub, action)) keys.add(key);
      }
    }
  }
  PORTAL_KEY_CACHE.set(portal, keys);
  return keys;
};

// ── Loading ────────────────────────────────────────────────────────────────

/**
 * Refresh the mirror from the database.
 *
 * Never throws. A role lookup failing is not a reason to fail the request that
 * triggered it - the baseline still answers every built-in role - so the error
 * is logged and the previous snapshot is kept.
 */
export const loadRoles = async () => {
  try {
    const roles = await Role.find().lean();

    const byName = new Map();
    const byId = new Map();
    for (const role of roles) {
      byName.set(role.name, role);
      if (role.slug) byName.set(role.slug, role);
      byId.set(String(role._id), role);
    }

    rolesByName = byName;
    rolesById = byId;
    resolvedByName = new Map(); // recompute lazily against the new snapshot
    loadedAt = new Date();
    // A save in THIS process reloads directly; tell listeners (live sessions)
    // now rather than at the next sync tick. The sync then sees no change.
    if (lastFingerprint !== null) {
      fingerprint().then((fp) => {
        if (fp !== lastFingerprint) { lastFingerprint = fp; announce(); }
      }).catch(() => {});
    }
    return roles.length;
  } catch (error) {
    console.error(`[RBAC] Could not refresh the role cache: ${error.message}`);
    console.error('[RBAC] Continuing on the previous snapshot; baseline permissions are unaffected.');
    return null;
  }
};

// ── Keeping the cache in step across processes ─────────────────────────────

/**
 * What changed, cheaply: the number of roles and the newest `updatedAt`.
 *
 * Both portals run their own server over ONE `roles` collection, and each
 * answers from its own in-memory copy. A save on one server reloads that
 * server only, so the other kept the old answer - for up to a minute on the
 * Customer Portal and until a restart on the Employee Portal, which never
 * loaded roles at boot at all. A revoked permission has to stop working
 * promptly on BOTH, without a restart and without the user signing out.
 *
 * Re-reading every role every few seconds would be wasteful, so the check is a
 * count plus one indexed-by-default sort on a dozen documents: a create,
 * delete or any save moves one of the two. Only a change triggers loadRoles().
 */
let lastFingerprint = null;
const roleListeners = new Set();

const fingerprint = async () => {
  const [count, newest] = await Promise.all([
    Role.countDocuments(),
    Role.findOne({}, { updatedAt: 1 }).sort({ updatedAt: -1 }).lean(),
  ]);
  return `${count}:${newest?.updatedAt ? new Date(newest.updatedAt).getTime() : 0}`;
};

/**
 * Be told when the role set changes (a save here, or one seen by the sync).
 * Returns an unsubscribe function. Listeners must not throw; errors are logged.
 */
export const onRolesChanged = (listener) => {
  roleListeners.add(listener);
  return () => roleListeners.delete(listener);
};

const announce = () => {
  for (const listener of roleListeners) {
    try { listener(); } catch (error) { console.error(`[RBAC] Role change listener failed: ${error.message}`); }
  }
};

/**
 * Reload when the stored roles differ from the last snapshot. Never throws.
 * @returns {Promise<boolean>} whether a reload happened.
 */
export const syncRoles = async () => {
  try {
    const now = await fingerprint();
    if (now === lastFingerprint) return false;
    const first = lastFingerprint === null;
    lastFingerprint = now;
    await loadRoles();
    if (!first) announce();
    return true;
  } catch (error) {
    console.error(`[RBAC] Role sync check failed: ${error.message}`);
    return false;
  }
};

/**
 * Load the roles now and keep checking for changes made by any process.
 * Call once at server start, after the database is connected.
 */
export const startRoleSync = async ({ intervalMs = Number(process.env.ROLE_SYNC_INTERVAL_MS) || 5_000 } = {}) => {
  await syncRoles();
  const timer = setInterval(() => { syncRoles(); }, intervalMs);
  timer.unref?.();
  return timer;
};

/** Drop the computed sets without re-reading the database. */
export const invalidateResolved = () => {
  resolvedByName = new Map();
};

export const cacheStatus = () => ({
  loadedAt,
  roles: rolesById.size,
});

export const getCachedRole = (nameOrSlug) => rolesByName.get(nameOrSlug) || null;
export const getCachedRoleById = (id) => (id ? rolesById.get(String(id)) || null : null);

/**
 * Every role name an account may be given: the built-in ones, plus whatever the
 * Super Admin has created.
 *
 * This is why User.role is validated against a function rather than a fixed
 * enum. An enum cannot grow at runtime, and a role model whose whole purpose is
 * that the Super Admin can invent roles is not much use if inventing one
 * produces a role nobody can be assigned to.
 *
 * The built-in names are listed FIRST and unconditionally, so an account can
 * always be given a real role even if the cache is cold or the roles collection
 * is unreachable.
 */
export const assignableRoleNames = () => {
  const names = new Set(Object.keys(BASELINE_ROLE_PERMISSIONS));
  for (const role of rolesById.values()) names.add(role.name);
  return [...names];
};

export const isAssignableRoleName = (name) =>
  Object.prototype.hasOwnProperty.call(BASELINE_ROLE_PERMISSIONS, name)
  || [...rolesById.values()].some((role) => role.name === name);

/**
 * Is this a role belonging to INTERNAL STAFF — somebody who works the
 * business's own inventory rather than their own orders?
 *
 * The question used to be asked as a hardcoded allowlist of role names
 * (`INVENTORY_ROLES.includes(user.role)`), which answers "no" for Sales,
 * Billing, Accounts, Billing Head and HR, and for every staff role a Super
 * Admin invents. That is the right answer to "is this a warehouse role" and
 * the wrong answer to "do the per-customer brandAccess flags apply to this
 * account" — see utils/brandAccess.js, where answering it wrongly emptied the
 * Product Catalogue for a Sales user who held view_catalogue.
 *
 * FAIL-CLOSED. The role must be one this system actually knows — a built-in
 * baseline role, or one in the roles collection. An absent, blank or unknown
 * role name is NOT internal, so a malformed account can never be widened into
 * seeing everything by a typo or a cold cache.
 */
export const isInternalRoleName = (name) =>
  Boolean(name)
  && isAssignableRoleName(name)
  && !isPortalOnly(name, rolesByName.get(name));

// ── Resolution ─────────────────────────────────────────────────────────────

/**
 * Is this role fenced into the Customer Portal?
 *
 * Either source is sufficient, and the compiled-in one is checked first so the
 * answer does not depend on a database read having succeeded.
 */
const isPortalOnly = (roleName, roleDoc) =>
  isPortalOnlyRoleName(roleName) || !!roleDoc?.portalOnly;

/**
 * The permission set for a role NAME, cached.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE MATRIX IS THE ANSWER. THE BASELINE ONLY ANSWERS FOR A ROLE WITH NO ROW.
 * ─────────────────────────────────────────────────────────────────────────
 *
 * This function used to return `baseline(role) UNION grants`, which made the
 * baseline a FLOOR: a permission compiled into config/permissions.js could not
 * be taken away by any amount of unticking, because the union put it straight
 * back. That is a defensible reading of "preserve all existing access", and it
 * is the reading this file shipped with.
 *
 * It is not compatible with the rule the product actually needs: a role with
 * View and nothing else must not be able to create, edit, delete or approve.
 * Under a floor that sentence is unsayable for every built-in role — the
 * Super Admin unticks Create, saves, and the button is still there. A matrix
 * whose cells do not change anything is not an access control model, it is
 * decoration.
 *
 * So the rule is now: IF THE ROLE HAS A DATABASE ROW, THAT ROW IS THE WHOLE
 * ANSWER. Ticking grants, unticking revokes, and what an administrator sees in
 * the matrix is what the server enforces.
 *
 * The baseline survives for the one job that genuinely needs a compiled-in
 * answer: a role with NO row at all. That covers a cold process before the
 * first `loadRoles()`, a roles collection that has not been seeded, and a
 * database that cannot be reached — the cases the old comment was really
 * protecting against. A database problem still cannot lock the business out of
 * its own ERP.
 *
 * `scripts/seed-role-baselines.js` is what makes the switch safe: it writes
 * each built-in role's baseline into its row as matrix cells, so the first
 * resolve after this change returns exactly what the role held the day before.
 * RUN IT BEFORE DEPLOYING. Without it, a role whose row exists but was never
 * populated resolves to nothing, which presents as "my menu is empty".
 */
export const resolveRolePermissions = (roleName) => {
  if (!roleName) return [];

  const cached = resolvedByName.get(roleName);
  if (cached) return cached;

  const role = rolesByName.get(roleName) || null;
  const baseline = baselineFor(roleName);

  // Unrestricted, by either route: one of the two built-in super-admin names,
  // or a role a Super Admin has marked as such. Short-circuited before any
  // ceiling is applied - '*' is the answer authorize() has always understood.
  if (baseline.includes('*') || isSuperAdminRoleName(roleName) || role?.isSuperAdmin) {
    const wildcard = Object.freeze(['*']);
    resolvedByName.set(roleName, wildcard);
    return wildcard;
  }

  const permissions = new Set();

  if (role) {
    // The row exists, so the row decides. Nothing from the baseline is mixed
    // in: that is what makes unticking a cell take the permission away.
    for (const key of compileGrants(role.grants)) permissions.add(key);
    for (const key of role.permissions || []) {
      // '*' is not grantable through the matrix or the legacy list. Promoting a
      // role to unrestricted is what isSuperAdmin is for, and it is a separate,
      // visible decision rather than a string somebody can paste into an array.
      if (key && key !== '*') permissions.add(key);
    }
  } else {
    // No row: the compiled-in baseline is all there is. See the header above.
    for (const key of baseline) permissions.add(key);
  }

  // Requirement 1: a portal-only role cannot hold anything outside the Customer
  // Portal, whatever the matrix was told. Applied last so it constrains the
  // grants and the legacy list alike.
  //
  // Asked of the COMPILED-IN list first and the database row second. The
  // database answer is the one a Super Admin can set on a role they invented;
  // the compiled-in one is the one that still holds when the roles collection
  // is empty or unreachable, which is precisely when a fence that quietly
  // disappears would do the most damage.
  const bounded = isPortalOnly(roleName, role)
    ? [...permissions].filter((key) => CUSTOMER_MODULE_KEYS.has(key))
    : [...permissions];

  const frozen = Object.freeze(bounded);
  resolvedByName.set(roleName, frozen);
  return frozen;
};

/**
 * The permission set for a USER.
 *
 * Two sources:
 *
 *   1. their role - baseline plus whatever that role's matrix grants. This
 *      resolves custom roles too: `user.role` holds the role's NAME, and the
 *      cache is indexed by name, so a role the Super Admin invented needs no
 *      special handling here.
 *   2. per-user extra grants (requirement 4), for the one person who needs one
 *      more thing than their role gives them.
 *
 * The second ADDS to the first and never subtracts, so an account always holds
 * at least what its role advertises. Taking something away is done by changing
 * the role, where it is visible to whoever reviews the matrix next - not by a
 * per-user exception nobody will think to look for.
 */
export const resolveUserPermissions = (user) => {
  if (!user) return [];

  const rolePerms = resolveRolePermissions(user.role);

  /*
   * THE WILDCARD IS NOT FENCED HERE, AND THAT IS CORRECT.
   *
   * '*' means "unrestricted", and `setHas` reads it as satisfying every key.
   * Filtering it would be meaningless — there is no subset of a wildcard — and
   * removing it would strip a Super Admin of everything.
   *
   * What stops a Super Admin reaching another domain's modules is not this
   * function: it is that this deployment does not MOUNT them (an employee route
   * simply 404s here), plus `requirePortalModule` on anything that is mounted
   * but domain-scoped. The menu is filtered separately in `menuFor`, so an
   * unrestricted account still sees only this domain's navigation.
   */
  if (rolePerms.includes('*')) return rolePerms;

  const permissions = new Set();
  if (user.accessMode === 'user') {
    /*
     * PER-USER MODE (the User Permissions screen). The account's own ticks are
     * the whole answer: the role is only a job title here, so nothing from it
     * (or from the older additive extraGrants) is mixed in. '*' is never
     * honoured from this list - unrestricted access is a role decision.
     */
    for (const key of compileGrants(user.userGrants || [])) permissions.add(key);
    for (const key of user.userPermissions || []) {
      if (key && key !== '*') permissions.add(key);
    }
  } else {
    for (const key of rolePerms) permissions.add(key);
    for (const key of compileGrants(user.extraGrants || [])) permissions.add(key);
  }

  /*
   * TWO FENCES, applied in order. They answer different questions and a user
   * can be caught by either.
   *
   *   1. THE ROLE fence. A `portalOnly` role — a Customer, or any role a Super
   *      Admin marks as such — is held to the customer_portal module wherever
   *      they sign in. It follows the USER, not just the role name, so extra
   *      grants given by mistake cannot add past it.
   *   2. THE DOMAIN fence. Nobody, whatever their role, comes away holding a
   *      key this deployment's portal does not serve. That is what makes the
   *      same account see different capabilities on the two domains.
   */
  let bounded = [...permissions];
  if (isPortalOnly(user.role, rolesByName.get(user.role))) {
    bounded = bounded.filter((key) => CUSTOMER_MODULE_KEYS.has(key));
  }
  const domain = portalKeys(currentPortal());
  return bounded.filter((key) => domain.has(key));
};

// ── Questions the rest of the system asks ──────────────────────────────────

/** Does this permission set satisfy `key`? Understands the wildcard. */
export const setHas = (permissions, key) =>
  permissions.includes('*') || permissions.includes(key);

/**
 * Does this permission set satisfy a CELL — one sub-module's key list for one
 * action?
 *
 * ANY, not every. A cell lists the keys that ADMIT you, not a set you must hold
 * all of. Seven cells in the registry name two keys, and every one of them is an
 * either:
 *
 *   administration.customers.view  [manage_customer_users, manage_users]
 *   inventory.imports.create       [manage_inventory_master, post_stock_in]
 *   customer_portal.create_booking.view [create_order, view_all_bookings]
 *
 * Sales holds `manage_customer_users` and is the audience Customer Management
 * exists for. Under `every` they failed the check — so `can()` refused the
 * screen while `menuFor()`, which already asked ANY, put it in their sidebar.
 * Two functions reading the same registry gave opposite answers about the same
 * user, and `authorize('manage_customer_users', 'manage_users')` — the guard the
 * route actually uses — has been OR since the day it was written.
 *
 * One predicate now, so a cell means the same thing to the guard, the menu and
 * the UI's copy of the grants.
 *
 * An empty or missing key list satisfies NOBODY. A cell that grants nothing
 * must not read as permission to do the thing.
 */
export const satisfiesCell = (permissions, keys) =>
  Array.isArray(keys) && keys.length > 0 && keys.some((key) => setHas(permissions, key));

/**
 * May this user take `action` on this sub-module?
 *
 * The matrix-shaped question, for code that would rather ask
 * `can(user, 'inventory', 'counts', 'approve')` than remember which flat key
 * that is. Both forms are the same check - this one just resolves the cell to
 * its keys first.
 *
 * An action with no keys behind it is refused. A cell that grants nothing must
 * not read as permission to do the thing.
 */
export const can = (user, moduleKey, submoduleKey, action) => {
  /*
   * `keysAdmitting`, not `keysForGrant`.
   *
   * The two differ for a cell carrying a `legacy` list (see the header of
   * config/moduleRegistry.js): ticking View on Product Details now grants
   * `view_product_content`, but a role that already holds
   * `manage_inventory_master` has reached that screen for as long as it has
   * existed and must keep reaching it. Asking the GRANT list here would have
   * taken the screen away from every such role until somebody re-seeded the
   * roles collection.
   *
   * It cannot widen a write: a `legacy` key admits only the action it is listed
   * under, and the write actions list none but the keys they always asked for.
   */
  const keys = keysAdmitting(moduleKey, submoduleKey, action);
  if (!keys.length) return false;
  return satisfiesCell(resolveUserPermissions(user), keys);
};

/**
 * The navigation tree this user may see - requirement 6, and the data behind
 * the dynamic sidebar.
 *
 * Only sub-modules that HAVE a path and are not `hidden` appear: the
 * capability-only entries (stock receipts, box numbers) are permissions rather
 * than destinations, and a hidden one is a screen that exists but is not ready
 * to be advertised. A module with no visible sub-module is dropped entirely
 * rather than rendered as an empty heading.
 */
export const menuFor = (user) => {
  const permissions = resolveUserPermissions(user);

  const portal = currentPortal();

  return [...MODULES]
    // The DOMAIN fence. A module this deployment does not serve never reaches
    // the menu, whatever the account holds — so an HR admin signing into the
    // customer domain sees the customer modules and no trace of HRMS.
    .filter((mod) => servesPortal(mod, portal))
    .sort((a, b) => a.order - b.order)
    .map((mod) => ({
      key: mod.key,
      label: mod.label,
      icon: mod.icon,
      order: mod.order,
      items: mod.submodules
        // Sub-modules narrow: Roles & Permissions is employee-only inside an
        // administration module both portals serve.
        .filter((sub) => servesPortal({ portals: sub.portals ?? mod.portals }, portal))
        .filter((sub) => sub.path && !sub.hidden)
        // ANY, not every — see satisfiesCell. Two audiences reach the booking
        // screens by two different keys, and requiring both hides them from each.
        .filter((sub) => satisfiesCell(permissions, keysAdmittingOn(sub, 'view')))
        .map((sub) => ({
          key: sub.key,
          label: sub.label,
          path: sub.path,
          icon: sub.icon,
          actions: availableActions(sub).filter((action) =>
            satisfiesCell(permissions, keysAdmittingOn(sub, action)),
          ),
        })),
    }))
    .filter((mod) => mod.items.length > 0);
};

/**
 * The user's own access, in matrix form - what the "my permissions" half of
 * /auth/me returns so a screen can grey out an Edit button without keeping its
 * own copy of the registry.
 */
export const grantsForUser = (user) => {
  const permissions = resolveUserPermissions(user);
  const grants = [];

  for (const mod of MODULES) {
    for (const sub of mod.submodules) {
      // `keysAdmittingOn`, so the browser is told the same thing `can()` would
      // answer - including the legacy keys that still open a screen. The two
      // disagreeing is how a button appears that the API then refuses.
      const actions = availableActions(sub).filter((action) =>
        satisfiesCell(permissions, keysAdmittingOn(sub, action)),
      );
      if (actions.length) grants.push({ module: mod.key, submodule: sub.key, actions });
    }
  }

  return grants;
};

export default {
  syncRoles,
  startRoleSync,
  onRolesChanged,
  loadRoles,
  invalidateResolved,
  cacheStatus,
  getCachedRole,
  getCachedRoleById,
  assignableRoleNames,
  isAssignableRoleName,
  isInternalRoleName,
  resolveRolePermissions,
  resolveUserPermissions,
  setHas,
  satisfiesCell,
  can,
  menuFor,
  grantsForUser,
};
