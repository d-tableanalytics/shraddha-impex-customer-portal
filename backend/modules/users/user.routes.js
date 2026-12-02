import express from 'express';
import {
  getUsers, createUser, updateUser, updateUserRole, resetUserPassword, updateUserAccess, updateUserPermissions,
  searchCustomers,
} from './user.controller.js';
import { protect } from '../../middlewares/auth.js';
import { authorize, PERMISSIONS } from '../../middlewares/rbac.js';
import { passwordLimiter } from '../../middlewares/rateLimiters.js';
import { auditLogger } from '../../middlewares/auditLogger.js';

const router = express.Router();

router.use(protect);

/**
 * The customer picker for Create Booking (Sales / Admin booking on a
 * customer's behalf). Declared BEFORE the user-management guard below: the
 * desk permission that lets someone place a booking for a customer
 * (VIEW_ALL_BOOKINGS) is what admits them here, whether or not they may also
 * manage customer accounts. It is read-only and returns customer accounts
 * only — never staff, never a password.
 */
router.get(
  '/customers',
  authorize(
    PERMISSIONS.VIEW_ALL_BOOKINGS,
    PERMISSIONS.VIEW_CUSTOMER_USERS,
    PERMISSIONS.VIEW_USERS,
    PERMISSIONS.MANAGE_CUSTOMER_USERS,
    PERMISSIONS.MANAGE_USERS,
  ),
  searchCustomers,
);

/**
 * Two permissions reach this router:
 *
 *   MANAGE_USERS          (Admin) — every account, any role.
 *   MANAGE_CUSTOMER_USERS (Sales) — CUSTOMER accounts only.
 *
 * The route guard can only answer "may this actor use user management at all".
 * WHICH accounts they may see and change depends on the target's role, which
 * the route does not know, so every handler re-checks it — see
 * denyIfOutOfScope() in the controller. Guarding here alone would let a
 * salesperson POST /users with role: 'Admin'.
 */
/*
 * ENTRY to user administration. Which accounts a caller may then read or change
 * is decided per target by `denyIfOutOfScope`, against the matrix cell for the
 * action — this only answers "does this account administer users at all".
 *
 * The two read keys are listed because the View cells on Customer Management
 * and Internal User Management compile to them now; the two MANAGE keys stay so
 * every role that reaches this router today still does.
 */
router.use(authorize(
  PERMISSIONS.VIEW_USERS,
  PERMISSIONS.VIEW_CUSTOMER_USERS,
  PERMISSIONS.CREATE_USERS,
  PERMISSIONS.EDIT_USERS,
  PERMISSIONS.DELETE_USERS,
  PERMISSIONS.CREATE_CUSTOMER_USERS,
  PERMISSIONS.EDIT_CUSTOMER_USERS,
  PERMISSIONS.DELETE_CUSTOMER_USERS,
  PERMISSIONS.MANAGE_USERS,
  PERMISSIONS.MANAGE_CUSTOMER_USERS,
));

router.get('/', getUsers);
router.post('/', auditLogger('Create User'), createUser);
router.patch('/:id', auditLogger('Update User'), updateUser);
// Changing a role is Admin-only; the handler refuses anyone else outright.
router.put('/:id/roles', auditLogger('Update User Role'), updateUserRole);
// The rate limiter stays on the password route: it is the one path here that
// can be used to guess or grind, and the merge must not drop it.
router.put('/:id/password', passwordLimiter, auditLogger('Reset User Password'), resetUserPassword);
// Extra per-account access. Admin-only, and the handler refuses anyone else
// outright - handing out permissions is not part of managing customers.
router.put('/:id/access', auditLogger('Update User Access'), updateUserAccess);
// The account's own permissions (User Permissions screen): from the first save on,
// what is ticked is all the account holds. Admin-only, checked in the handler.
router.put('/:id/permissions', auditLogger('Update User Permissions'), updateUserPermissions);

export default router;
