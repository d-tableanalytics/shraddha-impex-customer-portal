import User from '../../models/User.js';
import { mergeBrandAccess } from '../../utils/brandRegistry.js';
import ArchivedUser from '../../models/ArchivedUser.js';
import {
  ACCOUNT_STATUS,
  isAccountActive,
  enforceDeactivation,
} from '../../utils/accountStatus.js';
import { hasPermission, PERMISSIONS } from '../../middlewares/rbac.js';
import { RoleAssignmentError } from '../../shared/permissions/assignment.js';
import { isHrmsRoleKey } from '../../shared/permissions/constants.js';
// AD-4, asked of the LIVE role model rather than the literal name 'Customer'.
import { assertHrmsRolesAssignable } from '../../utils/hrmsRoleGuard.js';
import { hashPassword } from '../../utils/password.js';
import { assignRoleProblem, actOnAccountProblem, deactivateProblem, sendProblem } from '../../utils/accessGuard.js';
import { recordAudit } from '../../utils/auditLog.js';
import {
  assignableRoleNames,
  resolveUserPermissions,
  grantsForUser,
  can,
} from '../../utils/roleResolver.js';
import { validateGrants, compileGrants } from '../../config/moduleRegistry.js';
import { mergeServedGrants, normaliseExtraGrants, portalForScope } from '../../utils/portalGrants.js';
import { planUserPermissions } from '../../utils/userPermissions.js';
import { containsMatch } from '../../utils/searchQuery.js';
import { MOQ_MODES, normaliseMoqMode, moqConfigFor, isMsilCustomer } from '../../utils/moq.js';

/**
 * Roles an admin may assign.
 *
 * Asked of the role resolver rather than read off a schema enum, because the
 * set is no longer fixed: a Super Admin can create roles, and one that cannot
 * be assigned to anybody is not a role. The resolver answers with the built-in
 * names plus every role that actually exists, and the User model validates
 * against the same function - so the check here and the check at save time
 * cannot disagree.
 *
 * A FUNCTION, not a constant. The old version was evaluated once at import; a
 * role created five minutes into the process's life would have been rejected
 * as unknown until the next restart.
 */
const assignableRoles = () => assignableRoleNames();

/**
 * Customer master details — captured at creation, never editable afterwards.
 *
 * These identify the legal entity we trade with. A GST or shop number changing
 * on a live account means it is a different customer, and rewriting it in place
 * would leave every past booking attributed to a record that no longer matches
 * what was agreed.
 *
 * Kept out of ALLOWED_UPDATES *and* rejected explicitly below. Silently
 * dropping them would be worse than refusing: the caller would be told the save
 * succeeded while the value they sent was thrown away.
 */
export const CUSTOMER_MASTER_FIELDS = [
  'customerName', 'phone', 'location', 'shopNumber', 'vendorNumber', 'gstNumber',
];

/**
 * Addresses, which are editable — deliberately NOT part of the master set above.
 *
 * `CUSTOMER_MASTER_FIELDS` identify the legal entity we trade with, and the
 * intent is that they do not change on a live account. An address is the
 * opposite: a customer moving warehouse is ordinary, and refusing the edit would
 * mean deleting and recreating the account to record it.
 *
 * Changing them does not rewrite history. Every booking snapshots the addresses
 * onto its own Order rows at creation, so a picklist already issued keeps the
 * address it was picked against — see models/User.js.
 *
 * Optional on creation: an account can be made before its addresses are known,
 * and the picklist degrades to the customer's `location` until they are filled
 * in. That is why they are absent from the required-fields loop below.
 */
export const CUSTOMER_ADDRESS_FIELDS = ['shippingAddress', 'billingAddress'];

/**
 * ── THE MOQ CONFIGURATION A WRITE SHOULD STORE ──────────────────────────────
 *
 * Takes what the admin submitted plus the account type the write is landing on,
 * and answers with the fields to persist — or a refusal.
 *
 * THREE RULES, AND ONE OF THEM IS STRUCTURAL.
 *
 * 1. MSIL IS EXEMPT BY WHAT IT IS. An MSIL account is always stored as
 *    NOT_APPLICABLE with no value, whatever the form sent. The requirement says
 *    an MSIL account is configured as MOQ-exempt automatically, and this is
 *    where "automatically" happens — including when an existing Customer is
 *    switched TO MSIL, which is the case a form-only implementation misses and
 *    which would otherwise leave an APPLICABLE mode sitting on an exempt
 *    account. (utils/moq.js refuses to honour such a row anyway; this keeps the
 *    stored record honest as well as the behaviour.)
 *
 * 2. A VALUE IS MEANINGLESS WITHOUT APPLICABILITY. Moving a customer to MOQ Not
 *    Applicable clears the number rather than keeping it dormant, so coming
 *    back later cannot silently re-apply a figure nobody has looked at since.
 *
 * 3. AN UNRECOGNISED MODE IS A REFUSAL, NOT A DEFAULT. Falling back to
 *    "applicable" on a typo would quietly impose a minimum nobody chose, and
 *    falling back to "not applicable" would quietly remove one.
 *
 * @returns {{ fields: object } | { error: string }}
 */
export const resolveMoqConfig = ({ body, isMsil, existing = null }) => {
  if (isMsil) {
    // Already stamped exempt: write nothing, so an unrelated edit to an MSIL
    // account (a phone number, a status) is not also a MOQ write.
    const settled = existing
      && normaliseMoqMode(existing.moqMode) === MOQ_MODES.NOT_APPLICABLE
      && (existing.moqValue ?? null) === null;
    return { fields: settled ? {} : { moqMode: MOQ_MODES.NOT_APPLICABLE, moqValue: null } };
  }

  const sentMode = 'moqMode' in body;
  const sentValue = 'moqValue' in body;
  if (!sentMode && !sentValue) return { fields: {} };

  // An update that sends only a value keeps the mode the account already has,
  // so "correct the number" does not have to re-state the mode to be safe.
  const mode = sentMode
    ? normaliseMoqMode(body.moqMode)
    : (normaliseMoqMode(existing?.moqMode) ?? MOQ_MODES.APPLICABLE);

  if (!mode) {
    return { error: 'Invalid MOQ configuration. Use "APPLICABLE" or "NOT_APPLICABLE".' };
  }
  if (mode === MOQ_MODES.NOT_APPLICABLE) {
    return { fields: { moqMode: MOQ_MODES.NOT_APPLICABLE, moqValue: null } };
  }

  // Applicable. The value is OPTIONAL: blank means "use the Multiple on each
  // product", which is how MOQ worked before a customer could carry one of
  // their own and remains the ordinary case.
  const raw = sentValue ? body.moqValue : existing?.moqValue;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { fields: { moqMode: MOQ_MODES.APPLICABLE, moqValue: null } };
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    return { error: 'The MOQ value must be a whole number of 1 or more, or left blank to use each product\'s own Multiple.' };
  }
  return { fields: { moqMode: MOQ_MODES.APPLICABLE, moqValue: value } };
};

/**
 * Who this actor is allowed to act on.
 *
 * MANAGE_USERS (Admin) is unrestricted. MANAGE_CUSTOMER_USERS (Sales) may only
 * touch accounts whose role is Customer — reading, creating and editing alike.
 * The check is on the TARGET, because a permission cannot express "only
 * Customers" on its own, and because the obvious attack on a role that can
 * create logins is to create a privileged one.
 */
/**
 * Does this actor SEE internal (non-customer) accounts at all?
 *
 * The Internal User Management View cell. It used to be askable as
 * `hasPermission(actor, MANAGE_USERS)`, because `manage_users` was that cell's
 * View key - and also the key its writes compiled to, so one predicate answered
 * "sees staff" and "may change staff" at once. Those are different questions
 * and the registry now gives them different keys. `manage_users` satisfies this
 * through the cell's `legacyView` list, so nothing reachable today is lost.
 */
const seesInternalAccounts = (actor) => can(actor, 'administration', 'users', 'view');

/** May this actor CHANGE an internal account? The Edit cell, not the View one. */
const canEditInternalAccounts = (actor) => can(actor, 'administration', 'users', 'edit');

const isCustomerAccount = (account) => (account?.role || 'Customer') === 'Customer';

/**
 * AD-4: an account fenced into the customer portal may hold no HRMS role.
 *
 * The portal-role endpoints below can create that violation from the other
 * direction - demoting an employee to a portal-only role while they still hold
 * `hrms_*` keys. `assertHrmsRolesAssignable` is the single rule; this wraps it
 * for the HTTP layer. Responds 409 (a conflicting state) rather than 400, and
 * returns true when it has already answered.
 *
 * It asks the LIVE role model, not the literal name `Customer`: a Super Admin
 * can mark any role they invent as `portalOnly`, and an account on one is as
 * fenced as a Customer is.
 */
const denyIfRoleCombinationInvalid = (res, role, roles) => {
  try {
    assertHrmsRolesAssignable(role, roles ?? []);
    return false;
  } catch (err) {
    if (!(err instanceof RoleAssignmentError)) throw err;
    res.status(409).json({ success: false, message: err.message, code: err.code });
    return true;
  }
};

/**
 * Refuse when the actor may not act on this account. Returns true when it has
 * already answered the request, so callers `if (denied(...)) return;`.
 *
 * Asked of the matrix CELL for the action, not of the screen's view key. The
 * router lets in anyone who may OPEN user administration; which accounts they
 * may create or change is decided here, per target:
 *
 *   a Customer account  administration.customers.<action>  (Sales holds it)
 *   anyone else         administration.users.<action>      (create_users / edit_users)
 *
 * Before this, every write was answered by the view key alone, so a role
 * granted "view Internal User Management" could create and edit staff. The
 * built-in roles resolve the same way as before: Sales holds the customers
 * cells and none of the users cells, and Super Admin / Admin hold everything.
 *
 * Suspending an account is an EDIT here, not a delete: it is reversible (the
 * account is archived and can be reactivated), and Sales suspends customers
 * today. Delete cells gate nothing yet, because nothing deletes an account.
 */
const denyIfOutOfScope = (req, res, target, verb, action = 'edit') => {
  const customer = isCustomerAccount(target);
  if (can(req.user, 'administration', customer ? 'customers' : 'users', action)) return false;
  /*
   * The wording turns on WHICH screen the actor reaches, not on whether they
   * hold `manage_users`. Those were the same question while `manage_users` was
   * Internal User Management's View key; they stopped being the same when View
   * was split off into `view_users`, and asking the old one told a read-only
   * user administrator "you can only create customer accounts" - which is both
   * untrue and the opposite of their actual problem.
   */
  const reachesInternal = seesInternalAccounts(req.user);
  let message;
  if (customer) message = `You do not have permission to ${verb} customer accounts.`;
  else if (reachesInternal) message = `You do not have permission to ${verb} internal accounts.`;
  else message = `You can only ${verb} customer accounts.`;
  res.status(403).json({ success: false, message });
  return true;
};

// Suspended accounts live in `archivedusers`, not `users`. The admin list has to
// show them anyway — otherwise there is no way to bring one back — so both
// collections are merged here and archived rows are flagged for the UI.
const asArchivedRow = (doc) => ({
  ...doc,
  status: 'Suspended',
  archived: true,
});

/**
 * GET /api/v1/users/customers?search=&id=&limit=
 *
 * The customer picker on Create Booking, for a Sales Person or Admin booking
 * on a customer's behalf. Reads the SAME accounts Customer Management manages —
 * there is no second customer list — and returns only what the booking form
 * needs: who they are, and the fields that decide the rules their booking is
 * made under (category for MOQ and MSIL, brand access, the MOQ override).
 *
 * Live Customer accounts only. A suspended account cannot be booked for (see
 * resolveBookingCustomer), so offering it would only produce a refusal. Matched
 * on the Customer Master name, the contact name, the company and the email —
 * the same four fields the Customer Management search box matches.
 *
 * `id` fetches one account by id, for Create Booking re-selecting a customer
 * that was just created from the Add Customer link.
 */
export const searchCustomers = async (req, res, next) => {
  try {
    const term = containsMatch(String(req.query.search || '').trim());
    const id = String(req.query.id || '').trim();
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);

    const query = { role: 'Customer', status: 'Active' };
    if (id) {
      if (!/^[0-9a-fA-F]{24}$/.test(id)) {
        return res.status(200).json({ success: true, data: [] });
      }
      query._id = id;
    } else if (term) {
      query.$or = [{ customerName: term }, { user: term }, { company: term }, { email: term }];
    }

    const customers = await User.find(query)
      .select('user customerName company email customerCategory location phone brandAccess moq showMsilCode '
        // The MOQ configuration, so Create Booking validates a desk booking
        // against the CUSTOMER's rule and not the salesperson's.
        + 'moqMode moqValue '
        // The details a booking carries, so Edit Details can fill them in on selection.
        + 'shopNumber gstNumber shippingAddress billingAddress')
      .sort({ customerName: 1, user: 1, company: 1 })
      .limit(limit)
      .lean();

    res.status(200).json({ success: true, data: customers });
  } catch (error) {
    next(error);
  }
};

export const getUsers = async (req, res, next) => {
  try {
    // Scoped in the QUERY, not filtered after the fact: an actor who may only
    // manage customers must not receive staff accounts in the payload either.
    const scope = seesInternalAccounts(req.user) ? {} : { role: 'Customer' };

    // -password: the admin list has never had a use for it, and sending every
    // account's credential to a browser on every visit to this screen is a
    // wider blast radius than the screen needs. Nothing on the client reads it
    // (the create form has its own field).
    const [users, archived] = await Promise.all([
      User.find(scope).select('-password').lean(),
      ArchivedUser.find(scope).select('-password').lean(),
    ]);

    res.status(200).json({
      success: true,
      data: [...users, ...archived.map(asArchivedRow)],
    });
  } catch (error) {
    next(error);
  }
};

// Admin creates a customer, choosing its category (MSIL / Customer).
export const createUser = async (req, res, next) => {
  try {
    const { email, password, user, company, role, customerCategory, status, brandAccess } = req.body;

    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required.' });
    }

    // Only recognised roles are accepted; anything else falls back to Customer
    // so an unexpected value can never grant privileges.
    const requestedRole = assignableRoles().includes(role) ? role : 'Customer';

    // A Sales actor may only create CUSTOMERS. Checked against the role being
    // requested, before anything is written — otherwise the obvious escalation
    // is to POST /users with role: 'Admin'.
    if (denyIfOutOfScope(req, res, { role: requestedRole }, 'create', 'create')) return;
    if (denyIfRoleCombinationInvalid(res, requestedRole, req.body.roles)) return;
    // Nobody creates an account with more access than they hold, and only a
    // Super Admin creates a Super Admin (utils/accessGuard.js).
    {
      const blocked = await assignRoleProblem(req.user, null, requestedRole);
      if (blocked) return sendProblem(res, blocked);
    }

    // Master details are mandatory for a NEW customer, and only meaningful for
    // one — staff accounts carry no GST or shop number.
    const master = {};
    if (requestedRole === 'Customer') {
      const missing = [];
      for (const field of CUSTOMER_MASTER_FIELDS) {
        const value = typeof req.body[field] === 'string' ? req.body[field].trim() : req.body[field];
        if (value === undefined || value === null || value === '') { missing.push(field); continue; }
        master[field] = String(value);
      }
      if (missing.length) {
        return res.status(400).json({
          success: false,
          message: `These customer details are required and cannot be added later: ${missing.join(', ')}.`,
          missing,
        });
      }

      // Addresses are accepted here but never required — see the note on
      // CUSTOMER_ADDRESS_FIELDS. An account created without them still works;
      // its picklists fall back to `location` until they are filled in.
      for (const field of CUSTOMER_ADDRESS_FIELDS) {
        const value = typeof req.body[field] === 'string' ? req.body[field].trim() : req.body[field];
        if (value) master[field] = String(value);
      }
    }

    /**
     * The MOQ configuration, decided at creation.
     *
     * Only for a Customer account: MOQ is a rule about what a customer may
     * order, and a staff account carries no configuration for it at all (one
     * would be read by nothing — utils/moq.js exempts company email addresses
     * outright). Choosing MSIL stores the exemption without the admin having to
     * ask for it, which is rule 1 in resolveMoqConfig.
     */
    const moqConfig = requestedRole === 'Customer'
      ? resolveMoqConfig({ body: req.body, isMsil: customerCategory === 'MSIL' })
      : { fields: {} };
    if (moqConfig.error) {
      return res.status(400).json({ success: false, message: moqConfig.error });
    }

    const normalisedEmail = email.toLowerCase();

    const exists = await User.findOne({ email: normalisedEmail });
    if (exists) {
      return res.status(400).json({ success: false, message: 'A user with this email already exists.' });
    }

    // The email may belong to a suspended account that is only archived, not gone.
    const archived = await ArchivedUser.findOne({ email: normalisedEmail });
    if (archived) {
      return res.status(400).json({
        success: false,
        message: 'A suspended account already uses this email. Set it back to Active to restore it instead of creating a new one.',
      });
    }

    const newUser = await User.create({
      email,
      // AD-10: a password is only ever stored as a bcrypt hash. This used to
      // write the plaintext straight through.
      password: await hashPassword(password),
      user: user || null,
      company: company || null,
      role: requestedRole,
      customerCategory: ['MSIL', 'TATA'].includes(customerCategory) ? customerCategory : 'Customer',
      status: status || 'Active',
      // Keyed by configured brands only — see mergeBrandAccess().
      ...(brandAccess ? { brandAccess: mergeBrandAccess(null, brandAccess) } : {}),
      // MSIL → exempt automatically; Customer → whatever the admin chose. An
      // empty object means "leave the schema default", which is the unset state
      // every pre-existing account is in. See models/User.js.
      ...moqConfig.fields,
      // Written once, here. updateUser() refuses them from now on.
      ...master,
    });

    res.status(201).json({ success: true, data: newUser });
  } catch (error) {
    next(error);
  }
};

// Fields an admin may change after creation.
const ALLOWED_UPDATES = ['user', 'company', 'email', 'role', 'customerCategory', 'status', 'brandAccess', 'showMsilCode', ...CUSTOMER_MASTER_FIELDS, ...CUSTOMER_ADDRESS_FIELDS];

// Admin updates a user, including changing the customer category at any time.
// Status transitions have side effects:
//   -> Suspended : the document is moved out of `users` into the archive.
//   Suspended -> : the archived document is recreated in `users` with its
//                  original _id, so all its history reattaches.
export const updateUser = async (req, res, next) => {
  try {

    // Scope: a Sales actor may only edit CUSTOMER accounts, and may not turn one
    // into anything else. Both halves matter — without the second, editing a
    // customer's role to 'Admin' would be an escalation through an allowed edit.
    const target = await User.findById(req.params.id).lean()
      || await ArchivedUser.findById(req.params.id).lean();
    if (!target) return res.status(404).json({ success: false, message: 'User not found' });
    if (denyIfOutOfScope(req, res, target, 'edit')) return;
    {
      // A full-access account is changed only by a full-access actor; a role
      // change obeys the assignment rules; and the last Super Admin is never
      // suspended. See utils/accessGuard.js.
      // Turning an account into staff is an Internal User Management edit.
      if ('role' in req.body && denyIfOutOfScope(req, res, { role: req.body.role }, 'assign that role to', 'edit')) return;
      const blocked = actOnAccountProblem(req.user, target)
        || ('role' in req.body ? await assignRoleProblem(req.user, target, req.body.role) : null)
        || (target.status === 'Active' && req.body.status && req.body.status !== 'Active'
          ? await deactivateProblem(req.user, target) : null);
      if (blocked) return sendProblem(res, blocked);
    }

    if ('role' in req.body && !canEditInternalAccounts(req.user) && req.body.role !== 'Customer') {
      return res.status(403).json({
        success: false,
        message: 'You can only manage customer accounts, so this account must stay a Customer.',
      });
    }

    // AD-4, same reasoning as updateUserRole: a role change must not leave the
    // account holding HRMS roles it may no longer have.
    if ('role' in req.body && denyIfRoleCombinationInvalid(res, req.body.role, target.roles)) return;

    const updates = {};
    for (const key of ALLOWED_UPDATES) {
      if (key in req.body) updates[key] = req.body[key];
    }
    // Merged per brand onto what is stored, never replaced: a form that does
    // not know about a newer brand must not revoke it. See mergeBrandAccess().
    if ('brandAccess' in updates) {
      updates.brandAccess = mergeBrandAccess(target.brandAccess, updates.brandAccess);
    }

    // The two legacy spellings stay accepted so an integration still sending
    // them does not start failing; anything else is a typo worth rejecting.
    if (updates.customerCategory && !['MSIL', 'Customer', 'Regular Customer', 'Non-MSIL', 'TATA'].includes(updates.customerCategory)) {
      return res.status(400).json({ success: false, message: 'Invalid customer category. Use "MSIL", "TATA" or "Customer".' });
    }

    /**
     * ── THE MOQ CONFIGURATION, ON AN EXISTING ACCOUNT ─────────────────────
     *
     * Resolved against the category the account will have AFTER this save, not
     * the one it has now. That is what makes "switch this customer to MSIL"
     * also mean "stop applying MOQ to them" in one request rather than leaving
     * a stale APPLICABLE behind for the next edit to notice.
     *
     * Runs even when the body mentions neither MOQ field, because the category
     * alone can change the answer. `resolveMoqConfig` returns an empty patch
     * when nothing needs to move, so an unrelated edit — a phone number, a
     * status — writes nothing here and the account keeps the configuration it
     * had, including the unset state.
     */
    const nextCategory = updates.customerCategory ?? target.customerCategory;
    const targetIsCustomer = (updates.role ?? target.role ?? 'Customer') === 'Customer';
    if (targetIsCustomer) {
      const moqConfig = resolveMoqConfig({
        body: req.body,
        isMsil: isMsilCustomer({ customerCategory: nextCategory }),
        existing: target,
      });
      if (moqConfig.error) {
        return res.status(400).json({ success: false, message: moqConfig.error });
      }
      Object.assign(updates, moqConfig.fields);
    }

    // If email is being changed, ensure it is not taken by another user.
    if (updates.email) {
      updates.email = updates.email.toLowerCase();
      const [clash, archivedClash] = await Promise.all([
        User.findOne({ email: updates.email, _id: { $ne: req.params.id } }),
        ArchivedUser.findOne({ email: updates.email, _id: { $ne: req.params.id } }),
      ]);
      if (clash || archivedClash) {
        return res.status(400).json({ success: false, message: 'A user with this email already exists.' });
      }
    }

    const live = await User.findById(req.params.id);

    if (live) {
      if (updates.status === 'Suspended') {
        // Suspending yourself would lock the admin out of the portal mid-session.
        if (String(req.user?._id) === String(req.params.id)) {
          return res.status(400).json({ success: false, message: 'You cannot suspend your own account.' });
        }
        await recordAudit(req.user, 'User Access Changed', `${live.email}: suspended`, req,
          { meta: { userId: String(live._id), before: { status: live.status }, after: { status: 'Suspended' } } });
        /*
         * Suspension has to reach the sessions that already exist, not just
         * the next sign-in. Archiving removes the `users` row and takes the
         * stored refresh hashes with it, but a LIVE SOCKET authorised at
         * connect time would otherwise keep streaming to a suspended account
         * until it happened to disconnect. Done before the archive write so
         * the socket is cut whatever the write does next.
         */
        await enforceDeactivation(User, live._id, req.app?.get?.('io'));
        return suspend(live, updates, res);
      }

      const updated = await User.findByIdAndUpdate(req.params.id, updates, { new: true, runValidators: true });

      /*
       * STATUS LEFT ACTIVE (most often Active → Inactive).
       *
       * Unlike suspension this keeps the row in `users`, so the stored refresh
       * sessions survive the write and would go on minting access tokens. The
       * account could not USE them — `protect` re-reads status on every
       * request — but it would stay signed in indefinitely, which is not what
       * "deactivated" means to the administrator who set it. Revoke the
       * sessions and cut the sockets.
       *
       * Roles, grants and individual permissions are untouched, which is what
       * makes the reverse a single field write: see the reactivation note
       * below.
       */
      if (updated && 'status' in updates && !isAccountActive(updated)) {
        await enforceDeactivation(User, updated._id, req.app?.get?.('io'));
      }

      /**
       * A MOQ change is audited on its own.
       *
       * It decides what a customer is allowed to order, so "who turned this
       * off, and when" has to be answerable later. Recorded as the RESOLVED
       * configuration on each side (utils/moq.js), not the raw columns: an
       * account moving from unset to NOT_APPLICABLE has not changed behaviour
       * at all, and an audit row saying it did would be noise in the one log
       * somebody reads when a customer says their minimum changed without
       * warning.
       */
      if (updated) {
        const before = moqConfigFor(target);
        const after = moqConfigFor(updated);
        if (before.mode !== after.mode || before.value !== after.value) {
          await recordAudit(req.user, 'Customer MOQ Changed',
            `${target.email}: MOQ ${before.mode === MOQ_MODES.APPLICABLE ? `applicable (${before.value ?? 'product Multiple'})` : 'not applicable'}`
            + ` → ${after.mode === MOQ_MODES.APPLICABLE ? `applicable (${after.value ?? 'product Multiple'})` : 'not applicable'}`,
            req, { meta: { userId: String(target._id), before, after } });
        }
      }

      if (updated && (('role' in updates && updates.role !== target.role) || ('status' in updates && updates.status !== target.status))) {
        await recordAudit(req.user, 'User Access Changed',
          `${target.email}: ` + [
            'role' in updates && updates.role !== target.role ? `role "${target.role}" → "${updates.role}"` : null,
            'status' in updates && updates.status !== target.status ? `status "${target.status}" → "${updates.status}"` : null,
          ].filter(Boolean).join('; '),
          req, { meta: { userId: String(target._id), before: { role: target.role, status: target.status }, after: { role: updated.role, status: updated.status } } });
      }
      return res.status(200).json({ success: true, data: updated });
    }

    // Not in `users` — it may be a suspended account sitting in the archive.
    const archived = await ArchivedUser.findById(req.params.id);
    if (!archived) return res.status(404).json({ success: false, message: 'User not found' });

    const merged = { ...archived.toObject(), ...updates };

    if (!updates.status || updates.status === 'Suspended') {
      // Still suspended — keep the edit in the archive so it applies on restore.
      await ArchivedUser.findByIdAndUpdate(req.params.id, updates, { new: true });
      return res.status(200).json({ success: true, data: asArchivedRow(merged) });
    }

    /*
     * REACTIVATION.
     *
     * Audited here rather than inside restore() because this is where the
     * acting administrator is known — restore() is also reached by paths that
     * have no request user. "Who turned this account back on, and when" is the
     * other half of the suspension record and has to be answerable from the
     * same log.
     *
     * Note what is NOT done: nothing re-grants anything. The archived document
     * carried the account's role, extraGrants, userGrants and userPermissions
     * through suspension untouched, and restore() writes them back as they
     * were. Access returns because status is Active again and the status gate
     * stops refusing — the permissions were never removed, only overruled.
     */
    await recordAudit(req.user, 'User Access Changed',
      `${archived.email}: status "${archived.status || ACCOUNT_STATUS.SUSPENDED}" → "${updates.status}" (reactivated)`,
      req, {
        meta: {
          userId: String(archived._id),
          before: { status: archived.status || ACCOUNT_STATUS.SUSPENDED, role: archived.role },
          after: { status: updates.status, role: merged.role },
        },
      });
    return restore(merged, updates.status, res);
  } catch (error) {
    next(error);
  }
};

// Move a live user into the archive and delete it from `users`.
const suspend = async (live, updates, res) => {
  const snapshot = { ...live.toObject(), ...updates, status: 'Suspended' };
  // _id must not appear in the update payload — Mongo rejects writes to it even
  // when the value is unchanged. The upsert takes it from the query instead.
  const { _id, ...fields } = snapshot;

  await ArchivedUser.findByIdAndUpdate(
    live._id,
    { ...fields, archivedAt: new Date() },
    { upsert: true, setDefaultsOnInsert: true },
  );
  await User.deleteOne({ _id: live._id });

  return res.status(200).json({ success: true, data: asArchivedRow(snapshot) });
};

// Recreate an archived user in `users` under its original _id.
const restore = async (merged, status, res) => {
  const clash = await User.findOne({ email: merged.email });
  if (clash) {
    return res.status(400).json({
      success: false,
      message: 'Another account now uses this email, so this one cannot be restored. Change the email first.',
    });
  }

  const { archivedAt, archived, ...fields } = merged;

  // save({ timestamps: false }) keeps the account's original createdAt rather
  // than stamping it with the restore date.
  const recreated = new User({ ...fields, status });
  await recreated.save({ timestamps: false, validateBeforeSave: false });
  await ArchivedUser.deleteOne({ _id: merged._id });

  return res.status(200).json({ success: true, data: recreated });
};

// Admin resets another user's password. No current-password check — this is an
// administrative override, gated by the manage_users permission on the route.
// Stored plaintext to remain consistent with the current auth scheme.
export const resetUserPassword = async (req, res, next) => {
  try {
    const { newPassword } = req.body;
    if (!newPassword || String(newPassword).length < 5) {
      return res.status(400).json({ success: false, message: 'New password must be at least 5 characters.' });
    }

    // Resetting a password is taking over an account, so it is scoped exactly
    // like editing one: Sales may reset a customer's, nobody else's.
    const target = await User.findById(req.params.id).lean()
      || await ArchivedUser.findById(req.params.id).lean();
    if (!target) return res.status(404).json({ success: false, message: 'User not found' });
    if (denyIfOutOfScope(req, res, target, 'reset the password for')) return;
    {
      // Resetting a password is signing in as that person; never upwards.
      const blocked = actOnAccountProblem(req.user, target);
      if (blocked) return sendProblem(res, blocked);
    }

    const hashed = await hashPassword(newPassword);

    const user = await User.findById(req.params.id).select('+password');
    if (user) {
      // Also drops refreshTokenHash: an admin reset is an account takeover, so
      // any session the previous holder still has must stop working.
      await User.updateOne(
        { _id: user._id },
        { $set: { password: hashed, refreshTokenHash: null, refreshSessions: [] } },
      );
      return res.status(200).json({ success: true, message: `Password reset for ${user.email}.` });
    }

    // Suspended account: set the password on the archived copy so it is in place
    // the moment the account is restored.
    const archived = await ArchivedUser.findByIdAndUpdate(req.params.id, { password: hashed });
    if (!archived) return res.status(404).json({ success: false, message: 'User not found' });

    return res.status(200).json({
      success: true,
      message: `Password reset for ${archived.email}. It applies once the account is set back to Active.`,
    });
  } catch (error) {
    next(error);
  }
};

export const updateUserRole = async (req, res, next) => {
  try {
    const { role } = req.body;

    // Same rule as updateUser: a Sales actor may not change anyone's role, in
    // either direction. This endpoint exists precisely to change roles, so for
    // them it is refused outright rather than scoped.
    if (!canEditInternalAccounts(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Only an administrator can change an account role.',
      });
    }

    // The document-level pre('validate') hook does not run for
    // findByIdAndUpdate, so the AD-4 rule is checked here against the roles the
    // account already holds. Demoting an employee to Customer while they still
    // carry HRMS roles is exactly the case this catches.
    const target = await User.findById(req.params.id).select('roles role status email extraGrants').lean();
    if (!target) return res.status(404).json({ success: false, message: 'User not found' });
    if (denyIfRoleCombinationInvalid(res, role, target.roles)) return;
    // The account and the role it moves to must both be ones this actor may
    // edit: a customer account under Customer Management, staff under Internal
    // User Management (the Edit cell, not the View cell that compiles to
    // manage_users).
    if (denyIfOutOfScope(req, res, target, 'change the role of', 'edit')) return;
    if (denyIfOutOfScope(req, res, { role }, 'assign that role to', 'edit')) return;
    {
      const blocked = await assignRoleProblem(req.user, target, role);
      if (blocked) return sendProblem(res, blocked);
    }

    const user = await User.findByIdAndUpdate(
      req.params.id,
      { role },
      { new: true, runValidators: true }
    );

    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    if (target.role !== role) {
      await recordAudit(req.user, 'User Access Changed', `${target.email}: role "${target.role}" → "${role}"`, req,
        { meta: { userId: String(target._id), before: { role: target.role }, after: { role } } });
    }

    res.status(200).json({ success: true, data: user });
  } catch (error) {
    next(error);
  }
};

/**
 * Extra access for ONE account, on top of whatever its role gives it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY A PER-USER GRANT EXISTS AT ALL
 * ─────────────────────────────────────────────────────────────────────────
 *
 * Because the alternative is worse. "Priya, and only Priya, may approve stock
 * counts" is a real request, and without this the only way to say it is to
 * invent a role for Priya - and a roles list that grows a row per person stops
 * being a roles list and becomes a second, worse copy of the user list.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE THREE RULES
 * ─────────────────────────────────────────────────────────────────────────
 *
 * 1. ADDITIVE ONLY. These grants are unioned with the role's; they can never
 *    subtract. An account always holds at least what its role advertises, so
 *    "what can this role do" stays answerable from the role screen alone.
 *    Taking something away is done by changing the role, where the next person
 *    to review the matrix will see it.
 *
 * 2. FULL USER MANAGEMENT ONLY. Deliberately narrower than the rest of this
 *    router, which also admits MANAGE_CUSTOMER_USERS. A salesperson may create
 *    and maintain customer accounts; letting them also hand one extra
 *    permissions would turn account creation into privilege escalation, which
 *    is the exact attack MANAGE_CUSTOMER_USERS exists to prevent.
 *
 * 3. YOU CANNOT GRANT WHAT YOU DO NOT HOLD. Today every actor who reaches this
 *    handler holds the wildcard, so the check never fires. It is here for the
 *    day somebody builds a custom role with MANAGE_USERS and not much else -
 *    at which point "the user admin can give anyone anything" would be a hole
 *    nobody remembered opening.
 */
export const updateUserAccess = async (req, res, next) => {
  try {
    if (!canEditInternalAccounts(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Only an administrator can change the extra access on an account.',
      });
    }

    const { extraGrants } = req.body;

    const { grants: validated, error } = validateGrants(extraGrants || []);
    if (error) return res.status(400).json({ success: false, message: error });
    // Only this portal's cells are this portal's to change; the rest are
    // dropped here and kept as stored below. The unified Roles & Permissions
    // screen sends `scope: 'all'` and decides both portals' cells.
    const portal = portalForScope(req.body?.scope);
    const grants = mergeServedGrants([], validated, portal);

    // Rule 3. Compared against the flat keys, because that is what a grant
    // actually means once resolved - a cell the actor cannot satisfy is a cell
    // they must not be able to hand on.
    const actorPermissions = resolveUserPermissions(req.user);
    if (!actorPermissions.includes('*')) {
      const beyond = [...compileGrants(grants)].filter((key) => !actorPermissions.includes(key));
      if (beyond.length) {
        return res.status(403).json({
          success: false,
          message: `You cannot grant access you do not hold yourself: ${beyond.join(', ')}`,
        });
      }
    }

    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ success: false, message: 'User not found' });
    if (denyIfOutOfScope(req, res, target, 'change the access of', 'edit')) return;
    {
      const blocked = actOnAccountProblem(req.user, target);
      if (blocked) return sendProblem(res, blocked);
    }
    const extraBefore = (target.extraGrants || []).map((g) => (g.toObject ? g.toObject() : g));

    /**
     * AD-4, enforced HERE rather than left to the schema.
     *
     * The save below passes `validateBeforeSave: false`, so the User model's
     * AD-4 hook does NOT run on this path - and neither would it on a
     * findOneAndUpdate. A rule that only exists in a hook is a rule with a hole
     * in it, so this is the authorization boundary and the check belongs here.
     *
     * Two things are refused. First, extra access that carries an HRMS role:
     * `extraGrants` compile to flat PORTAL keys and the registry holds no HRMS
     * module, so this cannot happen today. It is asserted rather than assumed
     * so that adding an HRMS module to the registry later fails loudly here
     * instead of quietly becoming a second way to grant HRMS access.
     */
    const hrmsKeys = [...compileGrants(grants)].filter((key) => isHrmsRoleKey(String(key)));
    if (hrmsKeys.length > 0) {
      return res.status(400).json({
        success: false,
        message:
          `Extra access cannot carry HRMS roles (${hrmsKeys.join(', ')}). ` +
          'HRMS roles are granted through the employee record, which enforces AD-4.',
        code: 'HRMS_ROLE_NOT_GRANTABLE_HERE',
      });
    }

    /**
     * Second: the account's own role pair must still satisfy AD-4 before it is
     * handed anything more. Widening the access of an account that is already
     * in violation - a portal-only role still holding `hrms_*` keys - would
     * write that violation back to disk with validation switched off.
     */
    if (denyIfRoleCombinationInvalid(res, target.role, target.roles)) return;

    // Merged, not replaced: extras for the other portal's modules are kept as
    // stored and cannot be changed from here. See utils/portalGrants.js.
    const next = normaliseExtraGrants({
      storedGrants: (target.extraGrants || []).map((g) => (g.toObject ? g.toObject() : g)),
      incomingGrants: grants,
    }, portal);
    if (next.error) return res.status(400).json({ success: false, message: next.error });
    target.extraGrants = next.grants;
    await target.save({ validateBeforeSave: false });
    await recordAudit(req.user, 'User Extra Access Changed', `${target.email}: extra access updated`, req, {
      meta: { userId: String(target._id), before: extraBefore, after: (target.extraGrants || []).map((g) => (g.toObject ? g.toObject() : g)) },
    });

    const updated = target.toObject();
    delete updated.password;

    res.status(200).json({
      success: true,
      data: {
        ...updated,
        // What the account ACTUALLY holds now, role and extras combined, so the
        // screen can show the result rather than only the delta it just sent.
        permissions: resolveUserPermissions(updated),
        grants: grantsForUser(updated),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /users/:id/permissions - the User Permissions screen.
 *
 * Sets the account's OWN permissions for both panels: from this save on, what
 * is ticked is everything the account holds and its role grants nothing
 * (accessMode 'user'). See utils/userPermissions.js for what is stored.
 * Admin-only, like extra access, and scoped per target like every other write.
 */
export const updateUserPermissions = async (req, res, next) => {
  try {
    if (!canEditInternalAccounts(req.user)) {
      return res.status(403).json({ success: false, message: 'Only an administrator can change the permissions of an account.' });
    }

    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ success: false, message: 'User not found' });
    if (denyIfOutOfScope(req, res, target, 'change the access of', 'edit')) return;
    {
      const blocked = actOnAccountProblem(req.user, target);
      if (blocked) return sendProblem(res, blocked);
    }
    if (denyIfRoleCombinationInvalid(res, target.role, target.roles)) return;

    const plan = planUserPermissions({ actor: req.user, target, incomingGrants: req.body?.grants });
    if (plan.status) {
      return res.status(plan.status).json({ success: false, message: plan.message, ...(plan.code ? { code: plan.code } : {}) });
    }

    target.accessMode = plan.accessMode;
    target.userGrants = plan.userGrants;
    target.userPermissions = plan.userPermissions;
    await target.save({ validateBeforeSave: false });

    const updated = target.toObject();
    delete updated.password;
    const permissions = resolveUserPermissions(updated);
    await recordAudit(req.user, 'User Permissions Changed', `${target.email}: permissions updated`, req, {
      meta: { userId: String(target._id), before: plan.before, after: { accessMode: plan.accessMode, permissions } },
    });

    res.status(200).json({ success: true, data: { ...updated, permissions, grants: grantsForUser(updated) } });
  } catch (error) {
    next(error);
  }
};
