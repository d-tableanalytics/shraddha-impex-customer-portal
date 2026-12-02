/**
 * WHOSE RECORDS MAY THIS ACCOUNT READ?
 *
 * ---------------------------------------------------------------------------
 * THE DEFECT THIS FIXES
 * ---------------------------------------------------------------------------
 *
 * Granting a role "View" on a module let it through the route guard and then
 * handed it an EMPTY SCREEN. Not a 403 — a 200 with no rows, no counts and
 * every dashboard tile reading zero.
 *
 * The cause is that two different questions were being answered by two
 * different predicates:
 *
 *     may you open this screen?      the matrix  (authorize / authorizeModule)
 *     whose rows do you then get?    isSuperAdmin(user)   <-- the wildcard ONLY
 *
 * `isSuperAdmin` is true for an account holding '*'. It is false for Sales, for
 * Inventory Manager, for Management, and for every role a Super Admin invents.
 * So the ownership fence below it — `{ user: req.user._id }`, the fence that
 * exists to stop one CUSTOMER reading another customer's bookings — was being
 * applied to STAFF, who own no bookings at all. The result is the reported bug:
 *
 *     GET /dashboard/stats   view_dashboard ticked -> every KPI zero
 *     GET /orders            view_orders ticked    -> no bookings
 *     GET /reservations/pending                    -> no indents
 *
 * The permission was never the problem. The ownership fence was.
 *
 * ---------------------------------------------------------------------------
 * THE RULE
 * ---------------------------------------------------------------------------
 *
 * `seesAllRecords(user)` answers the ownership question and NOTHING else:
 *
 *   - an unrestricted account ('*')                        -> every record
 *   - an account whose role this system knows and which is
 *     NOT fenced into the Customer Portal (internal staff)  -> every record
 *   - anybody else — a Customer, a `portalOnly` role, an
 *     absent/blank/unknown role                             -> their own only
 *
 * It is exactly the shape of the test `utils/brandAccess.js` already settled on
 * for the identical Product Catalogue defect, and for the same reason: a staff
 * account was never scoped to a customer, so reading it as "scoped to itself"
 * is what blinds the screen. `isInternalRoleName` is itself fail-closed on an
 * unknown role, so a malformed account gets the customer fence rather than
 * being widened to everything.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS IS NOT
 * ---------------------------------------------------------------------------
 *
 * IT GRANTS NO PERMISSION. Every caller has already been through a route guard
 * that asked the matrix whether this account may read this module at all; a
 * staff account with no `view_orders` and no `view_all_bookings` never reaches
 * a line that calls this. All this decides is which rows come back to somebody
 * who is already authorised to be looking — which is what "View all data within
 * their authorized data scope" means.
 *
 * IT IS NOT AN AUTHORISATION TEST, SO DO NOT USE IT AS ONE. "May this person
 * act on another customer's booking" is `hasPermission(user, MANAGE_ORDERS)`,
 * "may they work the desk" is VIEW_ALL_BOOKINGS, and both stay exactly as they
 * were. Widening a WRITE with this predicate would hand every internal role the
 * sales desk's authority, which is the opposite of what the matrix is for.
 *
 * IT DOES NOT CROSS A BRAND OR A PORTAL. `brandFilter(user)` still applies on
 * top wherever it applied before, and the portal/domain fences in
 * `roleResolver.js` are untouched.
 */

import { isSuperAdmin } from '../middlewares/rbac.js';
import { isInternalRoleName, assignableRoleNames, resolveRolePermissions } from './roleResolver.js';

/**
 * True when this account reads the whole business's records rather than only
 * the ones it owns.
 *
 * @param {Object} user  `req.user`
 * @returns {boolean}
 */
export const seesAllRecords = (user) => isSuperAdmin(user) || isInternalRoleName(user?.role);

/**
 * True when this account is confined to records it owns — a customer.
 * The negation, named, because most call sites read better asking it that way.
 */
export const isOwnRecordsOnly = (user) => !seesAllRecords(user);

/**
 * Mongo filter fragment confining a collection to the caller's own records,
 * or `{}` for an account that reads everything.
 *
 * `field` is the collection's owner column: `user` on Order, `customerId` on
 * Reservation, `requestedBy` on ExportJob. Passing it explicitly rather than
 * guessing keeps this honest — a collection whose owner column is misnamed
 * would otherwise silently return everything.
 *
 *     const filter = { status: 'Pending', ...ownRecordsFilter(req.user, 'customerId') };
 */
export const ownRecordsFilter = (user, field = 'user') =>
  seesAllRecords(user) ? {} : { [field]: user?._id ?? null };

/**
 * The role NAMES whose permission set satisfies any of `keys`.
 *
 * For the places that have to find the PEOPLE who hold a capability rather than
 * ask whether one person does — a notification fan-out, a mail recipient list.
 * Those used to be written `User.find({ role: 'Admin' })`, a hardcoded role name
 * that skips Super Admin, skips Sales and skips every role a Super Admin
 * invents, so the matrix could not change who gets told.
 *
 * Resolved through the role cache, so it answers for custom roles and picks up
 * a grant change within the sync interval. The wildcard satisfies everything,
 * as always.
 *
 * Returns NAMES, not users, so the caller can put them straight into one
 * indexed `{ role: { $in: names } }` query instead of resolving every account.
 *
 * @param {string[]} keys  flat permission keys; ANY is enough
 * @returns {string[]}
 */
export const roleNamesHolding = (keys = []) => {
  const wanted = (Array.isArray(keys) ? keys : [keys]).filter(Boolean);
  if (!wanted.length) return [];
  return assignableRoleNames().filter((name) => {
    const perms = resolveRolePermissions(name);
    return perms.includes('*') || wanted.some((key) => perms.includes(key));
  });
};

export default { seesAllRecords, isOwnRecordsOnly, ownRecordsFilter, roleNamesHolding };
