/**
 * ACCOUNT STATUS — THE FIRST GATE.
 *
 * ---------------------------------------------------------------------------
 * THE HIERARCHY
 * ---------------------------------------------------------------------------
 *
 *   Account Status → Role Permissions → Individual Permissions → Resource ACL
 *
 * Status is evaluated FIRST and on its own. If an account is not Active, the
 * answer is no, and the later levels are never consulted — not for a Super
 * Admin, not for a role with the '*' wildcard, not for a per-user grant. An
 * administrator who is suspended is a suspended user who happens to have
 * administrative permissions, and those permissions are exactly what must stop
 * working.
 *
 * This module owns that decision so it cannot be spelled differently in each
 * place that asks. Before it existed the comparison `status !== 'Active'` was
 * written out at each call site, which is how the refresh endpoint came to be
 * the one that forgot.
 *
 * ---------------------------------------------------------------------------
 * PERMISSIONS ARE NOT TOUCHED
 * ---------------------------------------------------------------------------
 *
 * Nothing here edits a role, a grant or a permission. Suspending an account
 * does not strip its access; it makes its access ineffective. That is what
 * lets reactivation be a single field write with no reassignment: the roles
 * and individual permissions were never removed, they were being skipped.
 *
 * ---------------------------------------------------------------------------
 * WHY A SUSPENDED USER OFTEN CANNOT BE FOUND
 * ---------------------------------------------------------------------------
 *
 * Suspension ARCHIVES the account: `users` loses the row and `archivedusers`
 * gains it (see `suspend()` in modules/users/user.controller.js). So a
 * suspended holder of a valid token looks, to a plain `findById`, exactly like
 * a deleted one. `denialForMissingUser()` tells the two apart by asking the
 * archive — on the failure path only, so the ordinary request pays nothing.
 */

export const ACCOUNT_STATUS = {
  ACTIVE: 'Active',
  INACTIVE: 'Inactive',
  SUSPENDED: 'Suspended',
};

/**
 * Machine-readable reasons. The frontend keys off these rather than matching
 * the prose, so the wording can change without breaking the sign-out path.
 */
export const ACCOUNT_DENIAL_CODE = {
  SUSPENDED: 'ACCOUNT_SUSPENDED',
  INACTIVE: 'ACCOUNT_INACTIVE',
  UNKNOWN: 'ACCOUNT_UNAVAILABLE',
};

/** Every denial code, for callers that need to recognise one generically. */
export const ACCOUNT_DENIAL_CODES = Object.values(ACCOUNT_DENIAL_CODE);

/**
 * True only for an explicitly Active account.
 *
 * A user with NO status is treated as Active: the field defaults to 'Active'
 * on the model, and a lean projection that omitted it must not lock out a
 * working account. Anything else present and not 'Active' is denied.
 */
export const isAccountActive = (user) =>
  Boolean(user) && (user.status == null || user.status === ACCOUNT_STATUS.ACTIVE);

/**
 * The denial for a status, as { code, message }.
 *
 * The message is written to be shown to the person it is about — it says what
 * happened to their account and who to go to — because this is the one error
 * in the system where "Not authorized" tells them nothing they can act on.
 */
export const accountDenial = (status) => {
  if (status === ACCOUNT_STATUS.SUSPENDED) {
    return {
      code: ACCOUNT_DENIAL_CODE.SUSPENDED,
      message: 'Your account has been suspended. Please contact your administrator.',
    };
  }
  if (status === ACCOUNT_STATUS.INACTIVE) {
    return {
      code: ACCOUNT_DENIAL_CODE.INACTIVE,
      message: 'Your account is inactive. Please contact your administrator.',
    };
  }
  return {
    code: ACCOUNT_DENIAL_CODE.UNKNOWN,
    message: 'Your account is not active. Please contact your administrator.',
  };
};

/**
 * Send the denial. 401, not 403: the credential is no longer good, and the
 * frontend's 401 path is what ends the session and clears the cached
 * permissions. A 403 would leave the client signed in and merely refused.
 */
export const denyAccount = (res, status) => {
  const { code, message } = accountDenial(status);
  return res.status(401).json({ success: false, code, message, accountStatus: status ?? null });
};

/**
 * Why a token's user is missing: suspended-and-archived, or genuinely gone.
 *
 * Runs only when `findById` already returned nothing, so the archive lookup is
 * on the failure path. `ArchivedUser` is passed in rather than imported to
 * keep this module free of model imports — both portals have the model under
 * a different relative depth, and a wrong import path here would break boot.
 */
export const denialForMissingUser = async (ArchivedUser, userId) => {
  try {
    const archived = await ArchivedUser?.findById(userId).select('status').lean();
    if (archived) return accountDenial(archived.status || ACCOUNT_STATUS.SUSPENDED);
  } catch {
    // An archive that cannot be read must not turn a 401 into a 500 — the
    // request is being refused either way.
  }
  return {
    code: ACCOUNT_DENIAL_CODE.UNKNOWN,
    message: 'The user belonging to this token no longer exists.',
  };
};

/**
 * Drop every refresh session on the account, so no existing cookie can mint
 * another access token.
 *
 * Called whenever status leaves Active. It is a plain `$set` rather than a
 * document save so it cannot collide with the status write happening beside
 * it, and it is deliberately tolerant: a failure to revoke must not abort the
 * suspension itself, because the account being suspended is the thing that
 * actually stops access (every request re-reads status). Revocation closes the
 * slower hole — a refresh cookie outliving the session.
 */
export const revokeAllSessions = async (UserModel, userId) => {
  try {
    await UserModel.updateOne(
      { _id: userId },
      { $set: { refreshSessions: [], refreshTokenHash: null } },
    );
    return true;
  } catch (error) {
    console.error(`[AccountStatus] Could not revoke sessions for ${userId}: ${error.message}`);
    return false;
  }
};

export default {
  ACCOUNT_STATUS,
  ACCOUNT_DENIAL_CODE,
  ACCOUNT_DENIAL_CODES,
  isAccountActive,
  accountDenial,
  denyAccount,
  denialForMissingUser,
  revokeAllSessions,
};

/**
 * ── LIVE SOCKETS ───────────────────────────────────────────────────────────
 *
 * The handshake checks status (server.js), but a socket that connected while
 * the account was Active stays open afterwards — so a suspended user would go
 * on receiving pushed stock and booking events on a connection that was
 * authorised minutes ago. The REST side has no equivalent problem because it
 * re-reads status per request; a socket is authorised once, at connect.
 *
 * Both are needed:
 *   - `disconnectUserSockets` for the server that handled the status change,
 *     which can act immediately;
 *   - `sweepSuspendedSockets` for every OTHER server process, which has no way
 *     to know. Both portals run their own server over one database, so a
 *     suspension performed in the Employee Portal must also drop the sockets
 *     held by the Customer Portal. That is the same problem the role cache
 *     solves by polling (utils/roleResolver.js), and it is solved the same way
 *     rather than by inventing a second cross-process channel.
 */

/** Close every live socket belonging to a user. Safe when `io` is absent. */
export const disconnectUserSockets = (io, userId, reason = 'account-status') => {
  if (!io || !userId) return 0;
  let closed = 0;
  try {
    for (const socket of io.sockets.sockets.values()) {
      if (String(socket.data?.userId || '') !== String(userId)) continue;
      // Tell the client WHY before cutting it off, so it can show the message
      // and stop reconnecting rather than retrying a dead session in a loop.
      try { socket.emit('session:revoked', { reason }); } catch { /* closing anyway */ }
      socket.disconnect(true);
      closed += 1;
    }
  } catch (error) {
    console.error(`[AccountStatus] Socket disconnect failed for ${userId}: ${error.message}`);
  }
  return closed;
};

/**
 * Drop sockets whose account is no longer Active, whoever changed it.
 *
 * One query per sweep, over the distinct user ids currently holding a socket —
 * not one per socket. A user missing from the result is suspended (archived
 * out of `users`) or deleted; either way the socket goes.
 */
export const sweepSuspendedSockets = async (io, UserModel) => {
  if (!io) return 0;
  try {
    const ids = new Set();
    for (const socket of io.sockets.sockets.values()) {
      if (socket.data?.userId) ids.add(String(socket.data.userId));
    }
    if (ids.size === 0) return 0;

    const active = await UserModel
      .find({ _id: { $in: [...ids] }, status: ACCOUNT_STATUS.ACTIVE })
      .select('_id')
      .lean();
    const activeIds = new Set(active.map((u) => String(u._id)));

    let closed = 0;
    for (const id of ids) {
      if (!activeIds.has(id)) closed += disconnectUserSockets(io, id, 'account-status');
    }
    return closed;
  } catch (error) {
    console.error(`[AccountStatus] Socket sweep failed: ${error.message}`);
    return 0;
  }
};

/**
 * Everything that must happen when an account stops being Active.
 *
 * Revoke the refresh sessions, then cut the live sockets. Deliberately does
 * NOT touch roles, grants or permissions — see the note at the top of this
 * file: reactivation has to restore access without reassigning anything.
 */
export const enforceDeactivation = async (UserModel, userId, io) => {
  const revoked = await revokeAllSessions(UserModel, userId);
  const sockets = disconnectUserSockets(io, userId);
  return { revoked, sockets };
};
