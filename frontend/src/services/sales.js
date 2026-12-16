import { api } from "./api";

export const salesApi = {
  /** status: 'pending' | 'generated' | 'all' */
  getBookings: async ({ status = "pending", search = "" } = {}, { signal } = {}) => {
    const params = new URLSearchParams({ status });
    if (search) params.set("search", search);
    // `signal` lets the desk abandon a search the user has already typed past.
    const res = await api.get(`/sales/bookings?${params.toString()}`, { signal });
    return { data: res.data.data || [], meta: res.data.meta || {} };
  },

  getBooking: async (orderId) => {
    const res = await api.get(`/sales/bookings/${encodeURIComponent(orderId)}`);
    return res.data.data;
  },

  /**
   * Every partial-dispatch (Tata) booking and its picklists, read-only:
   * `{ bookings, picklists, meta: { overdue, dueToday, dueThisWeek, ... } }`.
   * Filters: state ('open'|'completed'|'all'), status (a picklist stage or
   * 'open'), from / to ('YYYY-MM-DD', requested dispatch date), overdue, search.
   */
  getTataDispatches: async (filters = {}, { signal } = {}) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) {
      if (v !== undefined && v !== null && v !== "" && v !== false) params.set(k, v === true ? "1" : String(v));
    }
    const res = await api.get(`/sales/tata-dispatches?${params.toString()}`, { signal });
    return res.data.data;
  },

  /**
   * The booking's whole journey (read-only): `{ booking, lines, indents, events }`
   * — created, indent raised, stock allocated, PO raised, status changes and
   * every later update, each with where it was raised from and by whom.
   */
  getHistory: async (orderId) => {
    const res = await api.get(`/sales/bookings/${encodeURIComponent(orderId)}/history`);
    return res.data.data;
  },

  /**
   * The picklist, DECIDED BY THE SERVER.
   *
   * It refuses a booking with no PO, one that has been cancelled, and one that
   * expired at its seven-day deadline — so the drawer asks before it opens the
   * preview rather than relying on its own disabled button. The three
   * refusals answer 409 with the sentence to show; anything else is a real
   * error and is rethrown.
   *
   * Read-only: asking writes nothing and moves no stock, so a retry is free.
   */
  getPicklist: async (orderId) => {
    const res = await api.get(`/sales/bookings/${encodeURIComponent(orderId)}/picklist`);
    return res.data.data;
  },

  /**
   * MSIL Supply Date for a booking: 'YYYY-MM-DD', or null to clear it. The
   * server re-checks the booking's waiting indents against the new date.
   */
  setSupplyDate: async (orderId, supplyDate) => {
    const res = await api.put(`/sales/bookings/${encodeURIComponent(orderId)}/supply-date`, { supplyDate });
    return res.data.data;
  },

  /** MSIL picklist access requests for a booking, newest first. */
  getPicklistRequests: async (orderId) => {
    const res = await api.get(`/sales/bookings/${encodeURIComponent(orderId)}/picklist-requests`);
    return res.data.data || [];
  },

  /**
   * Decide one SKU of a picklist access request:
   * `{ decision: 'approve', accessUntil: 'YYYY-MM-DD' }` or `{ decision: 'reject', reason }`.
   */
  decidePicklistLine: async (requestId, skuCode, body) => {
    const res = await api.post(
      `/sales/picklist-requests/${encodeURIComponent(requestId)}/lines/${encodeURIComponent(skuCode)}/decision`,
      body,
    );
    return res.data.data;
  },

  /** Convert an MSIL indent the supply check held back. */
  convertHeldIndent: async (reservationId) =>
    (await api.post(`/sales/indents/${encodeURIComponent(reservationId)}/convert`)).data,

  /** Cancel an MSIL indent the supply check held back. */
  cancelHeldIndent: async (reservationId, reason = null) =>
    (await api.post(`/sales/indents/${encodeURIComponent(reservationId)}/cancel`, { reason })).data,

  /**
   * Edit one PENDING INDENT line: its SKU, its quantity, or both.
   *
   * A separate endpoint from `updateItems` rather than another kind of line in
   * its body, because the two do fundamentally different work: `updateItems`
   * moves stock, and this moves none — an open indent holds no stock at all.
   * Merging them would put a reservation id through a function whose every
   * branch reserves or releases.
   *
   * Send only what changed; a field left out is left alone. Answers with the
   * whole booking, because an edit here can move a SKU between the drawer's
   * tables.
   */
  updateIndentLine: async (orderId, reservationId, patch) => {
    const res = await api.patch(
      `/sales/bookings/${encodeURIComponent(orderId)}/indents/${encodeURIComponent(reservationId)}`,
      patch,
    );
    return res.data;
  },

  /** Withdraw a pending indent line. Releases no stock — it was holding none. */
  deleteIndentLine: async (orderId, reservationId, reason = null) => {
    const res = await api.delete(
      `/sales/bookings/${encodeURIComponent(orderId)}/indents/${encodeURIComponent(reservationId)}`,
      { data: { reason } },
    );
    return res.data;
  },

  /** lines: [{ id?, skuCode, quantity }] — omit id to add a new line. */
  updateItems: async (orderId, lines) => {
    const res = await api.put(`/sales/bookings/${encodeURIComponent(orderId)}/items`, { lines });
    return res.data;
  },

  /**
   * Omit poNumber to have the server generate PO-YYYY-######. Accepts string or poDetails object.
   *
   * `poData.priceType` is one of the keys in constants/pricing.js. The RATE is
   * never sent — the server looks it up from the product master, so what the
   * customer is charged cannot be decided by the browser.
   */
  raisePo: async (orderId, poData) => {
    const payload = typeof poData === "string" ? (poData ? { poNumber: poData } : {}) : (poData || {});
    const res = await api.post(`/sales/bookings/${encodeURIComponent(orderId)}/po`, payload);
    return res.data.data;
  },

  /**
   * Every tier price for this booking, and what each tier totals.
   *
   * The one request in the app that returns more than one price for a SKU. It
   * is behind view_pricing on the server, so a caller without it gets a 403
   * rather than a filtered answer — call it only when canViewPricing(user).
   */
  getPricing: async (orderId) => {
    const res = await api.get(`/sales/bookings/${encodeURIComponent(orderId)}/pricing`);
    return res.data.data;
  },

  /**
   * Rearrange the booking's lines to match the customer's actual PO.
   *
   * Sends the line ids in the order they should appear. The server requires a
   * permutation of this booking's own lines, so a stale copy is refused rather
   * than silently dropping whichever line the browser has forgotten about.
   */
  reorderLines: async (orderId, lineIds) => {
    const res = await api.put(
      `/sales/bookings/${encodeURIComponent(orderId)}/line-order`,
      { lineIds },
    );
    return res.data.data;
  },

  /**
   * Correct the customer/order details after submission. Admin only.
   *
   * Send ONLY the fields being changed - the endpoint treats an absent field as
   * "leave it alone" and an empty string as "clear it", so spreading a whole
   * form object in would rewrite fields the admin never touched.
   */
  updateDetails: async (orderId, patch) => {
    const res = await api.patch(
      `/sales/bookings/${encodeURIComponent(orderId)}/details`,
      patch,
    );
    return res.data.data;
  },

  /** Set, change or clear (priceType: null) the rate a booking is offered at. */
  setPricing: async (orderId, priceType) => {
    const res = await api.put(
      `/sales/bookings/${encodeURIComponent(orderId)}/pricing`,
      { priceType: priceType || null },
    );
    return res.data;
  },

  /** Save hand-typed rates: { [lineId]: unitPrice | null }. */
  setManualPricing: async (orderId, prices) => {
    const res = await api.put(
      `/sales/bookings/${encodeURIComponent(orderId)}/pricing/manual`,
      { prices },
    );
    return res.data;
  },
};

export default salesApi;
