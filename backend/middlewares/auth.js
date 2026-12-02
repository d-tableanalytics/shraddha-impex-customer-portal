import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import ArchivedUser from '../models/ArchivedUser.js';
import {
  isAccountActive,
  denyAccount,
  denialForMissingUser,
} from '../utils/accountStatus.js';

/**
 * Authenticate the request, then gate it on ACCOUNT STATUS.
 *
 * Status is the first level of the authorization hierarchy
 *
 *   Account Status → Role Permissions → Individual Permissions → Resource ACL
 *
 * and it is settled here, before any route's `authorize()` runs. A non-Active
 * account is refused whatever it holds — including the Super Admin wildcard.
 *
 * ---------------------------------------------------------------------------
 * WHY AN EXISTING SESSION DIES THE MOMENT STATUS CHANGES
 * ---------------------------------------------------------------------------
 *
 * This middleware re-reads the user from the database on EVERY request rather
 * than trusting the claims in the token. An access token lives up to a day
 * (utils/tokens.js), so a token-only check would leave a suspended account
 * working for the rest of that day. Because the status that matters is the
 * stored one, suspension takes effect on the suspended user's very next
 * request, with nothing to expire and no cache to wait for.
 *
 * That is also why no token-version field was added: the per-request read
 * already makes revocation immediate. What the read does NOT cover is the
 * refresh cookie, which is why status is checked at /auth/refresh too and the
 * sessions are cleared when status leaves Active.
 */
export const protect = async (req, res, next) => {
  try {
    /*
     * A user already attached upstream (portalGuard, a test harness) still
     * passes through the status gate. Skipping it here would let any future
     * caller that pre-attaches a user bypass the whole mechanism.
     */
    if (req.user) {
      if (!isAccountActive(req.user)) {
        return denyAccount(res, req.user.status);
      }
      return next();
    }

    let token;

    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    } else if (req.cookies?.accessToken) {
      token = req.cookies.accessToken;
    }

    if (!token) {
      return res.status(401).json({ success: false, message: 'Not authorized to access this route.' });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    /*
     * Only an ACCESS token opens the API.
     *
     * Refresh tokens are signed with the refresh secret, which falls back to
     * JWT_SECRET when JWT_REFRESH_SECRET is unset (utils/tokens.js) - and it is
     * unset in both portals. So a refresh token used to verify here and work as
     * a 7-day access token, one that logout and a password change could revoke
     * at /auth/refresh but never here. Every token signAccessToken() issues
     * carries type 'access'; one with no type predates that stamp and has long
     * expired, so it is still accepted rather than signing anybody out.
     */
    if (decoded.type && decoded.type !== 'access') {
      return res.status(401).json({ success: false, message: 'Not authorized to access this route.' });
    }

    const user = await User.findById(decoded.id);
    if (!user) {
      /*
       * Suspension ARCHIVES the account, so a suspended user is missing from
       * `users` entirely and is indistinguishable here from a deleted one.
       * The archive is asked only on this failure path, and only so the person
       * is told which of the two happened — "your account was suspended" is
       * something they can act on; "you no longer exist" is not.
       */
      const { code, message } = await denialForMissingUser(ArchivedUser, decoded.id);
      return res.status(401).json({ success: false, code, message });
    }

    if (!isAccountActive(user)) {
      return denyAccount(res, user.status);
    }

    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
};
