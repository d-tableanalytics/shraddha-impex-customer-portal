/**
 * "View only" means view only — proved against every route, not reviewed.
 *
 *   node scripts/verify-view-only.js
 *
 * ---------------------------------------------------------------------------
 * WHAT IT CHECKS, AND WHY A SCRIPT
 * ---------------------------------------------------------------------------
 *
 * The permission matrix promises two things about a View tick, and both are
 * claims about EVERY cell and EVERY route, which is not something a diff review
 * can keep true:
 *
 *   1. A View tick authorises NO WRITE. The defect this exists to catch is not
 *      hypothetical: eight sub-modules used to spell their View cell with the
 *      key that also authorises writing them — ticking View on Product Details
 *      granted `manage_inventory_master`, ticking it on Customer Management
 *      granted `manage_users` — because `compileGrants` hands out EVERY key on
 *      a ticked cell. "View only" was not expressible for those screens, and
 *      unticking Edit revoked nothing while View stayed ticked.
 *
 *   2. A View tick on a SCREEN authorises at least one read. The mirror-image
 *      failure, and the one users actually report: the module opens, the table
 *      is empty, and nothing says why.
 *
 * It also reports, without failing, the cells where two WRITE actions still
 * share one key — so ticking Edit also grants Create. That is a real gap and a
 * known one; see the list at the bottom of the output and `legacyView` in
 * config/moduleRegistry.js for the mechanism that closes it without a data
 * migration.
 *
 * ---------------------------------------------------------------------------
 * HOW IT DECIDES
 * ---------------------------------------------------------------------------
 *
 * For each cell it builds the permission set a role save would actually store
 * and resolve — `compileGrants([{ module, submodule, actions: ['view'] }])` —
 * and asks every route in `modules/` and `routes/` whether that set gets in.
 * Nothing is mocked and no answer is restated: route guards are read from the
 * source, and cells are resolved through the real registry.
 *
 * Exit code is 1 when a View tick authorises a write, or when a SCREEN's View
 * authorises no read.
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PERMISSIONS } from '../config/permissions.js';
import {
  MODULES, compileGrants, keysAdmitting, keysAdmittingOn, availableActions, servesPortal,
} from '../config/moduleRegistry.js';
import { currentPortal } from '../config/portal.js';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const WRITE_ACTIONS = ['create', 'edit', 'delete', 'approve'];

/**
 * Write-METHOD routes that a View grant may legitimately reach, each with the
 * reason. An allowlist rather than a silent skip: an exception nobody can see
 * is an exception nobody re-examines.
 */
const ALLOWED_WRITES = new Map([
  ['POST /items/lookup', 'a bulk SKU LOOKUP — a read that takes a body because the list of codes is too long for a query string'],
  ['POST /alerts/notifications/read', "marks the CALLER'S OWN alert notifications read; authorised by identity, like /auth/me"],
  ['POST /notifications/read', "marks the CALLER'S OWN notifications read; authorised by identity"],
  // Email Settings: renders a DRAFT template with sample data and returns it.
  // Nothing is stored or sent (send-test is a separate route needing Edit).
  ['POST /templates/:key/preview', 'renders an email template draft for preview; stores and sends nothing'],
  // MSIL picklist access: a customer asks for access on THEIR OWN booking.
  // The handler answers 404 to staff and to anyone who does not own the
  // booking (requestPicklistAccess in modules/orders/order.controller.js),
  // so it is authorised by ownership, not by a write grant.
  ['POST /booking/:orderId/picklist-access/request', "a customer requests picklist access on the CALLER'S OWN booking; owner-only, checked in the handler"],
  // The user routes admit on entry and then check the matrix cell for the
  // ACTION against the TARGET account's role, which no route guard can express
  // (`denyIfOutOfScope` in modules/users/user.controller.js). The HTTP tests in
  // tests/permission-view-scope.test.js prove each of these answers 403 to a
  // View-only grant.
  ['POST /', 'user administration: per-target cell check in denyIfOutOfScope()'],
  ['PATCH /:id', 'user administration: per-target cell check in denyIfOutOfScope()'],
  ['PUT /:id/roles', 'user administration: per-target cell check in denyIfOutOfScope()'],
  ['PUT /:id/password', 'user administration: per-target cell check in denyIfOutOfScope()'],
  ['PUT /:id/access', 'user administration: per-target cell check in denyIfOutOfScope()'],
  ['PUT /:id/permissions', 'user administration: per-target cell check in denyIfOutOfScope()'],
]);

/**
 * Screens with no data endpoint of their own, each with the reason.
 *
 * "View authorises no read" is the right alarm for a LIST screen and the wrong
 * one for a form, a landing page or a static page - those read nothing, or read
 * something another cell already governs. Named rather than inferred, so a
 * screen that loses its endpoint by accident is still caught.
 */
const NO_READ_OF_ITS_OWN = new Map([
  ['customer_portal.create_booking', 'a FORM; the catalogue it reads is customer_portal.catalogue (view_catalogue)'],
  ['customer_portal.bulk_upload', 'a FORM; it uploads a sheet and reads the catalogue, as above'],
  ['customer_portal.profile', "the caller's own profile, served by /auth/me - identity, not permission"],
  ['customer_portal.support', 'a static help page with no API behind it'],
  ['administration.overview', 'a landing page; every figure on it belongs to the screens it links to'],
]);

// ── Reading the routes ─────────────────────────────────────────────────────

/** The balanced argument text of a call whose `(` is at `open`. */
const callArgs = (src, open) => {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '(') depth += 1;
    else if (src[i] === ')') {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  return src.slice(open + 1);
};

const routeFiles = (dir, out = []) => {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) routeFiles(full, out);
    else if (entry.endsWith('.routes.js')) out.push(full);
  }
  return out;
};

/** `PERMISSIONS.FOO` and bare string literals, from a guard's argument text. */
const argKeys = (args) => {
  const out = [];
  for (const m of args.matchAll(/['"`]([^'"`]+)['"`]/g)) out.push(m[1]);
  for (const m of args.matchAll(/\bPERMISSIONS\.([A-Z][A-Z0-9_]*)\b/g)) {
    if (PERMISSIONS[m[1]]) out.push(PERMISSIONS[m[1]]);
  }
  return out;
};

const FACTORIES = ['authorize', 'authorizeModule'];

const guardsIn = (text, alias) => {
  const out = [];
  for (const factory of FACTORIES) {
    const re = new RegExp(`\\b${factory}\\s*\\(`, 'g');
    let m;
    while ((m = re.exec(text))) {
      out.push({ kind: factory, args: argKeys(callArgs(text, m.index + m[0].length - 1)) });
    }
  }
  for (const [name, guard] of alias) {
    if (new RegExp(`\\b${name}\\b`).test(text)) out.push(guard);
  }
  return out;
};

function readRoutes() {
  const all = [];
  for (const file of [...routeFiles(join(ROOT, 'modules')), ...routeFiles(join(ROOT, 'routes'))]) {
    const src = readFileSync(file, 'utf8');
    const rel = relative(ROOT, file).split('\\').join('/');

    // `const canEdit = authorizeModule(...)`
    const alias = new Map();
    for (const factory of FACTORIES) {
      const re = new RegExp(`const\\s+([A-Za-z0-9_$]+)\\s*=\\s*${factory}\\s*\\(`, 'g');
      let m;
      while ((m = re.exec(src))) {
        alias.set(m[1], { kind: factory, args: argKeys(callArgs(src, m.index + m[0].length - 1)) });
      }
    }

    // `router.use(...)` applies to everything registered after it.
    const uses = [];
    for (const m of src.matchAll(/router\.use\s*\(/g)) {
      const guards = guardsIn(callArgs(src, m.index + m[0].length - 1), alias);
      if (guards.length) uses.push({ at: m.index, guards });
    }

    const add = (method, path, args, at) => {
      const guards = guardsIn(args, alias);
      for (const u of uses) if (u.at < at) guards.push(...u.guards);
      all.push({ file: rel, method: method.toUpperCase(), path, guards });
    };

    // router.get('/x', ...)
    for (const m of src.matchAll(/router\.(get|post|put|patch|delete|head)\s*\(/g)) {
      const args = callArgs(src, m.index + m[0].length - 1);
      const path = (args.match(/^\s*(['"`])([^'"`]*)\1/) || [])[2] ?? '?';
      add(m[1], path, args, m.index);
    }

    // router.route('/x').get(...).post(...) — a second spelling that a
    // get/post-only scan misses entirely, which is how a whole screen's list
    // endpoint can look unguarded (or unreachable) when it is neither.
    for (const m of src.matchAll(/router\.route\s*\(/g)) {
      const pathArgs = callArgs(src, m.index + m[0].length - 1);
      const path = (pathArgs.match(/^\s*(['"`])([^'"`]*)\1/) || [])[2] ?? '?';
      let i = src.indexOf(')', m.index) + 1;
      // Walk the chained `.get(...)` / `.post(...)` calls.
      for (;;) {
        const rest = src.slice(i);
        const chain = rest.match(/^\s*\.\s*(get|post|put|patch|delete|head)\s*\(/);
        if (!chain) break;
        const open = i + chain[0].length - 1;
        add(chain[1], path, callArgs(src, open), m.index);
        i = open + callArgs(src, open).length + 2;
      }
    }
  }
  return all;
}

const ROUTES = readRoutes();

/** Does this permission set pass the route's guards? (AND across, OR within.) */
const passes = (held, route) => {
  const groups = route.guards.filter((g) => FACTORIES.includes(g.kind));
  if (!groups.length) return false;
  return groups.every((g) => {
    if (g.kind === 'authorize') return g.args.some((k) => held.has(k));
    const keys = keysAdmitting(g.args[0], g.args[1], g.args[2]) || [];
    return keys.length > 0 && keys.some((k) => held.has(k));
  });
};

// ── The checks ─────────────────────────────────────────────────────────────

/**
 * The audit, importable so a real test can assert on it under `npm test`
 * instead of this only running when somebody remembers the command.
 */
export function auditViewOnly() {
const failures = [];
const notes = [];
const sharedWrites = [];

const PORTAL = currentPortal();

for (const mod of MODULES) {
  // Only what THIS deployment serves: the Employee Portal's modules have no
  // routes in this repository, and "no read route" would be true and useless.
  if (!servesPortal(mod, PORTAL)) continue;
  for (const sub of mod.submodules || []) {
    if (!servesPortal({ portals: sub.portals ?? mod.portals }, PORTAL)) continue;
    if (!sub.actions?.view?.length) continue;
    const cell = `${mod.key}.${sub.key}`;
    const held = compileGrants([{ module: mod.key, submodule: sub.key, actions: ['view'] }]);

    // 1a. A View tick must satisfy no WRITE cell anywhere in the registry.
    for (const m2 of MODULES) {
      for (const s2 of m2.submodules || []) {
        for (const action of WRITE_ACTIONS) {
          const keys = keysAdmittingOn(s2, action);
          if (keys.length && keys.some((k) => held.has(k))) {
            failures.push(`${cell}:view satisfies the write cell ${m2.key}.${s2.key}:${action}`);
          }
        }
      }
    }

    // 1b. ...and must authorise no write ROUTE.
    for (const route of ROUTES) {
      if (!WRITE_METHODS.has(route.method) || !passes(held, route)) continue;
      const id = `${route.method} ${route.path}`;
      if (ALLOWED_WRITES.has(id)) {
        notes.push(`${cell}:view reaches ${id} — ${ALLOWED_WRITES.get(id)}`);
        continue;
      }
      failures.push(`${cell}:view authorises ${id} (${route.file})`);
    }

    // 2. A View tick on a SCREEN must authorise at least one read.
    if (sub.path && !NO_READ_OF_ITS_OWN.has(cell)) {
      const reads = ROUTES.filter((r) => !WRITE_METHODS.has(r.method) && passes(held, r));
      if (!reads.length) failures.push(`${cell}:view (${sub.path}) authorises no read route — the screen would open empty`);
    } else if (NO_READ_OF_ITS_OWN.has(cell)) {
      notes.push(`${cell} has no read of its own — ${NO_READ_OF_ITS_OWN.get(cell)}`);
    }

    // 3. Reported, not failed: two write actions sharing one key.
    for (const a of WRITE_ACTIONS) {
      for (const b of WRITE_ACTIONS) {
        if (a >= b) continue;
        const ka = sub.actions?.[a] ?? [];
        const kb = sub.actions?.[b] ?? [];
        if (ka.length && kb.length && ka.some((k) => kb.includes(k))) {
          sharedWrites.push(`${cell}: ${a} and ${b} share ${ka.filter((k) => kb.includes(k)).join(', ')}`);
        }
      }
    }
  }
}

const cells = MODULES.filter((m) => servesPortal(m, PORTAL))
  .flatMap((m) => (m.submodules || [])
    .filter((s) => servesPortal({ portals: s.portals ?? m.portals }, PORTAL))
    .filter((s) => availableActions(s).length));

  return { failures, notes, sharedWrites, cells, routes: ROUTES, portal: PORTAL };
}

const { failures, notes, sharedWrites, cells, portal: PORTAL } = auditViewOnly();

// CLI entry point only - importing this module for `auditViewOnly` must not
// also print the report and call process.exit.
if (fileURLToPath(import.meta.url) === process.argv[1]) {
console.log('\n============================================================');
console.log(' View-only verification');
console.log('============================================================');
console.log(`  ${cells.length} cells, ${ROUTES.length} routes read from source\n`);

if (notes.length) {
  console.log(`ALLOWED (${new Set(notes.map((n) => n.split(' — ')[1])).size} reasons, ${notes.length} occurrences)`);
  for (const reason of new Set(notes.map((n) => n.split(' — ')[1]))) console.log(`  · ${reason}`);
  console.log('');
}

console.log(`SHARED WRITE KEYS — ticking one of these also grants the other (${sharedWrites.length})`);
if (!sharedWrites.length) console.log('  none');
for (const w of sharedWrites) console.log(`  ! ${w}`);

console.log(`\nFAILURES (${failures.length})`);
if (!failures.length) console.log('  none');
for (const f of failures) console.log(`  ✗ ${f}`);

console.log('\n============================================================');
if (failures.length) {
  console.log(` FAIL — ${failures.length} problem(s)`);
  console.log('============================================================\n');
  process.exit(1);
}
console.log(' PASS — every View tick is read-only, and every View screen can read');
console.log('============================================================\n');
}
