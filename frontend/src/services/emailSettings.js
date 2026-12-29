import { api } from "./api";

/**
 * Admin → Email Settings (backend/modules/email/emailSettings.routes.js).
 *
 * Reads need administration.email_settings.view; saves, resets and test sends
 * need .edit — the server enforces both. Every call resolves to the `data`
 * payload and throws the axios error otherwise, so callers can show
 * `err.response.data.message`.
 */
const unwrap = (res) => res.data?.data;
const key = (k) => encodeURIComponent(k);

export const emailSettingsApi = {
  overview: async () => unwrap(await api.get("/email-settings")),
  saveSettings: async (body) => unwrap(await api.put("/email-settings/settings", body)),
  saveReports: async (body) => unwrap(await api.put("/email-settings/reports", body)),
  getTemplate: async (k) => unwrap(await api.get(`/email-settings/templates/${key(k)}`)),
  saveTemplate: async (k, body) => unwrap(await api.put(`/email-settings/templates/${key(k)}`, body)),
  resetTemplate: async (k) => unwrap(await api.post(`/email-settings/templates/${key(k)}/reset`)),
  preview: async (k, body) => unwrap(await api.post(`/email-settings/templates/${key(k)}/preview`, body)),
  sendTest: async (k, body) => unwrap(await api.post(`/email-settings/templates/${key(k)}/test`, body)),
  history: async (params = {}) => unwrap(await api.get("/email-settings/history", { params })),
};

/** The server's message for a failed call, or a fallback. */
export const errorMessage = (err, fallback = "Something went wrong.") =>
  err?.response?.data?.message || err?.message || fallback;

export default emailSettingsApi;
