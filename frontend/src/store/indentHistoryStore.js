import { create } from "zustand";
import { reservationsApi } from "../services/reservations";
import { groupMatches } from "../utils/historySearch";

// How long the search box waits for typing to pause before filtering. Until
// then the table shows a spinner, never the previous query's rows.
const SEARCH_DEBOUNCE_MS = 300;
let searchTimer = null;

// Indent statuses come from the Reservation lifecycle, not the Order lifecycle:
// 'Pending'            → nothing could be fulfilled, the whole line is awaiting stock
// 'Partially Confirmed'→ part of the line shipped, the remainder is awaiting stock
// 'Cancelled'          → closed with its booking, or by the desk. Nothing is owed.
// 'Expired'            → closed by the 7-day job because no PO was raised.
//
// The last two are CLOSED. They are listed, and offered in the status filter,
// because an indent that disappears the moment it is cancelled leaves the
// customer asking what became of it with nothing to point at. They are kept
// apart from the open two throughout — a closed indent owes nothing, so it
// never counts toward the quantity tiles and never wears the "In Stock" badge.
export const CLOSED_INDENT_STATUSES = ["Cancelled", "Expired"];
export const OPEN_INDENT_STATUSES = ["Pending", "Partially Confirmed"];
export const INDENT_STATUSES = [...OPEN_INDENT_STATUSES, ...CLOSED_INDENT_STATUSES];

/**
 * How each stored status is WORDED on screen.
 *
 * Only 'Expired' differs, and it matters: on its own the word says nothing
 * about what expired, and the whole point of keeping it apart from 'Cancelled'
 * is that one is the seven-day PO deadline lapsing and the other is somebody's
 * decision. The stored value is untouched — it is what the filter compares
 * against and what the server writes.
 */
export const INDENT_STATUS_LABELS = { Expired: "PO Expired" };

/** Is this line (or indent) closed? */
export const isClosedIndent = (status) => CLOSED_INDENT_STATUSES.includes(status);

// Groups the flat pending rows (one per SKU) that came from the same booking
// confirmation into a single indent, mirroring how a booking row in Booking
// History represents several underlying line items.
//
// Rows without an indentNumber are legacy/ungrouped and each stand alone.
//
// EXPORTED for `indentCustomerName.test.js`. It resolves the Customer Name the
// way Booking History does, and that resolution has already been got wrong once
// on the booking side — so it is worth being able to test without standing a
// zustand store and a fetch up around it.
export const groupIndents = (items) => {
  const byIndent = new Map();
  const rows = [];

  for (const item of items) {
    if (!item.indentNumber) {
      rows.push({ indentNumber: null, lines: [item] });
      continue;
    }
    if (!byIndent.has(item.indentNumber)) byIndent.set(item.indentNumber, []);
    byIndent.get(item.indentNumber).push(item);
  }
  for (const [indentNumber, lines] of byIndent) rows.push({ indentNumber, lines });

  return rows.map(({ indentNumber, lines }) => {
    /*
     * OPEN lines are the indent; CLOSED ones are its history.
     *
     * Every figure below is derived from the open lines, so adding cancelled
     * ones to the response could not change what an indent with open lines
     * reports — `openLines` is `lines` for every row this screen showed before.
     * A fully closed indent is the new case and is handled explicitly.
     */
    const openLines = lines.filter((l) => !isClosedIndent(l.status));
    const cancelled = openLines.length === 0 && lines.length > 0;
    // The row the group's own facts are read off. The first OPEN line, so a
    // part-cancelled indent is described by what is still live on it rather
    // than by whichever line happened to be cancelled first.
    const primary = openLines[0] || lines[0];
    /*
     * What is still owed — and, for an indent that is wholly closed, what WAS
     * on it when it closed.
     *
     * A closed indent reporting 0 would read as "this indent was for nothing",
     * which is not what happened: it was for these units and they were called
     * off. The Cancelled badge is what says they are no longer owed, and the
     * quantity tiles exclude closed indents entirely so nothing double-counts.
     */
    const totalQuantity = (cancelled ? lines : openLines)
      .reduce((n, l) => n + (l.pendingQuantity || 0), 0);
    // A line can be restored once live stock covers its outstanding quantity.
    // Closed lines are not waiting for anything, so they are not counted.
    const readyLines = openLines.filter(
      (l) => (l.product?.availableStock || 0) >= (l.pendingQuantity || 0),
    ).length;

    return {
      // Grouped rows key on the indent number; ungrouped ones fall back to the
      // reservation _id so selection and React keys stay unique either way.
      id: indentNumber || primary._id,
      indentNumber,
      poNumber: primary.poNumber || null,
      // The booking this indent was raised alongside, or null when it stands
      // alone. Server-reported — see the mapping above.
      bookingId: primary.bookingId || null,
      standalone: lines.every((l) => l.standalone),
      date: primary.updatedAt || null,
      // The booking behind this indent, for the export's Booking Date column.
      bookingDate: primary.bookingDate || null,
      /**
       * The display name, and what the customer FILTER matches on.
       *
       * Left exactly as it was: the toolbar's customer dropdown and the search
       * box both key on this string, so changing what it resolves to would
       * silently change which indents a saved filter selects. The columns below
       * are additive.
       */
      customer: primary.customer?.name || "—",
      customerProfile: primary.customerProfile || null,

      /**
       * WHO the customer is, resolved exactly as services/orders.js resolves it
       * for Booking History.
       *
       * The fallback order is copied deliberately, not approximated. That file
       * writes out at length why `customerName` must never fall back to the
       * company: for any account whose master record has no Customer Name, a
       * company fallback quietly fills the cell, the "show the company too"
       * line is then suppressed for being identical, and two customers at one
       * company become indistinguishable. Indent History showed precisely that
       * — its single `customer` string falls back to company and then to the
       * login email — which is what this splits apart.
       *
       * So: the contact name is the fallback here, because it still identifies
       * a PERSON, and a dash is the answer when neither exists. An honest blank
       * tells the admin the master record needs filling in; a company name in a
       * Customer Name column does not.
       */
      customerName:
        primary.customerProfile?.customerName
        || primary.customerProfile?.contactName
        || null,
      /** Kept separate so a screen can show both when they differ. */
      customerCompany: primary.customerProfile?.company || null,
      /**
       * The customer's Shop No., for the column and the search box.
       *
       * From the master record, and only from there: a reservation carries no
       * snapshot of the shop the way an order row does, so there is nothing
       * else to read. Named `shopNumber` so `shopNumberOf()` — the resolver
       * the Sales Desk and Booking History share — picks it up unchanged.
       */
      shopNumber: primary.customerProfile?.shopNumber || null,
      customerLocation: primary.customerProfile?.location || null,
      customerPhone: primary.customerProfile?.phone || null,
      status: primary.status,
      /**
       * This indent is closed — cancelled with its booking, cancelled by the
       * desk, or expired. The table badges it and the drawer offers no action
       * on it; `status` above carries WHICH of those it was.
       */
      cancelled,
      // When and why, where the server recorded them. Null on an open indent,
      // and on a closed one whose reason was never given.
      cancelledAt: cancelled ? (primary.cancelledAt || null) : null,
      cancellationReason: cancelled ? (primary.cancellationReason || null) : null,
      lines,
      itemCount: lines.length,
      totalQuantity,
      readyLines,
      // Fully restorable indents are the ones an admin can action right now.
      // A closed indent is never one of them, whatever the stock position.
      allReady: openLines.length > 0 && readyLines === openLines.length,
    };
  });
};

/*
 * The tiles count what is STILL OWED, which is what they have always counted.
 *
 * Cancelled indents now arrive in the same list, so every figure here is taken
 * over the open rows only — otherwise "Total Qty" would start including units
 * nobody owes anyone, and the tile would quietly change meaning the day this
 * shipped. `cancelled` is its own figure beside them, for the same reason: it
 * is a different question, and answering it inside the others answers neither.
 */
const computeMetrics = (rows) => {
  const open = rows.filter((r) => !r.cancelled);
  const lines = open.flatMap((r) => r.lines);
  return {
    total: open.length,
    lines: lines.length,
    totalQty: lines.reduce((n, l) => n + (l.pendingQuantity || 0), 0),
    pending: open.filter((r) => r.status === "Pending").length,
    partial: open.filter((r) => r.status === "Partially Confirmed").length,
    ready: open.filter((r) => r.allReady).length,
    cancelled: rows.filter((r) => r.cancelled).length,
  };
};

/** How long an indent list stays good enough to reuse. As ORDERS_FRESH_MS. */
export const INDENTS_FRESH_MS = 30_000;

export const useIndentHistoryStore = create((set, get) => ({
  allIndents: [],
  indents: [],
  filters: { status: "all", customer: "all", dateOn: "", dateFrom: "", dateTo: "" },
  searchQuery: "",
  // True from the first keystroke until the results for it are on screen.
  searching: false,
  sortBy: "date",
  sortOrder: "desc",
  page: 1,
  limit: 10,
  selectedIndent: null,
  selectedIds: [],
  metrics: { total: 0, lines: 0, totalQty: 0, pending: 0, partial: 0, ready: 0, cancelled: 0 },
  // Starts true so the table paints skeleton rows rather than flashing
  // "no indents" before the first fetch resolves.
  loading: true,
  error: null,
  // When the indents on hand were read (0 = must be re-read before reuse).
  indentsFetchedAt: 0,

  fetchIndents: async () => {
    set({ loading: true, error: null });
    try {
      // `includeCancelled`: this screen keeps showing an indent after it is
      // cancelled. The selection list asks the same endpoint WITHOUT it and is
      // unaffected — see reservationsApi.getPending.
      const raw = await reservationsApi.getPending({ includeCancelled: true });
      // Reuse the same mapping the cart store applies to pending reservations.
      const items = raw.map((r) => {
        const p = r.productId || {};
        const c = r.customerId || {};
        return {
          _id: r._id,
          id: r.reservationId,
          status: r.status,
          indentNumber: r.indentNumber || null,
          poNumber: r.poNumber || null,
          // Reported by the server, which checks the orders collection. It is
          // null for a standalone indent — one raised with no booking behind
          // it — and must NOT be derived from the indent number here: the two
          // ids share a sequence whether or not a booking was ever created.
          bookingId: r.bookingId || null,
          standalone: r.standalone === true,
          pendingQuantity: r.quantity,
          updatedAt: r.updatedAt,
          // Set when the line was closed — cancelled with its booking, by the
          // desk, or by the 7-day job. Null while it is still open.
          cancelledAt: r.cancelledAt || null,
          cancellationReason: r.cancellationReason || null,
          // The promised availability date, so the drawer can show and edit it.
          scheduledDate: r.scheduledDate || null,
          scheduleNote: r.scheduleNote || null,
          customer:
            typeof c === "object"
              ? { name: c.name || c.company || c.email || "—" }
              : { name: "—" },
          // The customer's master details, in the same shape a booking's
          // `customerProfile` arrives in — so the History exports can read both
          // through one helper. Display is untouched: the tables and the drawer
          // still show `customer.name`.
          customerProfile:
            typeof c === "object"
              ? {
                customerName: c.customerName || null,
                company: c.company || null,
                contactName: c.user || null,
                shopNumber: c.shopNumber || null,
                location: c.location || null,
                // The contact pair Indent History prints under the customer
                // name, exactly as Booking History does.
                phone: c.phone || null,
                customerCategory: c.customerCategory || null,
              }
              : null,
          // The date of the BOOKING this indent was raised alongside, reported
          // by the server. Null for a standalone indent, and never the same
          // thing as `updatedAt`, which moves whenever a line is touched.
          bookingDate: r.bookingDate || null,
          product: {
            id: p._id || r.productId,
            code: r.skuCode,
            msilCode: r.msilCode,
            category: Array.isArray(p.category) ? p.category.join(", ") : (p.category || "—"),
            brand: p.brand || "—",
            availableStock: p.availableForSale !== undefined ? p.availableForSale : 0,
          },
        };
      });

      const rows = groupIndents(items);
      set({
        allIndents: rows, indents: rows, metrics: computeMetrics(rows),
        loading: false, indentsFetchedAt: Date.now(),
      });
      get().applyFilters({ resetPage: false });
    } catch (err) {
      set({ error: err.message || "Failed to fetch indents", loading: false });
    }
  },

  /**
   * @param {object}  [opts]
   * @param {boolean} [opts.resetPage]  Go back to page 1. True for every user
   *        action that changes the query; false for a reload of the same one —
   *        a refresh must not tip somebody looking at page 4 back to page 1.
   */
  applyFilters: ({ resetPage = true } = {}) => {
    const { allIndents, filters, searchQuery, sortBy, sortOrder } = get();
    let result = [...allIndents];

    if (searchQuery) {
      // Searching a SKU surfaces every indent that contains it, wherever in the
      // group it sits. Shared with Booking History rather than kept here — the
      // two boxes are the same question and previously gave different answers,
      // this one understanding SKU codes and that one not. See
      // utils/historySearch.js; MSIL codes are matched as well now.
      result = result.filter((r) => groupMatches(
        // `shopNumber` is the value the Shop No. column renders, so the box and
        // the table can never disagree about which indents match.
        [r.indentNumber, r.bookingId, r.poNumber, r.customer, r.shopNumber],
        r.lines,
        searchQuery,
      ));
    }

    if (filters.status !== "all") result = result.filter((r) => r.status === filters.status);
    if (filters.customer !== "all") result = result.filter((r) => r.customer === filters.customer);

    // Local-midnight boundary for a "YYYY-MM-DD" input; parsing the string with
    // new Date() would give UTC midnight and shift the day in some timezones.
    const dayStart = (ymd) => {
      const [y, m, d] = ymd.split("-").map(Number);
      return new Date(y, m - 1, d).getTime();
    };
    const DAY_MS = 24 * 60 * 60 * 1000;

    // A single-day filter takes precedence over the range when both are set.
    if (filters.dateOn) {
      const start = dayStart(filters.dateOn);
      result = result.filter((r) => {
        const t = new Date(r.date).getTime();
        return t >= start && t < start + DAY_MS;
      });
    } else {
      if (filters.dateFrom) {
        const start = dayStart(filters.dateFrom);
        result = result.filter((r) => new Date(r.date).getTime() >= start);
      }
      if (filters.dateTo) {
        const end = dayStart(filters.dateTo) + DAY_MS;
        result = result.filter((r) => new Date(r.date).getTime() < end);
      }
    }

    result.sort((a, b) => {
      let cmp = 0;
      if (sortBy === "date") cmp = new Date(a.date).getTime() - new Date(b.date).getTime();
      if (sortBy === "qty") cmp = a.totalQuantity - b.totalQuantity;
      if (sortBy === "status") cmp = String(a.status || "").localeCompare(String(b.status || ""));
      return sortOrder === "asc" ? cmp : -cmp;
    });

    set(resetPage ? { indents: result, page: 1 } : { indents: result });
  },

  // The input updates immediately; the filter runs once typing pauses. Every
  // indent is matched line by line, so filtering on each keystroke kept the
  // last query's rows on screen while it caught up.
  setSearchQuery: (query) => {
    set({ searchQuery: query, searching: true });
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      get().applyFilters();
      set({ searching: false });
    }, SEARCH_DEBOUNCE_MS);
  },
  setFilters: (newFilters) => {
    set((state) => ({ filters: { ...state.filters, ...newFilters } }));
    get().applyFilters();
  },
  setSort: (sortBy, sortOrder) => {
    set({ sortBy, sortOrder });
    get().applyFilters();
  },
  setPage: (page) => set({ page }),
  setSelectedIndent: (indent) => set({ selectedIndent: indent }),

  /**
   * On opening the screen: reuse a recent list rather than re-reading it.
   *
   * The counterpart of orderHistoryStore.ensureOrders, and here for the same
   * reason: coming BACK from an indent's own page must land on the list the
   * reader left — same filters, same search, same page — and an unconditional
   * re-read would blank the table and reset it.
   */
  ensureIndents: (maxAgeMs = INDENTS_FRESH_MS) => {
    const { indentsFetchedAt } = get();
    if (indentsFetchedAt && Date.now() - indentsFetchedAt < maxAgeMs) return Promise.resolve();
    return get().fetchIndents();
  },

  toggleSelectId: (id) =>
    set((state) => ({
      selectedIds: state.selectedIds.includes(id)
        ? state.selectedIds.filter((x) => x !== id)
        : [...state.selectedIds, id],
    })),
  toggleSelectAll: () =>
    set((state) => {
      const ids = state.indents.map((r) => r.id);
      const allSelected = ids.length > 0 && ids.every((id) => state.selectedIds.includes(id));
      return { selectedIds: allSelected ? [] : ids };
    }),
  clearSelection: () => set({ selectedIds: [] }),

  // Admin: move one indent line back into the customer's selection list.
  scheduleLines: async (items) => {
    try {
      const res = await reservationsApi.schedule(items);
      await get().fetchIndents();
      // Keep an open drawer in sync with the refreshed data.
      const open = get().selectedIndent;
      if (open) {
        const updated = get().allIndents.find((r) => r.id === open.id);
        set({ selectedIndent: updated || null });
      }
      return { success: true, message: res.message, data: res.data };
    } catch (err) {
      return { success: false, error: err.response?.data?.message || err.message };
    }
  },

  // restoreLine() lived here to back the drawer's "To Selection List" action.
  // That action has been removed: an indent moves to the customer's selection
  // list automatically once stock covers it, so there is nothing left to
  // trigger by hand.

  refresh: async () => {
    // A pending search would re-filter for the query being cleared here.
    clearTimeout(searchTimer);
    searchTimer = null;
    set({
      searching: false,
      filters: { status: "all", customer: "all", dateOn: "", dateFrom: "", dateTo: "" },
      searchQuery: "",
      sortBy: "date",
      sortOrder: "desc",
      page: 1,
    });
    await get().fetchIndents();
  },
}));
