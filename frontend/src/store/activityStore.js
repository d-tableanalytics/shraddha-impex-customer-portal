import { create } from "zustand";
import { inventoryApi } from "../services/inventory";

/**
 * Activity Log state.
 *
 * Two modes, one store:
 *   no SKU chosen  → the cross-SKU feed, so the screen is never empty
 *   a SKU chosen   → that SKU's own history, plus its live stock position
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY "LOAD MORE" AND NOT PAGE NUMBERS
 * ─────────────────────────────────────────────────────────────────────────
 * The feed shows one row per BUSINESS TRANSACTION, with the underlying ledger
 * movements nested inside it. A transaction is made of a variable number of
 * records drawn from six collections, so "how many transactions are there in
 * total" cannot be answered without reading the whole history — and a page
 * count built on an estimate is a page count that sends people to an empty
 * page 9.
 *
 * So the screen asks for N transactions and the server says whether anything
 * older exists. "Load more" raises N. That is exact, it cannot duplicate a row
 * or skip one, and the ordering is stable because the server's sort is a total
 * order (activity.service.js byNewestFirst). The brief allows either; this is
 * the one that cannot lie.
 */

export const RECENT_LIMIT = 40;
/** Each "Load more" adds another window of this size. */
export const LOAD_MORE_STEP = 40;
/** Beyond this, the answer is an export, not a longer page. */
const MAX_WINDOW = 400;

const initialFilters = () => ({
  activityType: "",
  /** Free text over SKU code and product name. */
  search: "",
  /** Free text over customer name, company or email. */
  customer: "",
  /** A booking id, PO number or indent number — partial is fine. */
  reference: "",
  userId: "",
  from: "",
  to: "",
});

export const useActivityStore = create((set, get) => ({
  // The SKU in focus. Empty string means the cross-SKU feed.
  skuCode: "",
  item: null,

  records: [],
  summary: null,
  /** Physical / Reserved / Available / Pending Indent, as the cards show them. */
  position: null,
  /** How far the availability reconstruction reached, and whether it balances. */
  trail: null,

  total: 0,
  groups: 0,
  hasMore: false,
  loading: true,
  /** True only while a "Load more" is in flight, so the table is not blanked. */
  loadingMore: false,
  error: null,
  exporting: false,

  /** How many transactions are being asked for. Raised by "Load more". */
  limit: RECENT_LIMIT,

  activityTypes: [],
  skuOptions: [],
  skuSearchLoading: false,

  filters: initialFilters(),

  setFilters: (patch) => {
    // Any filter change starts the window again: keeping a 200-row window open
    // across a filter change makes the first page of the new result arrive
    // with 200 rows, which reads as the filter having done nothing.
    set((state) => ({ filters: { ...state.filters, ...patch }, limit: RECENT_LIMIT }));
    get().fetch();
  },

  resetFilters: () => {
    set({ filters: initialFilters(), limit: RECENT_LIMIT });
    get().fetch();
  },

  loadMore: () => {
    const next = Math.min(get().limit + LOAD_MORE_STEP, MAX_WINDOW);
    if (next === get().limit) return;
    set({ limit: next, loadingMore: true });
    get().fetch({ keepRows: true });
  },

  /**
   * Focus a SKU, or clear the focus.
   *
   * Clears the previous SKU's cards immediately rather than leaving them on
   * screen under a new heading — a stale "Available 412" beside another SKU's
   * rows is worse than a blank space, and on this screen it is the number
   * somebody is about to quote to a customer.
   */
  selectSku: (skuCode) => {
    set({
      skuCode: skuCode || "",
      item: null,
      summary: null,
      position: null,
      trail: null,
      records: [],
      limit: RECENT_LIMIT,
    });
    get().fetch();
  },

  fetch: async ({ keepRows = false } = {}) => {
    const { skuCode, filters, limit } = get();
    set({ loading: !keepRows, error: null });
    try {
      // One row per business transaction. The flat feed is still what the
      // Stock Ledger reads; this screen asks for the grouped one.
      const query = { ...filters, limit, page: 1, group: "transaction" };

      if (!skuCode) {
        const result = await inventoryApi.listActivity(query);
        set({
          records: result.records,
          total: result.total,
          groups: result.groups ?? result.records.length,
          hasMore: result.hasMore,
          trail: result.trail,
          item: null,
          summary: null,
          position: null,
          loading: false,
          loadingMore: false,
        });
        return;
      }

      // The history and its position are one question, so they are one wait.
      // The header must not show an available figure before the rows that
      // explain it, or the other way round.
      const [result, summary] = await Promise.all([
        inventoryApi.getSkuActivity(skuCode, query),
        inventoryApi
          .getSkuActivitySummary(skuCode, { from: filters.from, to: filters.to })
          // The summary is a convenience; the history is the screen. A failure
          // here hides a panel, it does not empty the page.
          .catch(() => null),
      ]);
      set({
        records: result.records,
        item: result.item,
        total: result.total,
        groups: result.groups ?? result.records.length,
        hasMore: result.hasMore,
        trail: result.trail,
        summary,
        position: summary?.position ?? null,
        loading: false,
        loadingMore: false,
      });
    } catch (err) {
      set({
        records: [], total: 0, groups: 0, hasMore: false, summary: null,
        position: null, trail: null, loading: false, loadingMore: false,
        error: err.response?.data?.message || err.message || "Failed to load the activity log",
      });
    }
  },

  /**
   * The workbook, with the filters that are on screen.
   *
   * Only ever for ONE SKU: an unscoped export of every item's history is a
   * bulk extract, not a report, and the endpoint is scoped the same way.
   */
  exportActivity: async () => {
    const { skuCode, filters } = get();
    if (!skuCode) return false;
    set({ exporting: true });
    try {
      await inventoryApi.exportSkuActivity(skuCode, filters);
      return true;
    } catch (err) {
      set({ error: err.response?.data?.message || "The export could not be built." });
      return false;
    } finally {
      set({ exporting: false });
    }
  },

  fetchActivityTypes: async () => {
    try {
      set({ activityTypes: await inventoryApi.getActivityTypes() });
    } catch {
      // Non-blocking: the type filter simply stays empty.
      set({ activityTypes: [] });
    }
  },

  searchSkus: async (search) => {
    set({ skuSearchLoading: true });
    try {
      set({ skuOptions: await inventoryApi.listActivitySkus({ search }), skuSearchLoading: false });
    } catch {
      set({ skuOptions: [], skuSearchLoading: false });
    }
  },
}));

export default useActivityStore;
