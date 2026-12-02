import { describe, test, expect } from "vitest";

/**
 * Two hand-kept copies of backend config, held to the backend by test so they
 * cannot drift silently again (audit F11): the role fallback, and the cell keys
 * ModuleRoute falls back to when the server sends no grants.
 */

import { BASELINE_ROLE_PERMISSIONS } from "../../../backend/config/permissions.js";
import { MODULES, servesPortal, availableActions, keysAdmittingOn } from "../../../backend/config/moduleRegistry.js";
import { FALLBACK_ROLE_PERMISSIONS, SYSTEM_ROLE_NAMES, PERMISSIONS } from "./permissions";
import { CELL_KEYS } from "./cellKeys";

const sorted = (list) => [...new Set(list)].sort();

describe("FALLBACK_ROLE_PERMISSIONS mirrors backend BASELINE_ROLE_PERMISSIONS", () => {
  test("same roles, including HR, Billing, Accounts and Billing Head", () => {
    expect(sorted(SYSTEM_ROLE_NAMES)).toEqual(sorted(Object.keys(BASELINE_ROLE_PERMISSIONS)));
    for (const role of ["HR", "Billing", "Accounts", "Billing Head"]) expect(SYSTEM_ROLE_NAMES).toContain(role);
  });

  test.each(Object.keys(BASELINE_ROLE_PERMISSIONS))("%s holds the same keys", (role) => {
    expect(sorted(FALLBACK_ROLE_PERMISSIONS[role])).toEqual(sorted(BASELINE_ROLE_PERMISSIONS[role]));
  });

  test("every key the fallback names exists in PERMISSIONS", () => {
    const known = new Set([...Object.values(PERMISSIONS), "*"]);
    const unknown = Object.values(FALLBACK_ROLE_PERMISSIONS).flat().filter((k) => !known.has(k));
    expect(unknown).toEqual([]);
  });
});

describe("CELL_KEYS mirrors the customer-portal cells of moduleRegistry.js", () => {
  test("same cells, same actions, same ADMITTING keys", () => {
    const expected = {};
    for (const m of MODULES) {
      if (!servesPortal(m, "customer")) continue;
      for (const s of m.submodules) {
        if (!servesPortal(s, "customer")) continue;
        // `keysAdmittingOn`, so a cell's `legacy<Action>` keys are included -
        // this map answers "may this user in", not "what does a tick grant".
        const actions = {};
        for (const a of availableActions(s)) actions[a] = keysAdmittingOn(s, a);
        expected[`${m.key}.${s.key}`] = actions;
      }
    }
    expect(CELL_KEYS).toEqual(expected);
  });

  test("no View cell admits through a key that also backs a write", () => {
    // The defect this whole split exists to close: ticking View must never
    // hand out a key a write route accepts. Asked of what a tick GRANTS.
    const writeKeys = new Set();
    for (const m of MODULES) {
      for (const s of m.submodules) {
        for (const a of ["create", "edit", "delete", "approve"]) {
          for (const k of s.actions?.[a] ?? []) writeKeys.add(k);
        }
      }
    }
    const offenders = [];
    for (const m of MODULES) {
      for (const s of m.submodules) {
        for (const k of s.actions?.view ?? []) {
          if (writeKeys.has(k)) offenders.push(`${m.key}.${s.key}:view -> ${k}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
