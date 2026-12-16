import { api } from "./api";
import { productsApi } from "./products";

/**
 * Inventory Management System client (Module M1).
 *
 * Talks to /api/v1/inventory — the unified master, locations and configuration.
 * The legacy /products endpoints are untouched and still serve the customer
 * ordering flow.
 */
/**
 * Hand a downloaded blob to the browser (M9).
 *
 * The object URL is revoked on the next tick — not immediately, because Firefox
 * cancels a download whose URL is revoked before the click is processed.
 */
const saveBlob = (blob, fileName) => {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

/** The server's filename, so a download is named the same as its export log. */
const filenameFrom = (response) => {
  const header = response.headers?.["content-disposition"] || "";
  const match = /filename="?([^"]+)"?/.exec(header);
  return match ? match[1] : null;
};

export const inventoryApi = {
  // ── Master ──────────────────────────────────────────────────────────────
  // ── Indent Stock Assignment ───────────────────────────────────────────
  /** SKUs with waiting indents: free stock, the indents, movable allocations, and the mode. */
  indentAssignmentQueue: async (skuCodes = []) => {
    const res = await api.get("/inventory/indent-assignment", {
      params: skuCodes.length ? { sku: skuCodes.join(",") } : {},
    });
    return res.data.data;
  },
  /** Run the FIFO auto-assign now for these SKUs. */
  autoAssignIndents: async (skuCodes) => (await api.post("/inventory/indent-assignment/auto", { skuCodes })).data.data,
  /** Put `quantity` units on one indent. */
  assignToIndent: async (indentId, quantity) =>
    (await api.post("/inventory/indent-assignment/assign", { indentId, quantity })).data.data,
  /** Move (part of) an allocation to another indent. */
  reassignAllocation: async ({ orderId, lineId, seq, toIndentId, quantity }) =>
    (await api.post("/inventory/indent-assignment/reassign", { orderId, lineId, seq, toIndentId, quantity })).data.data,
  /**
   * PO-wise: assign every waiting indent listed under one PO in one call. Each
   * indent is assigned exactly as the individual Assign button assigns it.
   */
  assignPoIndents: async (poNumber) =>
    (await api.post("/inventory/indent-assignment/po/assign", { poNumber })).data.data,
  /** Cancel one inward allocation: its units go back to stock and to their indent. */
  cancelAllocation: async ({ orderId, lineId, seq, reason }) =>
    (await api.post("/inventory/indent-assignment/cancel", { orderId, lineId, seq, reason })).data.data,
  // ── Upcoming Stock ────────────────────────────────────────────────────
  /** Every SKU with stock on its way: shipments, reservations, indents, live on-hand. */
  upcomingStock: async () => (await api.get("/inventory/upcoming")).data.data,
  /** Check rows read from an upcoming-stock file. Writes nothing. */
  previewUpcomingImport: async (rows) => (await api.post("/inventory/upcoming/import/preview", { rows })).data.data,
  /** Record the file's valid rows. `importId` makes a resubmission a replay. */
  importUpcoming: async ({ importId, fileName, rows }) =>
    (await api.post("/inventory/upcoming/import", { importId, fileName, rows })).data.data,
  /**
   * Edit an entry after import: any of { orderedQty, eta ('YYYY-MM-DD'), ref,
   * supplier, product }. A blank optional field clears it.
   */
  updateUpcomingShipment: async (id, changes) =>
    (await api.patch(`/inventory/upcoming/shipments/${id}`, changes)).data.data,
  /** Stop expecting what is left of a shipment line. */
  cancelUpcomingShipment: async (id, note) =>
    (await api.post(`/inventory/upcoming/shipments/${id}/cancel`, { note })).data.data,
  /** Delete an upcoming stock entry that is no longer required. Inventory is not touched. */
  deleteUpcomingShipment: async (id, note) =>
    (await api.delete(`/inventory/upcoming/shipments/${id}`, { data: { note } })).data.data,
  /** Delete every upcoming entry of one SKU (the table row's Delete). Inventory is not touched. */
  deleteUpcomingSku: async ({ brand, skuCode, note }) =>
    (await api.post("/inventory/upcoming/items/delete", { brand, skuCode, note })).data.data,
  // No reservation calls: what each indent would get is a FIFO calculation
  // returned with the list (upcomingStock above).

  /** Switch arrivals between automatic FIFO and holding for assignment (global setting). */
  setIndentAssignmentMode: async (mode) =>
    (await api.put("/inventory/config", { scope: "global", indentAssignmentMode: mode })).data,

  listItems: async ({
    search = "",
    brand = "",
    category = "",
    status = "",
    sort = "sku-asc",
    page = 1,
    limit = 25,
  } = {}) => {
    const params = new URLSearchParams({ sort, page: String(page), limit: String(limit) });
    if (search) params.set("search", search);
    if (brand) params.set("brand", brand);
    if (category) params.set("category", category);
    if (status) params.set("status", status);

    const response = await api.get(`/inventory/items?${params.toString()}`);
    const { data, pagination, totals } = response.data;
    return {
      items: data || [],
      total: pagination?.total ?? 0,
      pages: pagination?.pages ?? 1,
      catalogueTotal: totals?.catalogue ?? 0,
    };
  },

  /**
   * One SKU's detail.
   *
   * `brand` IS SENT WHENEVER THE CALLER HAS IT. A SKU code is not unique on its
   * own — the unique key is {brand, skuCode}, and the Add form warns when a
   * code is already claimed by another brand. Asking without one leaves the
   * server to decide which of two products is meant, and the panel this feeds
   * is the one the MSIL code is edited from, so opening the wrong brand's
   * product means editing the wrong brand's product.
   *
   * It stays OPTIONAL because most callers have a code that only one brand
   * holds, and for those the server resolves it fine; it refuses only when the
   * code really is ambiguous.
   */
  getItem: async (skuCode, brand = null) => {
    const qs = brand ? `?brand=${encodeURIComponent(brand)}` : "";
    const response = await api.get(`/inventory/items/${encodeURIComponent(skuCode)}${qs}`);
    return response.data.data;
  },

  /**
   * SKU-WISE BOOKING BIFURCATION — the split across every booking for one SKU:
   *
   *   totalBookedQty = allocatedQty + pendingIndentQty
   *
   * Derived entirely on the server (utils/bookingBifurcation.js). The response
   * also carries `availableForSale`, which is UNRESERVED stock and a different
   * fact from `allocatedQty`: the two are returned together precisely so a
   * screen showing one is never tempted to show it as the other.
   */
  // `brand` for the same reason getItem takes one: the response names a brand
  // and a product alongside the split, and a code two brands share must not be
  // resolved by whichever document came back first.
  getItemBookings: async (skuCode, brand = null) => {
    const qs = brand ? `?brand=${encodeURIComponent(brand)}` : "";
    const response = await api.get(
      `/inventory/items/${encodeURIComponent(skuCode)}/bookings${qs}`,
    );
    return response.data.data;
  },

  updatePlanning: async (skuCode, updates) => {
    const response = await api.patch(
      `/inventory/items/${encodeURIComponent(skuCode)}/planning`,
      updates,
    );
    return response.data.data;
  },

  /**
   * Is this SKU code free?
   *
   * Asked by the Add form as the code is typed, so a duplicate is caught before
   * the rest of the form is filled in. It calls the SAME check the save calls,
   * so the form cannot say a code is available and then have the save refuse it.
   *
   * Returns { exists, sameBrand, otherBrands, msilClash } — `otherBrands` is
   * not a duplicate, it is a warning: a code under two brands cannot be
   * resolved by a sheet that names no brand.
   */
  checkSkuAvailable: async ({ skuCode, brand = "", msilCode = "" }) => {
    const qs = new URLSearchParams({ skuCode });
    if (brand) qs.set("brand", brand);
    if (msilCode) qs.set("msilCode", msilCode);
    const response = await api.get(`/inventory/items/available?${qs.toString()}`);
    return response.data;
  },

  /**
   * Change a SKU's CODE.
   *
   * Its own call rather than a field on updatePlanning, because it is the
   * business key rather than a description: it is refused for a SKU anything
   * has transacted against, and on success the item's identity changes, which
   * every caller has to react to.
   */
  renameSkuCode: async (skuCode, brand, newSkuCode) => {
    const response = await api.patch(
      `/inventory/items/${encodeURIComponent(skuCode)}/code`,
      { brand, newSkuCode },
    );
    return response.data;
  },

  /** Create one SKU. Rejects a duplicate with 409 and names the existing row. */
  createItem: async (payload) => {
    const response = await api.post("/inventory/items", payload);
    return { item: response.data.data, warnings: response.data.warnings || [] };
  },

  /**
   * What would break if this SKU were deleted.
   *
   * Read before showing the confirmation, so the dialog states the cost rather
   * than the refusal doing it afterwards.
   */
  skuReferences: async (skuCode, brand) => {
    const response = await api.get(
      `/inventory/items/${encodeURIComponent(skuCode)}/references?brand=${encodeURIComponent(brand)}`,
    );
    return response.data;
  },

  /**
   * Delete a SKU. Admin only, and the server refuses anything with history —
   * the brand is required because one code can exist under two.
   */
  deleteItem: async (skuCode, brand) => {
    const response = await api.delete(
      `/inventory/items/${encodeURIComponent(skuCode)}?brand=${encodeURIComponent(brand)}`,
    );
    return response.data;
  },

  /**
   * Apply one set of planning values to many SKUs (M1).
   *
   * Returns `blocked` and `skipped` alongside the counts — a bulk edit that
   * touches fewer rows than were selected has to say which ones it left alone
   * and why, or the caller is left comparing two numbers and guessing.
   */
  bulkUpdatePlanning: async (skuCodes, updates, onProgress) => {
    // The endpoint accepts 500 SKUs per call, deliberately — a single unbounded
    // write across the catalogue is not something to expose. Selecting a whole
    // filter can exceed that, so the work is split here and the results summed,
    // which keeps the server contract intact.
    const CHUNK = 500;
    const merged = { matched: 0, modified: 0, blocked: [], skipped: [] };

    for (let i = 0; i < skuCodes.length; i += CHUNK) {
      const slice = skuCodes.slice(i, i + CHUNK);
      const response = await api.patch("/inventory/items/planning/bulk", {
        skuCodes: slice,
        ...updates,
      });
      const d = response.data.data || {};
      merged.matched += d.matched || 0;
      merged.modified += d.modified || 0;
      if (d.blocked?.length) merged.blocked.push(...d.blocked);
      if (d.skipped?.length) merged.skipped.push(...d.skipped);
      onProgress?.(Math.min(i + CHUNK, skuCodes.length), skuCodes.length);
    }
    return merged;
  },

  /**
   * Current ledger position for the adjustment dialog. Called on open rather
   * than reusing the figure from the list row, because that row may have been
   * rendered minutes ago and a stale "before" silently becomes a wrong delta.
   */
  getAdjustmentPreview: async (skuCode, brand, locationCode) => {
    const response = await api.get(
      `/inventory/items/${encodeURIComponent(skuCode)}/adjust`,
      { params: { brand, ...(locationCode ? { locationCode } : {}) } },
    );
    return response.data.data;
  },

  /**
   * Post a stock adjustment.
   *
   * `mode: 'set'` means `quantity` is the figure stock should END at;
   * `mode: 'delta'` means it is the signed change to apply. Either way the
   * server posts the DIFFERENCE as an ADJUSTMENT movement — no balance is ever
   * overwritten, so the change stays auditable and reversible.
   */
  adjustStock: async (skuCode, { brand, locationCode, mode, quantity, reasonCode, note }) => {
    const response = await api.post(
      `/inventory/items/${encodeURIComponent(skuCode)}/adjust`,
      { brand, locationCode, mode, quantity, reasonCode, note },
    );
    return response.data;
  },

  /** A SKU's four tier prices, for the Pricing side of Update Stock. Read on open. */
  getSkuPricing: async (skuCode, brand) => {
    const response = await api.get(
      `/inventory/items/${encodeURIComponent(skuCode)}/pricing`,
      { params: { brand } },
    );
    return response.data.data;
  },

  /**
   * Update a SKU's prices. `prices` names only the tiers being changed; a null
   * removes that tier's price. Stock is never touched.
   */
  updateSkuPricing: async (skuCode, { brand, prices }) => {
    const response = await api.put(
      `/inventory/items/${encodeURIComponent(skuCode)}/pricing`,
      { brand, prices },
    );
    return response.data;
  },

  /**
   * Every SKU code matching a filter — what select-all needs.
   *
   * The list pages at 200, so asking it for "everything matching" would be
   * dozens of round trips for a question the filter already answers once.
   */
  listItemCodes: async (filters = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) if (v) qs.append(k, v);
    const r = await api.get(`/inventory/items/codes?${qs.toString()}`);
    return { skuCodes: r.data.data || [], total: r.data.total || 0 };
  },

  /** The ledger as one row per POSTING rather than per movement. */
  searchLedgerGrouped: async (filters = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) {
      if (v !== "" && v !== null && v !== undefined) qs.set(k, String(v));
    }
    const r = await api.get(`/inventory/ledger/grouped?${qs.toString()}`);
    return {
      groups: r.data.data || [],
      total: r.data.pagination?.total ?? 0,
      pages: r.data.pagination?.pages ?? 1,
    };
  },

  /** Every SKU code matching a health filter — for select-all on that table. */
  listHealthCodes: async (filters = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) if (v) qs.append(k, v);
    const r = await api.get(`/inventory/health/codes?${qs.toString()}`);
    return { skuCodes: r.data.data || [], total: r.data.total || 0 };
  },

  /**
   * Check a list of SKU codes against the catalogue. Read-only — it creates
   * nothing and stages nothing, unlike the import pipeline.
   */
  lookupSkus: async (skuCodes) => {
    const r = await api.post("/inventory/items/lookup", { skuCodes });
    return { data: r.data.data || [], summary: r.data.summary };
  },

  getCategories: async (brand) => {
    const qs = brand ? `?brand=${encodeURIComponent(brand)}` : "";
    const response = await api.get(`/inventory/categories${qs}`);
    return response.data.data || [];
  },

  // ── Locations ───────────────────────────────────────────────────────────
  listLocations: async ({ includeInactive = false } = {}) => {
    const qs = includeInactive ? "?includeInactive=true" : "";
    const response = await api.get(`/inventory/locations${qs}`);
    return response.data.data || [];
  },

  // ── Brands ─────────────────────────────────────────────────────────────
  // The brand master. Every other screen reads brands from the signed-in
  // user (utils/brandAccess.js); these are for Inventory Configuration only.
  listBrands: async () => (await api.get("/inventory/brands")).data.data || [],
  createBrand: async ({ name, hiddenFromMsil = false }) =>
    (await api.post("/inventory/brands", { name, hiddenFromMsil })).data,
  updateBrand: async (key, { hiddenFromMsil }) =>
    (await api.patch(`/inventory/brands/${encodeURIComponent(key)}`, { hiddenFromMsil })).data.data,
  deleteBrand: async (key) =>
    (await api.delete(`/inventory/brands/${encodeURIComponent(key)}`)).data,

  createLocation: async (payload) => {
    const response = await api.post("/inventory/locations", payload);
    return response.data.data;
  },

  updateLocation: async (id, updates) => {
    const response = await api.patch(`/inventory/locations/${id}`, updates);
    return response.data.data;
  },

  setDefaultLocation: async (id) => {
    const response = await api.post(`/inventory/locations/${id}/default`);
    return response.data.data;
  },

  // ── Configuration ───────────────────────────────────────────────────────
  getConfig: async (scope = "global", scopeValue = null) => {
    const params = new URLSearchParams({ scope });
    if (scopeValue) params.set("scopeValue", scopeValue);
    const response = await api.get(`/inventory/config?${params.toString()}`);
    return response.data.data;
  },

  getConfigHistory: async (scope = "global", scopeValue = null) => {
    const params = new URLSearchParams({ scope });
    if (scopeValue) params.set("scopeValue", scopeValue);
    const response = await api.get(`/inventory/config/history?${params.toString()}`);
    return response.data.data || [];
  },

  updateConfig: async (payload) => {
    const response = await api.put("/inventory/config", payload);
    return response.data.data;
  },

  // ── Stock ledger (M2) ───────────────────────────────────────────────────
  // Read-only. Movements are posted server-side by workflow modules; there is
  // no client-facing write path to the ledger.
  searchLedger: async ({
    skuCode = "", brand = "", movementType = "", movementClass = "",
    reasonCode = "", locationCode = "", batchId = "", referenceId = "",
    userId = "", from = "", to = "", sort = "date-desc", page = 1, limit = 50,
  } = {}) => {
    const params = new URLSearchParams({ sort, page: String(page), limit: String(limit) });
    const optional = {
      skuCode, brand, movementType, movementClass, reasonCode,
      locationCode, batchId, referenceId, userId, from, to,
    };
    for (const [key, value] of Object.entries(optional)) {
      if (value) params.set(key, value);
    }

    const response = await api.get(`/inventory/ledger?${params.toString()}`);
    const { data, pagination } = response.data;
    return {
      movements: data || [],
      total: pagination?.total ?? 0,
      pages: pagination?.pages ?? 1,
    };
  },

  getMovement: async (transactionId) => {
    const response = await api.get(`/inventory/ledger/${encodeURIComponent(transactionId)}`);
    return response.data.data;
  },

  getSkuMovements: async (skuCode, { page = 1, limit = 50 } = {}) => {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    const response = await api.get(
      `/inventory/items/${encodeURIComponent(skuCode)}/movements?${params.toString()}`,
    );
    const { data, pagination } = response.data;
    return { movements: data || [], total: pagination?.total ?? 0, pages: pagination?.pages ?? 1 };
  },

  getBatch: async (identifier) => {
    const response = await api.get(`/inventory/batches/${encodeURIComponent(identifier)}`);
    return response.data.data;
  },

  getMovementTypes: async () => {
    const response = await api.get("/inventory/ledger/movement-types");
    return response.data.data || [];
  },

  // ── SKU Activity Log ────────────────────────────────────────────────────
  // A projection of the ledger plus the indent side it cannot see. Read-only,
  // and gated on the same permission as the ledger.

  /** The cross-SKU feed: what happened across every SKU this user may see. */
  listActivity: async ({
    skuCode = "", brand = "", activityType = "", from = "", to = "",
    reference = "", customerId = "", userId = "", search = "", customer = "",
    group = "", page = 1, limit = 20,
  } = {}) => {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    for (const [key, value] of Object.entries({
      skuCode, brand, activityType, from, to, reference, customerId, userId,
      search, customer, group,
    })) {
      if (value) params.set(key, value);
    }
    const r = await api.get(`/inventory/activity?${params.toString()}`);
    return {
      records: r.data.data || [],
      total: r.data.pagination?.total ?? 0,
      pages: r.data.pagination?.pages ?? 1,
      // Present only in grouped mode: how many business transactions were
      // found, and whether anything older exists. `total` stays the record
      // count, which is a different and still useful number.
      groups: r.data.pagination?.groups ?? null,
      hasMore: r.data.pagination?.hasMore ?? false,
      trail: r.data.trail ?? null,
    };
  },

  /**
   * One SKU's history. Page through for all of it.
   *
   * The default matches the server's RECENT_ACTIVITY_LIMIT (40). The screen
   * always passes an explicit limit from the store, so this only covers a
   * caller that asks for none.
   */
  getSkuActivity: async (skuCode, {
    activityType = "", from = "", to = "", reference = "", customerId = "", userId = "",
    search = "", customer = "", group = "", page = 1, limit = 40,
  } = {}) => {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    for (const [key, value] of Object.entries({
      activityType, from, to, reference, customerId, userId, search, customer, group,
    })) {
      if (value) params.set(key, value);
    }
    const r = await api.get(
      `/inventory/items/${encodeURIComponent(skuCode)}/activity?${params.toString()}`,
    );
    return {
      records: r.data.data || [],
      item: r.data.item || null,
      total: r.data.pagination?.total ?? 0,
      pages: r.data.pagination?.pages ?? 1,
      groups: r.data.pagination?.groups ?? null,
      hasMore: r.data.pagination?.hasMore ?? false,
      /**
       * How far back the availability reconstruction reached and whether it
       * balances. Carried onto the screen rather than dropped here: a column
       * with a hole in it that LOOKS complete is how a wrong figure gets
       * quoted to a customer.
       */
      trail: r.data.trail ?? null,
    };
  },

  /** Opening stock, stock in, stock out, closing stock for one SKU. */
  getSkuActivitySummary: async (skuCode, { from = "", to = "" } = {}) => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const r = await api.get(
      `/inventory/items/${encodeURIComponent(skuCode)}/activity/summary?${params.toString()}`,
    );
    return r.data.data || null;
  },

  /** The SKU picker — most recently active first. */
  listActivitySkus: async ({ search = "", limit = 25 } = {}) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (search) params.set("search", search);
    const r = await api.get(`/inventory/activity/skus?${params.toString()}`);
    return r.data.data || [];
  },

  /**
   * The SKU's history as a workbook, honouring the filters on screen.
   *
   * Downloaded through the same authenticated client as everything else,
   * so the export obeys the same permission as the page it came from.
   */
  exportSkuActivity: async (skuCode, {
    activityType = "", from = "", to = "", reference = "", customerId = "", userId = "",
    search = "", customer = "",
  } = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries({
      activityType, from, to, reference, customerId, userId, search, customer,
    })) {
      if (value) params.set(key, value);
    }
    const r = await api.get(
      `/inventory/items/${encodeURIComponent(skuCode)}/activity/export?${params.toString()}`,
      { responseType: "blob" },
    );
    const url = URL.createObjectURL(new Blob([r.data]));
    const a = document.createElement("a");
    a.href = url;
    a.download = `sku-activity-${String(skuCode).replace(/[^A-Za-z0-9._-]/g, "_")}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    return true;
  },

  getActivityTypes: async () => {
    const r = await api.get("/inventory/activity/types");
    return r.data.data || [];
  },

  // ── Stock health (M4) ───────────────────────────────────────────────────
  // Reads the health projection. All classification happens server-side — the
  // client never computes a band, a target or a percentage.
  listHealth: async ({
    skuCode = "", brand = "", band = "", plannable = "",
    sort = "sku-asc", page = 1, limit = 25,
  } = {}) => {
    const params = new URLSearchParams({ sort, page: String(page), limit: String(limit) });
    for (const [k, v] of Object.entries({ skuCode, brand, band, plannable })) {
      if (v !== "" && v !== null && v !== undefined) params.set(k, String(v));
    }
    const response = await api.get(`/inventory/health?${params.toString()}`);
    const { data, pagination, bandCounts } = response.data;
    return {
      items: data || [],
      total: pagination?.total ?? 0,
      pages: pagination?.pages ?? 1,
      bandCounts: bandCounts || {},
    };
  },

  getHealth: async (skuCode) => {
    const response = await api.get(`/inventory/health/${encodeURIComponent(skuCode)}`);
    return response.data.data;
  },

  getReorderList: async ({ brand = "", page = 1, limit = 50 } = {}) => {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (brand) params.set("brand", brand);
    const response = await api.get(`/inventory/health/reorder/list?${params.toString()}`);
    return { items: response.data.data || [], total: response.data.pagination?.total ?? 0 };
  },

  getOverstockList: async ({ brand = "", page = 1, limit = 50 } = {}) => {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (brand) params.set("brand", brand);
    const response = await api.get(`/inventory/health/overstock/list?${params.toString()}`);
    return { items: response.data.data || [], total: response.data.pagination?.total ?? 0 };
  },

  getCoverage: async ({ maxDays, brand = "", page = 1, limit = 50 } = {}) => {
    const params = new URLSearchParams({ maxDays: String(maxDays), page: String(page), limit: String(limit) });
    if (brand) params.set("brand", brand);
    const response = await api.get(`/inventory/health/coverage/lookup?${params.toString()}`);
    return { items: response.data.data || [], total: response.data.pagination?.total ?? 0 };
  },

  rebuildHealth: async ({ skuCode = null, brand = null, apply = false } = {}) => {
    const response = await api.post("/inventory/health/rebuild", { skuCode, brand, apply });
    return response.data.data;
  },

  // ── Dashboard (M5) ──────────────────────────────────────────────────────
  // One composed, server-cached payload. The client renders it and computes
  // nothing — every figure arrives already derived by M3/M4.
  getDashboard: async ({
    brand = "", category = "", locationCode = "", from = "", to = "", refresh = false,
  } = {}) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries({ brand, category, locationCode, from, to })) {
      if (v) params.set(k, v);
    }
    if (refresh) params.set("refresh", "true");
    const qs = params.toString();
    const response = await api.get(`/inventory/dashboard${qs ? `?${qs}` : ""}`);
    return { ...response.data.data, cached: response.data.cached };
  },

  // ── Reports & snapshots (M6) ────────────────────────────────────────────
  // Read-only. Every figure arrives aggregated from the projections; the
  // client renders and computes nothing.
  getReport: async (reportKey, params = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== "" && v !== null && v !== undefined) qs.set(k, String(v));
    }
    const q = qs.toString();
    const response = await api.get(`/inventory/reports/${reportKey}${q ? `?${q}` : ""}`);
    return response.data.data;
  },

  listSnapshots: async ({ status = "", page = 1, limit = 50 } = {}) => {
    const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (status) qs.set("status", status);
    const response = await api.get(`/inventory/reports/snapshots?${qs.toString()}`);
    return { items: response.data.data || [], total: response.data.pagination?.total ?? 0 };
  },

  createSnapshot: async ({ snapshotDate = null, brand = null, frequency = "adhoc", rebuild = false } = {}) => {
    const response = await api.post("/inventory/reports/snapshots", {
      snapshotDate, brand, frequency, rebuild,
    });
    return response.data.data;
  },

  validateSnapshot: async (runId) => {
    const response = await api.get(`/inventory/reports/snapshots/${encodeURIComponent(runId)}/validate`);
    return response.data.data;
  },

  compareSnapshots: async ({ from, to, brand = "", changedOnly = true, limit = 500 } = {}) => {
    const qs = new URLSearchParams({ from, to, changedOnly: String(changedOnly), limit: String(limit) });
    if (brand) qs.set("brand", brand);
    const response = await api.get(`/inventory/reports/snapshot-comparison?${qs.toString()}`);
    return response.data.data;
  },

  // ── Alerts & notifications (M8) ─────────────────────────────────────────
  // Read plus three lifecycle actions. There is deliberately no createAlert —
  // alerts are raised by the server in response to projection events, never
  // asserted by a client.
  listAlerts: async ({
    status = "", severity = "", category = "", alertType = "", brand = "",
    skuCode = "", activeOnly = true, page = 1, limit = 25,
  } = {}) => {
    const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (status) qs.set("status", status);
    if (severity) qs.set("severity", severity);
    if (category) qs.set("category", category);
    if (alertType) qs.set("alertType", alertType);
    if (brand) qs.set("brand", brand);
    if (skuCode) qs.set("skuCode", skuCode);
    if (!activeOnly) qs.set("activeOnly", "false");
    const r = await api.get(`/inventory/alerts?${qs.toString()}`);
    return {
      items: r.data.data || [],
      total: r.data.pagination?.total ?? 0,
      pages: r.data.pagination?.pages ?? 1,
      counts: r.data.counts || { byStatus: {}, bySeverity: {}, byCategory: {} },
    };
  },

  getAlert: async (alertId) =>
    (await api.get(`/inventory/alerts/${encodeURIComponent(alertId)}`)).data.data,

  acknowledgeAlert: async (alertId) =>
    (await api.post(`/inventory/alerts/${encodeURIComponent(alertId)}/acknowledge`)).data.data,

  resolveAlert: async (alertId, note) =>
    (await api.post(`/inventory/alerts/${encodeURIComponent(alertId)}/resolve`, { note })).data.data,

  closeAlert: async (alertId, note = null) =>
    (await api.post(`/inventory/alerts/${encodeURIComponent(alertId)}/close`, { note })).data.data,

  getAlertStatistics: async () =>
    (await api.get("/inventory/alerts/statistics")).data.data,

  listAlertTypes: async () => (await api.get("/inventory/alerts/types")).data,

  listAlertRules: async () => {
    const r = await api.get("/inventory/alerts/rules");
    return { rules: r.data.data || [], categories: r.data.categories || [], severities: r.data.severities || [] };
  },

  updateAlertRule: async (alertType, patch) =>
    (await api.put(`/inventory/alerts/rules/${encodeURIComponent(alertType)}`, patch)).data.data,

  listAlertNotifications: async ({ limit = 20, unreadOnly = false } = {}) => {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (unreadOnly) qs.set("unreadOnly", "true");
    const r = await api.get(`/inventory/alerts/notifications?${qs.toString()}`);
    return { items: r.data.data || [], unread: r.data.unread ?? 0 };
  },

  markAlertNotificationsRead: async (ids = null) =>
    (await api.post("/inventory/alerts/notifications/read", ids ? { ids } : {})).data,

  // ── Import (M9) ─────────────────────────────────────────────────────────
  listImportTypes: async () => (await api.get("/inventory/imports/types")).data.data || [],

  // Templates and exports are files, so they bypass the JSON client and are
  // fetched as blobs. The auth header still comes from the shared instance.
  downloadImportTemplate: async (importType) => {
    const r = await api.get(`/inventory/imports/templates/${encodeURIComponent(importType)}`, {
      responseType: "blob",
    });
    saveBlob(r.data, `${importType}-template.xlsx`);
  },

  uploadImport: async ({ file, importType, brand = "", locationCode = "", force = false }, onProgress) => {
    const form = new FormData();
    form.append("file", file);
    form.append("importType", importType);
    if (brand) form.append("brand", brand);
    if (locationCode) form.append("locationCode", locationCode);
    if (force) form.append("force", "true");

    const r = await api.post("/inventory/imports", form, {
      // Content-Type is not set here on purpose — axios derives
      // multipart/form-data with the right boundary from the FormData body.
      // The instance-level JSON default that would otherwise win is stripped by
      // the request interceptor in ./api.
      onUploadProgress: onProgress
        ? (e) => onProgress(e.total ? Math.round((e.loaded / e.total) * 100) : 0)
        : undefined,
    });
    return r.data.data;
  },

  getImport: async (jobId) => (await api.get(`/inventory/imports/${encodeURIComponent(jobId)}`)).data.data,

  previewImport: async (jobId, { page = 1, limit = 50, invalidOnly = false } = {}) => {
    const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (invalidOnly) qs.set("invalidOnly", "true");
    const r = await api.get(`/inventory/imports/${encodeURIComponent(jobId)}/preview?${qs.toString()}`);
    return { job: r.data.job, columns: r.data.columns, rows: r.data.rows, pagination: r.data.pagination };
  },

  importErrors: async (jobId, { page = 1, limit = 100, category = "" } = {}) => {
    const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (category) qs.set("category", category);
    const r = await api.get(`/inventory/imports/${encodeURIComponent(jobId)}/errors?${qs.toString()}`);
    return { errors: r.data.errors, byCategory: r.data.byCategory, pagination: r.data.pagination };
  },

  confirmImport: async (jobId) =>
    (await api.post(`/inventory/imports/${encodeURIComponent(jobId)}/confirm`)).data.data,
  resumeImport: async (jobId) =>
    (await api.post(`/inventory/imports/${encodeURIComponent(jobId)}/resume`)).data.data,
  cancelImport: async (jobId, reason = null) =>
    (await api.post(`/inventory/imports/${encodeURIComponent(jobId)}/cancel`, { reason })).data.data,

  /**
   * Answer the MOQ prompt for SKUs an import created.
   *
   * Partial answers are accepted: whatever is not sent stays on the job's
   * pending list, so closing the browser mid-way loses nothing. Returns
   * { applied, errors, pendingMoqSkus } — the remaining list, so the caller
   * does not have to refetch the job to know what is left.
   */
  setImportMoq: async (jobId, entries) => {
    const r = await api.post(
      `/inventory/imports/${encodeURIComponent(jobId)}/moq`,
      { entries },
    );
    return { applied: r.data.applied || [], errors: r.data.errors || [], pendingMoqSkus: r.data.pendingMoqSkus || [] };
  },

  /**
   * Answer the mandatory details for the NEW SKUs a staged import will create.
   *
   * Sent BEFORE the import is confirmed — the server refuses to confirm while
   * any of MOQ, Lead Time, Safety Factor or Box Number is unanswered. Partial
   * answers are saved, so closing the prompt mid-way loses nothing. Returns
   * { applied, errors, newSkus, ready } — `newSkus` is the whole list with the
   * answers on it, and `ready` is whether the import may now be confirmed.
   */
  setImportNewSkuDetails: async (jobId, entries) => {
    const r = await api.post(
      `/inventory/imports/${encodeURIComponent(jobId)}/new-skus`,
      { entries },
    );
    return {
      applied: r.data.applied || [],
      errors: r.data.errors || [],
      newSkus: r.data.newSkus || [],
      ready: Boolean(r.data.ready),
    };
  },

  listImports: async ({ importType = "", status = "", page = 1, limit = 25 } = {}) => {
    const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (importType) qs.set("importType", importType);
    if (status) qs.set("status", status);
    const r = await api.get(`/inventory/imports?${qs.toString()}`);
    return {
      items: r.data.data || [],
      total: r.data.pagination?.total ?? 0,
      pages: r.data.pagination?.pages ?? 1,
      statusCounts: r.data.statusCounts || {},
    };
  },

  // ── Export (M9) ─────────────────────────────────────────────────────────
  listExportTypes: async () => {
    const r = await api.get("/inventory/exports/types");
    return { types: r.data.data || [], formats: r.data.formats || ["xlsx", "csv"] };
  },

  listSnapshotRunsForExport: async () =>
    (await api.get("/inventory/exports/snapshot-runs")).data.data || [],

  runExport: async (exportType, { format = "xlsx", ...filters } = {}) => {
    const qs = new URLSearchParams({ format });
    for (const [k, v] of Object.entries(filters)) if (v) qs.set(k, String(v));
    const r = await api.get(`/inventory/exports/${encodeURIComponent(exportType)}?${qs.toString()}`, {
      responseType: "blob",
    });
    saveBlob(r.data, filenameFrom(r) || `${exportType}.${format}`);
  },

  listExportHistory: async ({ exportType = "", page = 1, limit = 25 } = {}) => {
    const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (exportType) qs.set("exportType", exportType);
    const r = await api.get(`/inventory/exports/history?${qs.toString()}`);
    return { items: r.data.data || [], total: r.data.pagination?.total ?? 0, pages: r.data.pagination?.pages ?? 1 };
  },

  // ── Legacy helper ───────────────────────────────────────────────────────
  // Retained so existing callers keep working. Reads through the ordering-side
  // product endpoint, not the IMS master.
  checkStock: async (productCode) => {
    const product = await productsApi.getByCode(productCode);
    return product ? product.availableStock : 0;
  },
};

export default inventoryApi;
