/**
 * migrate-user-permissions.js
 * -----------------------------------------------------------------------------
 * Move every account to PER-USER permissions (accessMode 'user'), each keeping
 * exactly the access it has today.
 *
 *   node scripts/migrate-user-permissions.js            # DRY RUN — reports, writes nothing
 *   node scripts/migrate-user-permissions.js --apply    # write
 *
 * Identical in both repositories (one shared database: run it from ONE of them).
 *
 * Without this, nothing breaks: an account that was never saved on the User
 * Permissions screen keeps the old answer (its role + extraGrants), and moves to
 * per-user mode the first time an admin saves its permissions. Running it makes
 * the role a job title for EVERY account at once, so a later change to a role
 * no longer changes anyone's access.
 *
 * For each account still on its role (live and suspended/archived), the cells it
 * holds now - role cells plus extraGrants - become its userGrants, under the
 * same rules a save uses (utils/userPermissions.js). Full-access roles (Super
 * Admin / Admin) are skipped: they stay unrestricted. An account whose access
 * would differ in any way after the move is NOT written and is listed instead.
 */

import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const { connectDatabase } = await import('../config/database.js');
const { default: User } = await import('../models/User.js');
const { default: ArchivedUser } = await import('../models/ArchivedUser.js');
const { loadRoles, resolveRolePermissions, resolveUserPermissions } = await import('../utils/roleResolver.js');
const { currentUserAccessBasis } = await import('../utils/userPermissions.js');
const { normaliseRoleSave } = await import('../utils/portalGrants.js');

const apply = process.argv.includes('--apply');

await connectDatabase();
await loadRoles();

console.log(apply ? '\nAPPLYING per-user permissions\n' : '\nDRY RUN — nothing will be written (pass --apply to write)\n');

const same = (a, b) => a.length === b.length && [...a].sort().every((k, i) => k === [...b].sort()[i]);
const totals = { moved: 0, already: 0, fullAccess: 0, differs: 0 };

for (const [Model, label] of [[User, 'live'], [ArchivedUser, 'suspended']]) {
  const docs = await Model.find({ accessMode: { $ne: 'user' } }).lean();
  for (const doc of docs) {
    if (resolveRolePermissions(doc.role).includes('*')) { totals.fullAccess += 1; continue; }
    const basis = currentUserAccessBasis(doc);
    const next = normaliseRoleSave({ ...basis, incomingGrants: basis.storedGrants }, null);
    const after = { ...doc, accessMode: 'user', userGrants: next.grants, userPermissions: next.permissions };
    const before = resolveUserPermissions(doc);
    if (!same(before, resolveUserPermissions(after))) {
      totals.differs += 1;
      console.log(`  SKIPPED  ${doc.email} (${label}, ${doc.role}): access would change — save it on the User Permissions screen instead`);
      continue;
    }
    totals.moved += 1;
    console.log(`  ${apply ? 'moved  ' : 'would move'}  ${doc.email} (${label}, ${doc.role}): ${next.grants.length} cells, ${next.permissions.length} flat keys`);
    if (apply) {
      await Model.updateOne({ _id: doc._id }, { $set: { accessMode: 'user', userGrants: next.grants, userPermissions: next.permissions } });
    }
  }
}
totals.already = await User.countDocuments({ accessMode: 'user' }) + await ArchivedUser.countDocuments({ accessMode: 'user' });

console.log(`\n${apply ? 'Moved' : 'Would move'}: ${totals.moved} · full-access (left on role): ${totals.fullAccess} · skipped (would change): ${totals.differs} · already per-user: ${totals.already}`);
await mongoose.disconnect();
