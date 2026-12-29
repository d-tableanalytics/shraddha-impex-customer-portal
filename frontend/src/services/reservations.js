import { api } from "./api";

/**
 * `customerId` on the calls below is the customer a Sales Person or Admin is
 * booking FOR — from Create Booking, and now from Bulk Upload too. Omitted
 * (every customer's own call), the server books for the signed-in account
 * exactly as it always has.
 */
const forCustomer = (customerId) => (customerId ? { customerId } : {});

export const reservationsApi = {
  getAll: async ({ customerId } = {}) => {
    const response = await api.get('/reservations', { params: forCustomer(customerId) });
    return response.data.data || [];
  },

  /**
   * The indent queue. `includeCancelled` also returns the CLOSED indents
   * (cancelled with their booking, or expired) for Indent History, which has to
   * keep showing them; the selection list and the Booking History badge ask
   * without it and are unaffected. See getPendingReservations on the server.
   */
  getPending: async ({ includeCancelled = false } = {}) => {
    const response = await api.get('/reservations/pending', {
      params: includeCancelled ? { include: 'cancelled' } : {},
    });
    return response.data.data || [];
  },

  getCancelledCount: async () => {
    const response = await api.get('/reservations/cancelled-count');
    return response.data.data?.count ?? 0;
  },

  create: async (productId, quantity, customerId = null) => {
    const response = await api.post('/reservations', { productId, quantity, ...forCustomer(customerId) });
    // 201 is a new line; 200 means the product was already in the selection
    // list and the quantity was merged into that existing line.
    return { reservation: response.data.data, merged: response.status === 200 };
  },

  updateQuantity: async (id, quantity) => {
    const response = await api.put(`/reservations/${id}`, { quantity });
    return response.data.data;
  },

  cancel: async (id) => {
    const response = await api.delete(`/reservations/${id}`);
    return response.data.data;
  },

  /**
   * Set the expected availability date for one or more indented SKUs.
   * Sends a LIST, so scheduling several lines is one save and one email.
   */
  schedule: async (items) => {
    const response = await api.post("/reservations/schedule", { items });
    return response.data;
  },

  // No restore() wrapper: the "To Selection List" action it served has been
  // removed from the UI. POST /reservations/:id/restore still exists on the
  // server for anything calling the API directly.

  confirm: async (deliveryLocation, remarks, reviewed, customerId = null) => {
    const response = await api.post('/reservations/confirm', {
      deliveryLocation, remarks, reviewed, ...forCustomer(customerId),
    });
    return response.data.data;
  },

  /**
   * Book a set of lines outright, with no Selection List step.
   *
   * What "Continue to Booking" on the bulk upload screen calls. One request
   * reserves and confirms every line in a single transaction, so an uploaded
   * sheet either becomes a booking (plus an indent for anything short of stock)
   * or is not written at all — it can never half-book, and it never leaves rows
   * sitting in the customer's Selection List.
   *
   * Returns the same payload as confirm(): orderId, indentId, outcome, summary
   * and totals.
   *
   * @param {Array}  items [{ productId, quantity }]
   * @param {string} [opts.customerId] book this sheet onto a customer's
   *        account. The signed-in user stays the CREATOR either way — the
   *        server stamps `createdBy*` from the token, never from the body.
   */
  directBooking: async (items, { poNumber, deliveryLocation, remarks, customerId } = {}) => {
    const response = await api.post('/reservations/direct-booking', {
      items,
      poNumber,
      deliveryLocation,
      remarks,
      ...forCustomer(customerId),
    });
    return response.data.data;
  },

  /**
   * Validate an uploaded sheet before it is booked.
   *
   * `customerId` matters here as much as it does on the booking itself: brand
   * access, whether MSIL codes apply, and the MOQ are all properties of the
   * account the booking will belong to. Validating under the uploader's rules
   * previews a sheet that the commit then refuses — see validateBulk on the
   * server.
   */
  validateBulk: async (rows, { customerId } = {}) => {
    const response = await api.post('/reservations/validate-bulk', {
      rows,
      ...forCustomer(customerId),
    });
    return response.data.data;
  },
};

export const notificationsApi = {
  getAll: async () => {
    const response = await api.get('/notifications');
    return response.data.data || [];
  },

  markAllRead: async () => {
    const response = await api.put('/notifications/mark-read');
    return response.data;
  },

  markOneRead: async (id) => {
    const response = await api.patch(`/notifications/${id}/read`);
    return response.data.data;
  }
};
