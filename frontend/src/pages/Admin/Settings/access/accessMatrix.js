/**
 * The rules behind the unified Roles & Permissions screen.
 *
 * ONE PAGE, BOTH PANELS. The ERP (Employee Portal) and the Customer Portal read
 * the same `roles` and `users` documents from one database, so this screen -
 * served identically by both - shows every module of both panels and saves
 * every cell, with `scope: 'all'` (backend/utils/portalGrants.js).
 *
 * TWO THINGS CAN BE EDITED:
 *
 *   a ROLE   its matrix: what every account on the role may do.
 *   a USER   extra access for that one account, ON TOP of its role. Extras only
 *            add (utils/roleResolver.js): a box the role already ticks is shown
 *            ticked and fixed, and is changed on the role, not here.
 *
 * The server stays the authority. Two kinds of cell are special and arrive as
 * `registry.rules`:
 *
 *   narrowed  stored as one flat key instead of the cell (Customer Management is
 *             `manage_customer_users`), because the cell would also grant full
 *             user administration. Never grantable as extra access.
 *   derived   follow other access and cannot be changed directly.
 *
 * Deliberately free of imports so the identical file can live in both
 * repositories and be exercised from plain Node as well as from Vitest.
 */

export const PORTALS = Object.freeze({ EMPLOYEE: "employee", CUSTOMER: "customer" });

export const PORTAL_LABELS = Object.freeze({
  [PORTALS.EMPLOYEE]: "Employee Portal",
  [PORTALS.CUSTOMER]: "Customer Portal",
});

/** Display order of the panel sections. `both` = served by both panels. */
export const SECTION_ORDER = Object.freeze([PORTALS.EMPLOYEE, PORTALS.CUSTOMER, "both"]);

export const SECTION_LABELS = Object.freeze({
  [PORTALS.EMPLOYEE]: "Employee Portal",
  [PORTALS.CUSTOMER]: "Customer Portal",
  both: "Both panels",
});

const FULL_ACCESS_NAMES = new Set(["Super Admin", "Admin"]);

export const idOf = (moduleKey, subKey) => `${moduleKey}.${subKey}`;

export const isFullAccessRole = (role) =>
  !!role && (role.isSuperAdmin || FULL_ACCESS_NAMES.has(role.name) || (role.effectivePermissions || []).includes("*"));

// ── maps ─────────────────────────────────────────────────────────────────────
// A draft is Map<"module.submodule", Set<action>>.

export const toMap = (grants = []) => {
  const map = new Map();
  for (const g of grants || []) {
    if (!g?.module || !g?.submodule) continue;
    const id = idOf(g.module, g.submodule);
    const set = new Set(map.get(id) || []);
    for (const a of g.actions || []) set.add(a);
    if (set.size) map.set(id, set);
  }
  return map;
};

export const fromMap = (map) =>
  [...map.entries()]
    .filter(([, actions]) => actions.size > 0)
    .map(([id, actions]) => {
      const [module, submodule] = id.split(".");
      return { module, submodule, actions: [...actions] };
    });

export const has = (map, id, action) => !!map.get(id)?.has(action);

const withCell = (map, id, actions, on) => {
  const next = new Map(map);
  const set = new Set(next.get(id) || []);
  for (const a of actions) {
    if (on) set.add(a);
    else set.delete(a);
  }
  if (set.size) next.set(id, set);
  else next.delete(id);
  return next;
};

/** Narrowed actions are ONE key on the server, so they move together. */
const groupOf = (rules, id, action) => {
  const narrowed = rules?.narrowed?.[id];
  return narrowed?.actions.includes(action) ? narrowed.actions : [action];
};

export const setCell = (map, rules, moduleKey, subKey, action, on) => {
  const id = idOf(moduleKey, subKey);
  return withCell(map, id, groupOf(rules, id, action), on);
};

export const toggle = (map, rules, moduleKey, subKey, action) =>
  setCell(map, rules, moduleKey, subKey, action, !has(map, idOf(moduleKey, subKey), action));

/** Same cells and actions, order ignored. */
export const sameMap = (a, b) => {
  const clean = (m) => [...m.entries()].filter(([, s]) => s.size > 0);
  const ea = clean(a);
  const eb = clean(b);
  if (ea.length !== eb.length) return false;
  return ea.every(([id, set]) => {
    const other = b.get(id);
    return !!other && other.size === set.size && [...set].every((x) => other.has(x));
  });
};

// ── registry ─────────────────────────────────────────────────────────────────

const portalsOf = (entry) => (Array.isArray(entry?.portals) && entry.portals.length ? entry.portals : [PORTALS.EMPLOYEE, PORTALS.CUSTOMER]);

/** Which section a module belongs to: one panel, or `both`. */
export const sectionOf = (mod) => {
  const p = portalsOf(mod);
  return p.length === 1 ? p[0] : "both";
};

/** The panels that serve a sub-module (it inherits its module's unless tagged). */
export const subPortals = (mod, sub) => portalsOf(sub?.portals?.length ? sub : mod);

/**
 * The registry narrowed to one panel filter ('all' | 'employee' | 'customer'),
 * grouped into sections in display order. Empty modules and sections drop out.
 */
export const sectionsFor = (registry, filter = "all") => {
  const modules = (registry?.modules || [])
    .map((mod) => ({
      ...mod,
      submodules: (mod.submodules || []).filter((sub) => filter === "all" || subPortals(mod, sub).includes(filter)),
    }))
    .filter((mod) => mod.submodules.length > 0);

  return SECTION_ORDER.map((key) => ({
    key,
    label: SECTION_LABELS[key],
    modules: modules.filter((m) => sectionOf(m) === key),
  })).filter((s) => s.modules.length > 0);
};

/** Every box the registry offers, ticked - what a full-access role holds. */
export const fullMap = (registry) => {
  const map = new Map();
  for (const mod of registry?.modules || []) {
    for (const sub of mod.submodules || []) map.set(idOf(mod.key, sub.key), new Set(sub.actions));
  }
  return map;
};

// ── a role ───────────────────────────────────────────────────────────────────

/**
 * What a role really holds, as boxes: its stored cells, its legacy flat keys
 * (sent as `legacyGrants`) and its narrowed flat keys. This is what the matrix
 * opens with, and - because a save from here stores exactly these cells - what
 * keeps a save without changes from altering anybody's access.
 */
export const roleMap = (role, rules = {}) => {
  const map = toMap([...(role?.grants || []), ...(role?.legacyGrants || [])]);
  const flat = new Set(role?.permissions || []);
  for (const [id, rule] of Object.entries(rules.narrowed || {})) {
    if (!flat.has(rule.key)) continue;
    const set = new Set(map.get(id) || []);
    for (const a of rule.actions) set.add(a);
    map.set(id, set);
  }
  return map;
};

/** The grants a role save sends: every cell, minus derived actions (the server keeps those). */
export const roleGrantsToSave = (map, rules = {}) => {
  const derived = rules.derived || {};
  const out = new Map();
  for (const [id, actions] of map) {
    const kept = new Set([...actions].filter((a) => !(derived[id] || []).includes(a)));
    if (kept.size) out.set(id, kept);
  }
  return fromMap(out);
};

const DERIVED_REASON = {
  "customer_portal.create_booking": "Follows Create: a booking form you can open is one you can use.",
  "customer_portal.bulk_upload": "Follows Create: a booking form you can open is one you can use.",
  "administration.overview": "Follows User Management → View.",
};

/** The value a derived box shows, from the rest of the map. */
const derivedValue = (map, id, action) => {
  if (has(map, id, action)) return true;
  if (id === "customer_portal.create_booking" || id === "customer_portal.bulk_upload") return has(map, id, "create");
  if (id === "administration.overview") return has(map, "administration.users", "view");
  return false;
};

const isDerived = (rules, id, action) => (rules?.derived?.[id] || []).includes(action);

/**
 * One box when editing a ROLE.
 * `{ checked, locked, reason, changed }` - `changed` when it differs from what is saved.
 */
export const roleCellState = ({ role, draft, saved, rules = {}, moduleKey, subKey, action }) => {
  const id = idOf(moduleKey, subKey);

  if (isFullAccessRole(role)) {
    return { checked: true, locked: true, reason: "Full-access role: every permission in both panels, always.", changed: false };
  }
  if (role?.portalOnly && moduleKey !== "customer_portal") {
    return {
      checked: false,
      locked: true,
      reason: "Customer-only role: its accounts are held to the Customer Portal module, whatever is ticked.",
      changed: false,
    };
  }
  if (isDerived(rules, id, action)) {
    return { checked: derivedValue(draft, id, action), locked: true, reason: DERIVED_REASON[id] ?? "Follows other access.", changed: false };
  }
  const narrowed = rules.narrowed?.[id];
  const reason = narrowed?.actions.includes(action)
    ? `Saved as "${narrowed.key}" - Customer Management only, without full user administration.`
    : null;
  const checked = has(draft, id, action);
  return { checked, locked: false, reason, changed: !!saved && checked !== has(saved, id, action) };
};

// ── a user ───────────────────────────────────────────────────────────────────

/**
 * One box when editing a USER's extra access.
 *
 * `source` says where a tick comes from - 'role' (fixed here), 'extra' (this
 * account only) or null - so the screen can colour the two differently.
 */
export const userCellState = ({ role, roleCells, extras, savedExtras, rules = {}, moduleKey, subKey, action }) => {
  const id = idOf(moduleKey, subKey);
  const changed = !!savedExtras && has(extras, id, action) !== has(savedExtras, id, action);

  if (isFullAccessRole(role)) {
    return { checked: true, source: "role", locked: true, reason: "Full-access role: this account already has everything.", changed: false };
  }
  if (role?.portalOnly && moduleKey !== "customer_portal") {
    return {
      checked: false,
      source: null,
      locked: true,
      reason: "Customer-only account: access outside the Customer Portal module is never honoured.",
      changed: false,
    };
  }
  if (has(roleCells, id, action)) {
    return { checked: true, source: "role", locked: true, reason: `Granted by the ${role?.name ?? ""} role. Change it on the role.`, changed: false };
  }
  if (isDerived(rules, id, action)) {
    const combined = new Map(roleCells);
    for (const [k, v] of extras) combined.set(k, new Set([...(combined.get(k) || []), ...v]));
    const on = derivedValue(combined, id, action);
    return { checked: on, source: on ? "role" : null, locked: true, reason: DERIVED_REASON[id] ?? "Follows other access.", changed: false };
  }
  if (rules.narrowed?.[id]?.actions.includes(action)) {
    return {
      checked: false,
      source: null,
      locked: true,
      reason: "Customer Management cannot be extra access (it would grant full user administration). Use a role that holds it.",
      changed: false,
    };
  }
  const checked = has(extras, id, action);
  return { checked, source: checked ? "extra" : null, locked: false, reason: null, changed };
};

/**
 * What a user save sends: extra ticks only - nothing the role already gives,
 * no derived or narrowed action (the server refuses or ignores those).
 */
export const extrasToSave = (extras, roleCells, rules = {}) => {
  const out = new Map();
  for (const [id, actions] of extras) {
    const kept = new Set(
      [...actions].filter(
        (a) => !has(roleCells, id, a) && !isDerived(rules, id, a) && !rules.narrowed?.[id]?.actions.includes(a),
      ),
    );
    if (kept.size) out.set(id, kept);
  }
  return fromMap(out);
};

/** Extra cells an account holds beyond its role - drives the "+N extra" badge. */
export const extraCount = (user, role, rules = {}) => {
  if (!user?.extraGrants?.length || isFullAccessRole(role)) return 0;
  return extrasToSave(toMap(user.extraGrants), roleMap(role, rules), rules).reduce((n, g) => n + g.actions.length, 0);
};

// ── a user's OWN permissions (User Permissions screen) ──────────────────────

/** A Customer account (or any portal-only role) can only hold Customer Portal access. */
export const isCustomerOnlyUser = (user, role) => (user?.role || "Customer") === "Customer" || !!role?.portalOnly;

/** The role an account is on, or a stand-in carrying just its name (built-in full-access names still count). */
export const roleOfUser = (user, roles = []) =>
  (roles || []).find((r) => r.name === user?.role) || (user?.role ? { name: user.role } : null);

/**
 * What an account holds right now, as boxes - the same answer the server's
 * resolveUserPermissions gives:
 *
 *   full-access role     every box.
 *   accessMode 'user'    its own cells (userGrants) plus narrowed flat keys.
 *   otherwise            its role's boxes, its older extra access and the
 *                        HRMS roles stored on the account.
 *
 * A customer-only account is held to the Customer Portal module.
 */
export const userAccessMap = (user, role, rules = {}, registry = null) => {
  if (isFullAccessRole(role)) return fullMap(registry);
  let map;
  if (user?.accessMode === "user") {
    map = toMap(user.userGrants || []);
    const flat = new Set(user.userPermissions || []);
    for (const [id, rule] of Object.entries(rules.narrowed || {})) {
      if (!flat.has(rule.key)) continue;
      map.set(id, new Set([...(map.get(id) || []), ...rule.actions]));
    }
  } else {
    map = roleMap(role, rules);
    for (const [id, actions] of toMap(user?.extraGrants || [])) {
      map.set(id, new Set([...(map.get(id) || []), ...actions]));
    }
    // HRMS roles the employee record gave the account count as their HRMS box,
    // so the table shows them and a save keeps them unless they are unticked.
    for (const r of user?.roles || []) {
      const id = rules.hrmsRoleCells?.[r];
      if (id) map.set(id, new Set([...(map.get(id) || []), "view"]));
    }
  }
  if (isCustomerOnlyUser(user, role)) {
    for (const id of [...map.keys()]) if (!id.startsWith("customer_portal.")) map.delete(id);
  }
  return map;
};

/**
 * One box when editing a user's own permissions.
 * `{ checked, locked, reason, changed }`.
 */
export const userOwnCellState = ({ fullAccess, customerOnly, draft, saved, rules = {}, moduleKey, subKey, action }) => {
  const id = idOf(moduleKey, subKey);
  if (fullAccess) {
    return { checked: true, locked: true, reason: "Full-access role: this account has every permission in both panels.", changed: false };
  }
  if (customerOnly && moduleKey !== "customer_portal") {
    return { checked: false, locked: true, reason: "Customer login: only Customer Portal access can be given.", changed: false };
  }
  if (isDerived(rules, id, action)) {
    return { checked: derivedValue(draft, id, action), locked: true, reason: DERIVED_REASON[id] ?? "Follows other access.", changed: false };
  }
  const narrowed = rules.narrowed?.[id];
  const reason = narrowed?.actions.includes(action)
    ? `Saved as "${narrowed.key}" - Customer Management only, without full user administration.`
    : null;
  const checked = has(draft, id, action);
  return { checked, locked: false, reason, changed: !!saved && checked !== has(saved, id, action) };
};

/** What a user save sends: every ticked cell, minus derived actions (the server keeps those). */
export const userGrantsToSave = (map, rules = {}) => roleGrantsToSave(map, rules);

/** Does this account hold anything at all? */
export const hasAnyAccess = (map) => [...map.values()].some((s) => s.size > 0);

// ── changes ──────────────────────────────────────────────────────────────────

/**
 * Unsaved box changes, counted per panel section - so the footer can say
 * "2 in ERP, 1 in Customer Portal" before anything is saved.
 */
export const changesBySection = (registry, current, saved) => {
  const out = {};
  for (const mod of registry?.modules || []) {
    const section = sectionOf(mod);
    for (const sub of mod.submodules || []) {
      const id = idOf(mod.key, sub.key);
      for (const a of sub.actions || []) {
        if (has(current, id, a) !== has(saved, id, a)) out[section] = (out[section] || 0) + 1;
      }
    }
  }
  return out;
};

export default {
  PORTALS, PORTAL_LABELS, SECTION_ORDER, SECTION_LABELS, idOf, isFullAccessRole,
  toMap, fromMap, has, setCell, toggle, sameMap,
  sectionOf, subPortals, sectionsFor, fullMap,
  roleMap, roleGrantsToSave, roleCellState,
  userCellState, extrasToSave, extraCount, changesBySection,
  isCustomerOnlyUser, roleOfUser, userAccessMap, userOwnCellState, userGrantsToSave, hasAnyAccess,
};
