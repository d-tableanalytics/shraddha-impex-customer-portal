/**
 * Granting and revoking DURING an active session.
 *
 *   node tests/manual/live-access-propagation.mjs
 *
 * Prints only; not part of `npm test`, because what it demonstrates is a
 * timing property of the running system rather than a pass/fail rule.
 *
 * Two things have to be true and are easy to assume rather than check:
 *
 *   1. The SERVER enforces the new access on the very next request. It does,
 *      because `resolveUserPermissions` reads a cache that `startRoleSync()`
 *      refreshes every ROLE_SYNC_INTERVAL_MS (5s by default) and that
 *      `loadRoles()` refreshes immediately after any save.
 *   2. The BROWSER finds out. It does, because the access FINGERPRINT changes:
 *      `GET /auth/access-version` hashes the resolved permissions, grants and
 *      menu, and frontend services/accessSync.js polls it every 30s, on tab
 *      focus, and 300ms after any 403.
 *
 * So the fingerprints printed below must all differ. If a grant change ever
 * leaves the fingerprint alone, the server will be enforcing something the
 * screen has no way to learn about.
 */
import { startTestMongo, stopTestMongo, syncIndexes, clearCollections } from '../helpers/mongo.js';
import Role from '../../models/Role.js';
import User from '../../models/User.js';
import { loadRoles, can, resolveUserPermissions } from '../../utils/roleResolver.js';
import { accessVersionOf } from '../../modules/auth/auth.controller.js';

await startTestMongo();
await syncIndexes(Role, User);
await clearCollections();

await Role.create({ name: 'Super Admin', isSuperAdmin: true, isSystem: true, grants: [], permissions: [] });
const role = await Role.create({
  name: 'Live Test', grants: [{ module: 'customer_portal', submodule: 'booking_history', actions: ['view'] }],
});
await loadRoles();
const user = { _id: 'u1', role: 'Live Test', status: 'Active' };

const show = (label) => console.log(
  label.padEnd(26),
  'view:', String(can(user, 'customer_portal', 'booking_history', 'view')).padEnd(5),
  'edit:', String(can(user, 'customer_portal', 'booking_history', 'edit')).padEnd(5),
  'keys:', JSON.stringify(resolveUserPermissions(user)),
  'fingerprint:', accessVersionOf(user),
);

show('view only');
await Role.updateOne({ _id: role._id }, { $set: { grants: [{ module: 'customer_portal', submodule: 'booking_history', actions: ['view', 'edit'] }] } });
await loadRoles();
show('after granting edit');
await Role.updateOne({ _id: role._id }, { $set: { grants: [] } });
await loadRoles();
show('after revoking all');
await stopTestMongo();
