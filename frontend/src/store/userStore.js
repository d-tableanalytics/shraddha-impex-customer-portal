import { create } from "zustand";
import { usersApi } from "../services/users";
import { refreshSocketAuth } from "../services/socketService";
import { useNotificationStore } from "./notificationStore";
import { resetSessionStores } from "./sessionReset";

/**
 * Everything that happens AFTER a token is issued.
 *
 * Both ways in — a password and an emailed code — run this same tail, because
 * the part that drifts is never the credential check: it is what comes after
 * it. A second sign-in path that forgot `resetSessionStores()` would show the
 * previous account's data to the new one, and would do it only on the newer
 * path, which is exactly the kind of bug nobody goes looking for.
 *
 * The backend pairs this: both of its handlers end in one `issueSession`.
 *
 * @param {Function} set zustand's setter
 * @param {() => Promise<{token: string}>} authenticate the part that differs
 */
const establishSession = async (set, authenticate) => {
  set({ loading: true, error: null });
  try {
    const { token } = await authenticate();
    localStorage.setItem('token', token);

    const user = await usersApi.getCurrentUser();
    // A different account may have been signed in on this tab a moment ago,
    // and the stores keep their data on screen across refreshes now.
    resetSessionStores();
    set({ user, loading: false });
    refreshSocketAuth(); // rejoin socket rooms as the logged-in user

    return true;
  } catch (err) {
    set({ error: err.response?.data?.message || "Login failed", loading: false });
    return false;
  }
};

export const useUserStore = create((set) => ({
  user: null,
  loading: !!localStorage.getItem('token'),
  error: null,

  login: (credentials) => establishSession(set, () => usersApi.login(credentials)),

  /**
   * Sign in with an emailed code. Same tail as `login`, by construction.
   */
  loginWithOtp: ({ email, code }) =>
    establishSession(set, () => usersApi.verifyLoginOtp(email, code)),

  /**
   * Ask for a code — and, with the identical call, ask again.
   *
   * Returns the server's own timings rather than resolving to a bare boolean:
   * how long the code lasts and how soon another may be requested are POLICY,
   * and the screen that counts down must not keep a second copy of it. On a
   * refused resend the 429 carries `retryInMs`, so even the "too soon" case is
   * the server's number.
   */
  requestLoginOtp: async (email) => {
    set({ loading: true, error: null });
    try {
      const data = await usersApi.requestLoginOtp(email);
      set({ loading: false });
      return { success: true, ...data };
    } catch (err) {
      const message = err.response?.data?.message || "Could not send the code";
      set({ error: message, loading: false });
      return {
        success: false,
        error: message,
        retryInMs: err.response?.data?.retryInMs ?? null,
      };
    }
  },

  fetchUser: async () => {
    const token = localStorage.getItem('token');
    if (!token) {
      set({ user: null, loading: false });
      return;
    }

    set({ loading: true, error: null });
    try {
      const user = await usersApi.getCurrentUser();
      set({ user, loading: false });
    } catch (err) {
      // Only a 401 means the token is actually bad. Discarding it on any error
      // (a 429, or the API being down) logs the user out over a transient blip.
      if (err.response?.status === 401) {
        localStorage.removeItem('token');
        set({ error: "Session expired", user: null, loading: false });
      } else {
        set({ error: "Could not load your session", loading: false });
      }
    }
  },

  /**
   * Re-read the signed-in user WITHOUT the loading state, so the screen stays
   * where it is. Used when something the user object carries changes
   * elsewhere — today, the brand list. Replacing `user` re-renders every
   * screen that reads it, which is what puts a new brand into dropdowns that
   * are already open.
   */
  refreshSession: async () => {
    if (!localStorage.getItem('token')) return;
    try {
      const user = await usersApi.getCurrentUser();
      set({ user });
    } catch {
      // A failed background refresh changes nothing; the next one will retry.
    }
  },

  updateProfile: async (updates) => {
    try {
      const user = await usersApi.updateProfile(updates);
      set({ user });
      return { success: true };
    } catch (err) {
      return { success: false, error: err.response?.data?.message || 'Failed to update profile' };
    }
  },

  changePassword: async (currentPassword, newPassword) => {
    try {
      await usersApi.changePassword(currentPassword, newPassword);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.response?.data?.message || 'Failed to change password' };
    }
  },

  logout: async () => {
    // Revoke server-side first so the refresh cookie cannot be exchanged again;
    // usersApi.logout never rejects, so the local clear below always runs.
    await usersApi.logout();
    localStorage.removeItem('token');
    set({ user: null });
    resetSessionStores();
    useNotificationStore.getState().clear();
    refreshSocketAuth(); // drop out of the user/admin rooms
  },
}));

