import { describe, test, expect } from "vitest";
import {
  toMap, fromMap, toggle, setCell, sameMap, sectionOf, subPortals, sectionsFor, fullMap,
  roleMap, roleGrantsToSave, roleCellState, userCellState, extrasToSave, extraCount, changesBySection,
  isFullAccessRole,
} from "./accessMatrix";

/** Identical in both repositories, like the module it tests. */

const RULES = {
  narrowed: { "administration.customers": { actions: ["view", "create", "edit"], key: "manage_customer_users" } },
  derived: {
    "customer_portal.create_booking": ["view"],
    "customer_portal.bulk_upload": ["view"],
    "administration.overview": ["view"],
  },
};

const REGISTRY = {
  actions: ["view", "create", "edit", "delete", "approve"],
  rules: RULES,
  modules: [
    { key: "customer_portal", label: "Customer Portal", portals: ["customer"], submodules: [
      { key: "create_booking", label: "New Booking", portals: ["customer"], actions: ["view", "create"] },
    ] },
    { key: "sales", label: "Sales Desk", portals: ["customer"], submodules: [
      { key: "bookings", label: "Booking Desk", portals: ["customer"], actions: ["view", "create", "edit", "delete", "approve"] },
    ] },
    { key: "o2d", label: "FMS", portals: ["employee"], submodules: [
      { key: "orders", label: "Order Tracker", portals: ["employee"], actions: ["view", "create", "edit"] },
    ] },
    { key: "administration", label: "Administration", portals: ["customer", "employee"], submodules: [
      { key: "overview", label: "Admin Panel", portals: ["customer", "employee"], actions: ["view"] },
      { key: "customers", label: "Customer Management", portals: ["customer"], actions: ["view", "create", "edit", "delete"] },
      { key: "users", label: "User Management", portals: ["customer", "employee"], actions: ["view", "create", "edit", "delete"] },
      { key: "roles", label: "Roles & Permissions", portals: ["employee"], actions: ["view", "create", "edit", "delete"] },
    ] },
  ],
};

const SALES = {
  _id: "r-sales", name: "Sales", isSystem: true,
  permissions: ["manage_customer_users", "view_o2d"],
  legacyGrants: [{ module: "o2d", submodule: "orders", actions: ["view"] }],
  grants: [{ module: "sales", submodule: "bookings", actions: ["view", "approve"] }],
};

const at = (map, id) => [...(map.get(id) || [])].sort();

describe("maps", () => {
  test("toMap / fromMap round-trip and merge duplicate cells", () => {
    const map = toMap([
      { module: "sales", submodule: "bookings", actions: ["view"] },
      { module: "sales", submodule: "bookings", actions: ["edit"] },
    ]);
    expect(at(map, "sales.bookings")).toEqual(["edit", "view"]);
    expect(fromMap(map)).toEqual([{ module: "sales", submodule: "bookings", actions: ["view", "edit"] }]);
  });

  test("a cell emptied by a toggle disappears instead of saving as []", () => {
    const map = toggle(toMap([{ module: "sales", submodule: "bookings", actions: ["view"] }]), RULES, "sales", "bookings", "view");
    expect(map.has("sales.bookings")).toBe(false);
    expect(fromMap(map)).toEqual([]);
  });

  test("narrowed actions move together", () => {
    const on = setCell(new Map(), RULES, "administration", "customers", "edit", true);
    expect(at(on, "administration.customers")).toEqual(["create", "edit", "view"]);
    expect(at(setCell(on, RULES, "administration", "customers", "delete", true), "administration.customers"))
      .toEqual(["create", "delete", "edit", "view"]);
  });

  test("sameMap ignores order and empty cells", () => {
    const a = new Map([["x.y", new Set(["view", "edit"])], ["x.z", new Set()]]);
    const b = new Map([["x.y", new Set(["edit", "view"])]]);
    expect(sameMap(a, b)).toBe(true);
    expect(sameMap(a, new Map())).toBe(false);
  });
});

describe("panels", () => {
  test("a module belongs to one panel's section, or to 'both'", () => {
    expect(sectionOf(REGISTRY.modules[0])).toBe("customer");
    expect(sectionOf(REGISTRY.modules[2])).toBe("employee");
    expect(sectionOf(REGISTRY.modules[3])).toBe("both");
    expect(subPortals(REGISTRY.modules[3], REGISTRY.modules[3].submodules[1])).toEqual(["customer"]);
  });

  test("sections come ERP, Customer Portal, both - and filtering narrows sub-modules", () => {
    expect(sectionsFor(REGISTRY).map((s) => s.key)).toEqual(["employee", "customer", "both"]);
    const erp = sectionsFor(REGISTRY, "employee");
    expect(erp.map((s) => s.key)).toEqual(["employee", "both"]);
    expect(erp[1].modules[0].submodules.map((s) => s.key)).toEqual(["overview", "users", "roles"]);
    const cp = sectionsFor(REGISTRY, "customer");
    expect(cp[cp.length - 1].modules[0].submodules.map((s) => s.key)).toEqual(["overview", "customers", "users"]);
  });

  test("fullMap ticks every offered box", () => {
    expect(at(fullMap(REGISTRY), "o2d.orders")).toEqual(["create", "edit", "view"]);
  });
});

describe("a role", () => {
  test("opens with stored cells, legacy flat keys and narrowed keys - the truth", () => {
    const map = roleMap(SALES, RULES);
    expect(at(map, "sales.bookings")).toEqual(["approve", "view"]);
    expect(at(map, "o2d.orders")).toEqual(["view"]);
    expect(at(map, "administration.customers")).toEqual(["create", "edit", "view"]);
  });

  test("a save never carries a derived action", () => {
    const map = toMap([{ module: "customer_portal", submodule: "create_booking", actions: ["view", "create"] }]);
    expect(roleGrantsToSave(map, RULES)).toEqual([{ module: "customer_portal", submodule: "create_booking", actions: ["create"] }]);
  });

  test("box state: plain, changed, narrowed note, derived lock", () => {
    const saved = roleMap(SALES, RULES);
    const draft = toggle(saved, RULES, "sales", "bookings", "edit");
    const s = (m, sub, a) => roleCellState({ role: SALES, draft, saved, rules: RULES, moduleKey: m, subKey: sub, action: a });
    expect(s("sales", "bookings", "edit")).toMatchObject({ checked: true, locked: false, changed: true });
    expect(s("sales", "bookings", "view")).toMatchObject({ checked: true, changed: false });
    expect(s("administration", "customers", "view").reason).toMatch(/manage_customer_users/);
    expect(s("customer_portal", "create_booking", "view")).toMatchObject({ locked: true, checked: false });
  });

  test("full-access and customer-only roles lock their boxes", () => {
    const sup = { name: "Super Admin", isSuperAdmin: true };
    expect(isFullAccessRole(sup)).toBe(true);
    expect(isFullAccessRole({ name: "X", effectivePermissions: ["*"] })).toBe(true);
    expect(roleCellState({ role: sup, draft: new Map(), rules: RULES, moduleKey: "o2d", subKey: "orders", action: "edit" }))
      .toMatchObject({ checked: true, locked: true });
    const cust = { name: "Customer", portalOnly: true };
    expect(roleCellState({ role: cust, draft: new Map(), rules: RULES, moduleKey: "sales", subKey: "bookings", action: "view" }).locked).toBe(true);
    expect(roleCellState({ role: cust, draft: new Map(), rules: RULES, moduleKey: "customer_portal", subKey: "create_booking", action: "create" }).locked).toBe(false);
  });
});

describe("a user", () => {
  const roleCells = roleMap(SALES, RULES);
  const s = (extras, m, sub, a, savedExtras = new Map(), role = SALES) =>
    userCellState({ role, roleCells, extras, savedExtras, rules: RULES, moduleKey: m, subKey: sub, action: a });

  test("role ticks are fixed, extras are editable and marked", () => {
    expect(s(new Map(), "sales", "bookings", "view")).toMatchObject({ checked: true, source: "role", locked: true });
    const extras = toMap([{ module: "o2d", submodule: "orders", actions: ["edit"] }]);
    expect(s(extras, "o2d", "orders", "edit")).toMatchObject({ checked: true, source: "extra", locked: false, changed: true });
    expect(s(extras, "o2d", "orders", "edit", extras).changed).toBe(false);
    expect(s(new Map(), "o2d", "orders", "create")).toMatchObject({ checked: false, source: null, locked: false });
  });

  test("Customer Management is never extra access; derived boxes are locked", () => {
    const noCm = { ...SALES, permissions: [] };
    const cells = roleMap(noCm, RULES);
    const st = userCellState({ role: noCm, roleCells: cells, extras: new Map(), rules: RULES, moduleKey: "administration", subKey: "customers", action: "view" });
    expect(st.locked).toBe(true);
    expect(s(new Map(), "administration", "overview", "view").locked).toBe(true);
  });

  test("a customer account cannot be given staff modules", () => {
    const cust = { name: "Customer", portalOnly: true };
    const st = userCellState({ role: cust, roleCells: new Map(), extras: new Map(), rules: RULES, moduleKey: "o2d", subKey: "orders", action: "view" });
    expect(st).toMatchObject({ locked: true, checked: false });
  });

  test("a save sends only what the role does not already give", () => {
    const extras = toMap([
      { module: "sales", submodule: "bookings", actions: ["view", "delete"] }, // view is the role's
      { module: "administration", submodule: "overview", actions: ["view"] }, // derived
      { module: "administration", submodule: "customers", actions: ["delete"] },
    ]);
    expect(extrasToSave(extras, roleCells, RULES)).toEqual([
      { module: "sales", submodule: "bookings", actions: ["delete"] },
      { module: "administration", submodule: "customers", actions: ["delete"] },
    ]);
  });

  test("extraCount counts only access beyond the role", () => {
    const user = { extraGrants: [{ module: "sales", submodule: "bookings", actions: ["view", "edit"] }] };
    expect(extraCount(user, SALES, RULES)).toBe(1);
    expect(extraCount(user, { name: "Super Admin", isSuperAdmin: true }, RULES)).toBe(0);
    expect(extraCount({}, SALES, RULES)).toBe(0);
  });
});

describe("changes", () => {
  test("are counted per panel section", () => {
    const saved = roleMap(SALES, RULES);
    let draft = toggle(saved, RULES, "sales", "bookings", "edit");
    draft = toggle(draft, RULES, "o2d", "orders", "create");
    draft = toggle(draft, RULES, "administration", "roles", "view");
    expect(changesBySection(REGISTRY, draft, saved)).toEqual({ customer: 1, employee: 1, both: 1 });
    expect(changesBySection(REGISTRY, saved, saved)).toEqual({});
  });
});
