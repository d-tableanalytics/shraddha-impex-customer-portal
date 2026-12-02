import { validateGrants, compileGrants } from '../config/moduleRegistry.js';
import { isHrmsRoleKey } from '../shared/permissions/constants.js';
import { normaliseRoleSave, hrmsRoleGrants } from './portalGrants.js';
import { getCachedRole, resolveRolePermissions, resolveUserPermissions } from './roleResolver.js';

/**
 * PER-USER PERMISSIONS - the save behind the User Permissions screen.
 *
 * Identical in both repositories. The controllers do their own scope checks
 * (who may edit which account) and then call `planUserPermissions`, which
 * decides what to store:
 *
 *   accessMode       'user' - from now on the account's own ticks are its whole
 *                    access (utils/roleResolver.js resolveUserPermissions).
 *   userGrants       every ticked cell, both panels (`scope: 'all'`), under the
 *                    same rules a role save uses (utils/portalGrants.js):
 *                    derived ticks keep their stored value, a narrowed tick is
 *                    stored as its one flat key.
 *   userPermissions  those narrowed keys, plus the flat keys the matrix cannot
 *                    express (HRMS tiers and the like) that the account already
 *                    held - so switching an account to per-user mode never takes
 *                    away something the screen could not show.
 *
 * The first save of an account still on its role starts from what that role
 * (plus its extraGrants) gives, so nothing it holds today is lost by accident.
 */

const plain = (list = []) => (list || []).map((g) => (g?.toObject ? g.toObject() : g))
  .filter((g) => g?.module && g?.submodule)
  .map((g) => ({ module: g.module, submodule: g.submodule, actions: [...(g.actions || [])] }));

/** What the account holds now, as the stored cells + flat keys a save starts from. */
export const currentUserAccessBasis = (target) => {
  if (target?.accessMode === 'user') {
    return { storedGrants: plain(target.userGrants), storedPermissions: [...(target.userPermissions || [])] };
  }
  const role = getCachedRole(target?.role);
  return {
    // ...and the HRMS roles the employee record gave it, as the cells that imply them.
    storedGrants: [...plain(role?.grants), ...plain(target?.extraGrants), ...hrmsRoleGrants(target?.roles)],
    // The role's flat keys as they resolve (baseline for a role with no row).
    // Keys the matrix expresses are dropped by normaliseRoleSave; the rest stay.
    storedPermissions: resolveRolePermissions(target?.role).filter((k) => k !== '*'),
  };
};

/**
 * @returns {{ status: number, message: string, code?: string }
 *         | { accessMode: 'user', userGrants: Array, userPermissions: string[], before: object }}
 */
export const planUserPermissions = ({ actor, target, incomingGrants }) => {
  const { grants: validated, error } = validateGrants(incomingGrants || []);
  if (error) return { status: 400, message: error };

  // A full-access role is unrestricted whatever is stored on the account, so a
  // per-user list would be a promise the server does not keep.
  if (resolveRolePermissions(target.role).includes('*')) {
    return {
      status: 400,
      message: `${target.role} is a full-access role: this account has every permission in both panels. Change its role to limit it.`,
      code: 'FULL_ACCESS_ROLE',
    };
  }

  const basis = currentUserAccessBasis(target);
  const next = normaliseRoleSave({ ...basis, incomingGrants: validated }, null);

  const hrmsKeys = [...compileGrants(next.grants), ...next.permissions].filter((key) => isHrmsRoleKey(String(key)));
  const heldHrms = new Set(basis.storedPermissions.filter((key) => isHrmsRoleKey(String(key))));
  const newHrms = hrmsKeys.filter((key) => !heldHrms.has(key));
  if (newHrms.length) {
    return {
      status: 400,
      message: `Permissions cannot carry HRMS roles (${newHrms.join(', ')}). HRMS roles are granted through the employee record.`,
      code: 'HRMS_ROLE_NOT_GRANTABLE_HERE',
    };
  }

  // You cannot grant what you do not hold. Keys the account already had are
  // not "granted" by this save, so only new ones are compared.
  const actorPermissions = resolveUserPermissions(actor);
  if (!actorPermissions.includes('*')) {
    const already = new Set(resolveUserPermissions(target));
    const beyond = [...new Set([...compileGrants(next.grants), ...next.permissions])]
      .filter((key) => !already.has(key) && !actorPermissions.includes(key));
    if (beyond.length) {
      return { status: 403, message: `You cannot grant access you do not hold yourself: ${beyond.join(', ')}` };
    }
  }

  return {
    accessMode: 'user',
    userGrants: next.grants,
    userPermissions: next.permissions,
    before: {
      accessMode: target.accessMode || 'role',
      role: target.role,
      permissions: resolveUserPermissions(target),
    },
  };
};

export default { currentUserAccessBasis, planUserPermissions };
