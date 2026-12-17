import { api } from "./api";
import { bookingStatusOf } from "../constants/bookingLifecycle";
import { asPrice, lineAmount } from "../constants/pricing";

export const mapOrder = (order) => {
  if (!order) return null;
  
  // Adapt single-product MongoDB schema to frontend's expected items array
  const items = order.items || [{
    product: {
      id: order.skuCode,
      code: order.skuCode,
      name: order.brand ? `${order.brand} Product` : order.skuCode,
      // The Order document carries the MSIL code, but it was never mapped
      // through, so every MSIL display in the drawer rendered blank.
      msilCode: order.msilCode || null,
      // The box this line is picked from, stamped onto the order row when the
      // booking was created. Shown on the line items to Sales and Admin only —
      // see canViewLineItemBoxNo().
      boxNo: order.boxNo || null,
      warehouse: 'Default',
      availableStock: order.requestedQty || 0,
      unit: 'PCS'
    },
    orderQuantity: order.requestedQty || 0,
    // The Order row this line came from. Carried so Booking History can edit
    // the quantity through the same sales endpoint the desk uses, which
    // addresses lines by row id.
    lineId: order._id,
    // The rate this line was sold at, when the customer is entitled to it.
    // The SERVER decides that: it removes unitPrice from anyone who is not the
    // owner of a booking whose PO has been raised, so anything that arrives
    // here is already cleared to be shown. Absent stays absent.
    unitPrice: asPrice(order.unitPrice),
    // Raw quantities, kept apart because three different things move them:
    // bookedQty is what the customer asked for, confirmedQty is what stock
    // covered and what a desk edit changes, pendingQty is the indent remainder.
    bookedQty: order.bookedQty ?? order.requestedQty ?? 0,
    confirmedQty: order.confirmedQty ?? order.requestedQty ?? 0,
    pendingQty: order.pendingQty ?? 0,
    // Inward allocations: indent stock that arrived later. orderQuantity
    // includes them.
    allocations: order.allocations || [],
  }];

  const totalQuantity = order.requestedQty || items.reduce((sum, item) => sum + (item.orderQuantity || item.quantity || 0), 0);
  
  /**
   * The customer's CURRENT master details, from User Management.
   *
   * Attached by the server on every booking response, read live from the user
   * record rather than from the booking — so a detail an admin fills in after a
   * booking was placed still shows on it. `...order` would carry it anyway;
   * naming it here is what tells the next reader it exists and where it comes
   * from.
   *
   * Distinct from `order.location` / `order.phoneNumber`, which are the
   * BOOKING's own snapshot and may differ on purpose once a PO is raised.
   */
  const customerProfile = order.customerProfile || null;

  return {
    ...order,
    id: order._id,
    orderNumber: order.orderId || order.orderNumber || order._id,
    customerProfile,
    // The name to show. The Customer Master name is the legal entity we trade
    // with, so it leads; `company` is what the booking itself was stamped with
    // and is the fallback for accounts registered before the master details.
    customer: customerProfile?.customerName || order.company || order.customer || 'Unknown',
    // Kept separately so a screen can show both when they differ, rather than
    // silently picking one.
    customerCompany: customerProfile?.company || order.company || null,
    /**
     * The customer's OWN name, and deliberately never the company.
     *
     * `customer` above falls back to `order.company`, which is why Booking
     * History appeared to show nothing but company names: for any account whose
     * master record has no Customer Name, the fallback quietly filled the cell
     * with the company, and the "show the company too" line was then suppressed
     * for being identical. Two customers at one company were indistinguishable.
     *
     * The fallback here is the CONTACT name (`User.user`), not the company -
     * still a name that identifies the person, which is the whole point of the
     * column. When neither exists the screen shows a dash, because an honest
     * blank tells the admin the master record needs filling in and a company
     * name in a Customer Name column does not.
     *
     * User Management labels these exactly: `customerName` is "Customer Name"
     * (legal / trading name), `user` is "Contact name", `company` is "Company".
     */
    customerName: customerProfile?.customerName || customerProfile?.contactName || null,
    /**
     * The SI Team: the Sales Person or Admin who placed this booking on the
     * customer's behalf, as stored on the booking row (never inferred from
     * who is looking). Null when the customer placed it themselves.
     */
    siTeam: order.createdByName || null,
    siTeamRole: order.createdByRole || null,
    // Contact pair for display. The profile is the customer's registered pair;
    // the booking's own snapshot is the fallback and is what a raised PO used.
    customerPhone: customerProfile?.phone || order.phoneNumber || null,
    customerLocation: customerProfile?.location || order.location || null,
    date: order.createdAt || order.date || new Date().toISOString(),
    workflowStage: order.status, 
    items,
    totalQuantity,
    priority: order.priority || 'Medium',
    createdDate: order.createdAt || order.date || new Date().toISOString(),
    auditLogs: (order.auditLogs || []).map((log) => ({
      id: log._id || Math.random().toString(),
      action: log.action,
      user: log.user,
      role: log.role,
      timestamp: log.timestamp,
      ip: log.ip
    })),
    comments: (order.comments || []).map((c) => ({
      id: c._id || Math.random().toString(),
      user: c.user,
      role: c.role,
      text: c.text,
      timestamp: c.timestamp
    }))
  };
};

// The backend stores one flat Order document per line item, sharing a single
// orderId (booking id) across every item confirmed together. Group them back
// into one booking with a combined items array so Order History shows one
// row per booking instead of one row per line item.
const groupIntoBookings = (rawOrders) => {
  const byBookingId = new Map();
  for (const raw of rawOrders) {
    const key = raw.orderId || raw._id;
    if (!byBookingId.has(key)) byBookingId.set(key, []);
    byBookingId.get(key).push(raw);
  }

  return [...byBookingId.values()].map((rows) => {
    // The booking's stage is the LEAST advanced stage any live line sits at —
    // the same rule the server applies (utils/bookingLifecycle.js), so the
    // stage shown here is always the one the customer was emailed about.
    // Previously this preferred the MOST advanced row, which showed a booking
    // as dispatched while some of its lines were still being prepared.
    const status = bookingStatusOf(rows);
    const primary = rows.find((r) => r.status === status) || rows[0];
    const mapped = { ...mapOrder(primary), status, workflowStage: status };
    const items = rows.flatMap((r) => mapOrder(r).items);
    const totalQuantity = items.reduce(
      (sum, item) => sum + (item.orderQuantity || item.quantity || 0),
      0,
    );
    // Per-SKU line detail (raw quantity fields) for the detailed export.
    const lineItems = rows.map((r) => ({
      id: r._id,
      skuCode: r.skuCode,
      // Per line, not per booking: the same SKU code can exist under two brands
      // as two different products, and the export's live stock must be read
      // for the right one.
      brand: r.brand || null,
      msilCode: r.msilCode || null,
      boxNo: r.boxNo || null,
      bookedQty: r.bookedQty ?? r.requestedQty ?? 0,   // originally booked
      confirmedQty: r.confirmedQty ?? r.requestedQty ?? 0, // fulfilled from stock
      pendingQty: r.pendingQty ?? 0,                    // indent (unfulfilled)
      // Per-line status. The booking-level `status` above is derived from the
      // primary row and cannot answer "does THIS line still have a delivery
      // ahead of it" for a booking whose lines have diverged.
      status: r.status,
      // The delivery schedule an admin sets and the customer is emailed.
      scheduledDate: r.scheduledDate || null,
      scheduleNote: r.scheduleNote || null,
      unitPrice: asPrice(r.unitPrice),
      amount: lineAmount(r.unitPrice, r.confirmedQty ?? r.requestedQty ?? 0),
      // Inward allocations: indent stock that arrived later, each with its own
      // pick list and status. confirmedQty includes them.
      allocations: r.allocations || [],
    }));

    /**
     * What this booking comes to, if the customer may see it at all.
     *
     * Derived from what ARRIVED rather than from a flag: the server strips the
     * rate from anyone not entitled to it, so rows with no unitPrice produce no
     * pricing block and the preview simply has no money section. Nothing here
     * decides entitlement — that decision was made before the response was sent.
     *
     * The PO charges for the confirmed quantity; an indent remainder is not on
     * it, and lines with no rate are counted rather than folded into the total.
     */
    const pricedRows = rows.filter((r) => asPrice(r.unitPrice) !== null);
    const pricing = pricedRows.length
      ? {
        currency: "INR",
        totalAmount: Math.round(
          rows.reduce((n, r) => n + (lineAmount(r.unitPrice, r.confirmedQty ?? r.requestedQty ?? 0) || 0), 0) * 100,
        ) / 100,
        pricedLines: pricedRows.length,
        unpricedLines: rows.length - pricedRows.length,
      }
      : null;

    return {
      ...mapped,
      lineItemIds: rows.map((r) => r._id),
      items,
      lineItems,
      pricing,
      /**
       * The booking's OPEN INDENT and what it is worth, when the server sent it.
       *
       * Stamped on every row of a booking by the orders endpoint, so it is read
       * off whichever row is to hand. It arrives only for a reader entitled to
       * see money on this booking - the same gate the unit rate passes - so an
       * absent `value` is the normal case rather than a failure, and the PO
       * preview simply prints no indent section.
       *
       * NOT the same thing as `totalIndentQuantity` below. That is the sum of
       * each row's `pendingQty`, the shortfall FROZEN at confirmation, which
       * drifts as stock arrives and misses any SKU that never got a row. This
       * is the live reservation balance, and it is what the sales desk's Total
       * Amount card reads - which is the point, because the two documents are
       * meant to reconcile.
       */
      value: rows.find((r) => r.value)?.value ?? null,
      totalQuantity,
      /**
       * THE BOOKING QUANTITY BIFURCATION, AS THE SERVER DERIVED IT.
       *
       *   totalBookedQty = allocatedQty + pendingIndentQty
       *
       * Stamped on every row of the booking by the orders endpoint
       * (backend/utils/bookingBifurcation.js), so it is read off whichever row
       * is to hand — the same shape `value` already arrives in.
       *
       * It replaces an arithmetic this file used to do ITSELF, by summing each
       * row's `pendingQty` — the shortfall FROZEN onto the order row at
       * confirmation. That was wrong in two ways:
       *
       *   • A SKU that stock could not cover AT ALL never gets an order row, so
       *     a booking whose shortfall was total showed an indent of zero.
       *   • Closing an indent (a cancellation, the 7-day expiry, an MSIL supply
       *     decision) cancels the reservations and leaves the order rows
       *     untouched, because an indent holds no stock. `pendingQty` keeps its
       *     confirmation-time value, so a cancelled booking went on reporting
       *     units nobody was waiting for.
       *
       * The sales desk read the live reservation balance and got it right, so
       * the two portals disagreed about the same booking. They now read one
       * derivation. Absent — an older server — falls back to the previous
       * client-side sums below, so nothing breaks mid-deployment.
       */
      bifurcation: rows.find((r) => r.bifurcation)?.bifurcation ?? null,
      // What the CUSTOMER originally asked for across the booking, indent
      // included. Distinct from totalQuantity, which is what the booking holds
      // now — the two differ when stock was short or the desk amended a line.
      totalBookedQuantity: rows.find((r) => r.bifurcation)?.bifurcation?.bookedQtyEver
        ?? rows.reduce((n, r) => n + (r.bookedQty ?? r.requestedQty ?? 0), 0),
      // Still awaiting stock on the indent raised alongside this booking. The
      // server's LIVE figure when it sent one; the frozen sum only as a
      // fallback.
      totalIndentQuantity: rows.find((r) => r.bifurcation)?.bifurcation?.pendingIndentQty
        ?? rows.reduce((n, r) => n + (r.pendingQty ?? 0), 0),
      // Mirrors isBookingLocked() on the server: a booking is frozen once any
      // row carries a real PO number. '-' and blank are the "not raised yet"
      // placeholders. The server re-checks this on every write.
      locked: rows.some((r) => {
        const po = String(r.poNumber ?? '').trim();
        return Boolean(r.poGeneratedAt) || (po !== '' && po !== '-');
      }),
      // Whether any row still holds reserved stock, which is what makes the
      // booking cancellable. Taken across ALL rows rather than the primary one:
      // a booking is only fully settled when every line is, and reading one row
      // would hide stock still held by the others.
      hasReservedStock: rows.some((r) => (r.stockState ?? 'reserved') === 'reserved'),
      // Raised automatically when a waiting indent came back into stock. Shown
      // so a customer is not puzzled by a booking they do not remember making.
      autoBooked: rows.some((r) => /^Auto-booked from indent/.test(r.remarks || '')),
      // The indent it came from, pulled out here rather than re-parsed in the
      // component — the remarks string is a backend detail and only one place
      // should know its shape.
      autoBookedFrom: rows
        .map((r) => /^Auto-booked from indent (\S+)/.exec(r.remarks || '')?.[1])
        .find(Boolean) || null,
    };
  });
};

export const ordersApi = {
  /**
   * Amend the line quantities of a booking.
   *
   * ONE route for both audiences. The server decides what the caller may do:
   * staff get the full desk edit, a customer is confined to the quantity of
   * lines that already exist on their own booking. Pointing the customer at a
   * '/sales/' URL, or adding a second handler for them, would have meant two
   * code paths for one operation.
   *
   * lines: [{ id, skuCode, quantity }] — every line of the booking.
   */
  updateBookingItems: async (orderId, lines) => {
    const res = await api.put(
      `/orders/booking/${encodeURIComponent(orderId)}/items`,
      { lines },
    );
    return res.data;
  },

  /** Who changed the quantities on this booking, when, and to what. */
  /**
   * Set or clear the expected availability date on a booking's SKU lines.
   *
   * Sends a LIST, mirroring the indent equivalent: several dates set against one
   * inbound delivery are ONE decision, and the server sends the customer one
   * delivery schedule email for it rather than one per line.
   */
  scheduleBooking: async (orderId, items) => {
    const res = await api.put(
      `/orders/booking/${encodeURIComponent(orderId)}/schedule`,
      { items },
    );
    return res.data;
  },

  getQuantityHistory: async (orderId) => {
    const res = await api.get(
      `/orders/booking/${encodeURIComponent(orderId)}/quantity-history`,
    );
    return res.data.data || { entries: [], changedByCustomer: false, changedByStaff: false };
  },

  getAll: async () => {
    const response = await api.get('/orders');
    return groupIntoBookings(response.data.data || []);
  },

  getById: async (id) => {
    const response = await api.get(`/orders/${id}`);
    return mapOrder(response.data.data);
  },

  create: async (orderData) => {
    const payload = {
      customer: orderData.customer,
      poNumber: orderData.poNumber,
      deliveryLocation: orderData.deliveryLocation,
      remarks: orderData.remarks,
      items: orderData.items.map((item) => ({
        productId: item.product.id || item.product._id,
        quantity: item.orderQuantity
      })),
      priority: orderData.priority || 'Medium',
    };
    const response = await api.post('/orders', payload);
    return mapOrder(response.data.data);
  },

  /**
   * Move one inward allocation — everything allocated to the booking in one
   * run, identified by its moment `at` — to another stage. Staff only.
   */
  updateAllocationBatchStatus: async (orderNumber, at, status) => {
    const response = await api.put(
      `/orders/booking/${encodeURIComponent(orderNumber)}/allocation-batches/status`,
      { at, status },
    );
    return response.data;
  },

  /**
   * Tata bookings only — see backend/modules/sales/partialPicklist.service.js.
   * What is left to put on a new partial picklist, per SKU line.
   */
  getPartialPicklistView: async (orderNumber) => {
    const response = await api.get(`/orders/booking/${encodeURIComponent(orderNumber)}/partial-picklist`);
    return response.data.data;
  },

  /** Draw one partial picklist: one or more SKU lines, one shared batch. */
  generatePartialPicklist: async (orderNumber, { lines, requestedDispatchDate, remarks }) => {
    const response = await api.post(
      `/orders/booking/${encodeURIComponent(orderNumber)}/partial-picklist`,
      { lines, requestedDispatchDate, remarks },
    );
    return response.data.data;
  },

  /**
   * Change one UNPROCESSED partial picklist (the batch at `at`): the quantity of
   * a SKU already on it, its requested dispatch date, its remarks.
   */
  updatePartialPicklist: async (orderNumber, { at, lines, requestedDispatchDate, remarks }) => {
    const response = await api.patch(
      `/orders/booking/${encodeURIComponent(orderNumber)}/partial-picklist`,
      { at, lines, requestedDispatchDate, remarks },
    );
    return response.data.data;
  },

  /**
   * Ready to Dispatch → Picklist: generate picklists from the selected
   * ready rows — one per arrival unless `separateByArrival` is false.
   */
  generateDispatchPicklists: async (orderNumber, { items, separateByArrival, remarks, dispatchNow, dispatchDate }) => {
    const response = await api.post(
      `/orders/booking/${encodeURIComponent(orderNumber)}/dispatch-picklists`,
      { items, separateByArrival, remarks, dispatchNow, dispatchDate },
    );
    return response.data.data;
  },

  /** Confirm a dispatch picklist's dispatch (with its date) or delivery. */
  setDispatchPicklistStatus: async (orderNumber, { at, status, dispatchDate }) => {
    const response = await api.put(
      `/orders/booking/${encodeURIComponent(orderNumber)}/dispatch-picklists/status`,
      { at, status, dispatchDate },
    );
    return response.data.data;
  },

  /** Cancel a dispatch picklist that has not been dispatched. */
  cancelDispatchPicklist: async (orderNumber, { at, reason }) => {
    const response = await api.delete(
      `/orders/booking/${encodeURIComponent(orderNumber)}/dispatch-picklists`,
      { data: { at, reason } },
    );
    return response.data.data;
  },

  /** Cancel one UNPROCESSED partial picklist batch. */
  cancelPartialPicklist: async (orderNumber, lineId, seq, reason) => {
    const response = await api.delete(
      `/orders/booking/${encodeURIComponent(orderNumber)}/partial-picklist/`
      + `${encodeURIComponent(lineId)}/${encodeURIComponent(seq)}`,
      { data: { reason } },
    );
    return response.data.data;
  },

  // A "booking" spans multiple underlying line-item Order documents that share
  // one orderId. This used to fire one request per line item, which moved the
  // rows correctly but sent the customer one email per SKU. One booking-level
  // request now moves every line, records a single timeline entry and sends
  // exactly one notification.
  //
  // Returns the server's verdict: `changed` is false when the booking was
  // already at that status (no email), and `notified` reports whether the
  // customer's email actually went.
  updateStatus: async (orderNumber, status, remarks) => {
    const response = await api.put(`/orders/booking/${orderNumber}/status`, { status, remarks });
    return response.data;
  },

  // The booking's lifecycle history. Staff additionally receive the per-event
  // notification log; a customer gets the stages and their timestamps only.
  getTimeline: async (orderNumber) => {
    const response = await api.get(`/orders/booking/${orderNumber}/timeline`);
    return response.data.data;
  },

  // Retry a status email that never reached the customer. Staff only.
  resendStatusEmail: async (eventId) => {
    const response = await api.post(`/orders/booking/status-events/${eventId}/resend`);
    return response.data;
  },

  updatePO: async (orderNumber, poNumber) => {
    const response = await api.put(`/orders/${orderNumber}/po`, { poNumber });
    return response.data;
  },

  // Cancel a whole booking and hand its reserved stock back. Takes the booking
  // id, not a row id: a booking is every row sharing one orderId, and releasing
  // some rows while leaving others reserved would strand stock.
  cancel: async (orderNumber, reason) => {
    const response = await api.post(`/orders/${orderNumber}/cancel`, { reason });
    return response.data;
  },

  // MSIL picklist access after the Supply Date. `{ applies: false }` for staff,
  // non-MSIL bookings and bookings with no Supply Date.
  getPicklistAccess: async (orderNumber) => {
    const response = await api.get(`/orders/booking/${encodeURIComponent(orderNumber)}/picklist-access`);
    return response.data.data;
  },

  // Ask the desk for every SKU not already pending or approved.
  requestPicklistAccess: async (orderNumber, note) => {
    const response = await api.post(`/orders/booking/${encodeURIComponent(orderNumber)}/picklist-access/request`, { note });
    return response.data.data;
  }
};
