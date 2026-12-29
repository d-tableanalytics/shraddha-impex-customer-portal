import { create } from "zustand";
import { inventoryApi } from "../services/inventory";

/**
 * Inventory dashboard state (IMS Module M5).
 *
 * Holds the server's composed payload verbatim. No figure is derived here — not
 * a band, not a percentage, not a total. The dashboard renders what M3 and M4
 * computed, and anything it recomputed client-side would eventually disagree
 * with the screens that read the projections directly.
 */

const isoDaysAgo = (days) => {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().slice(0, 10);
};

const initialFilters = () => ({
  brand: "",
  category: "",
  // The date range narrows the activity feed only — health and balances are
  // current-state projections with no time dimension.
  from: isoDaysAgo(30),
  to: "",
});

let categorySeq = 0;

export const useDashboardStore = create((set, get) => ({
  data: null,
  loading: true,
  refreshing: false,
  error: null,
  cached: false,

  filters: initialFilters(),
  categories: [],

  setFilters: async (patch) => {
    const prevBrand = get().filters.brand;
    set((state) => ({ filters: { ...state.filters, ...patch } }));

    // Brand and Category are dependent: a brand change re-scopes the category
    // list to that brand (or back to every allowed brand's categories, for
    // "All brands"), and a category the new brand doesn't have is cleared
    // rather than left selected and silently filtering nothing.
    if ("brand" in patch && patch.brand !== prevBrand) {
      const outcome = await get().fetchCategories(patch.brand);
      // A later brand change overtook this one; it refetches for itself.
      if (outcome === "stale") return;
      // Only a list that actually loaded may clear the choice — a failed
      // request says nothing about which categories the brand has.
      const { category } = get().filters;
      if (outcome === "ok" && category && !get().categories.includes(category)) {
        set((state) => ({ filters: { ...state.filters, category: "" } }));
      }
    }

    get().fetchDashboard();
  },

  resetFilters: () => {
    set({ filters: initialFilters() });
    get().fetchCategories();
    get().fetchDashboard();
  },

  fetchDashboard: async ({ refresh = false } = {}) => {
    // A manual refresh keeps the current view on screen rather than blanking it
    // back to skeletons — the data is already there and still valid.
    set(refresh ? { refreshing: true, error: null } : { loading: true, error: null });
    try {
      const data = await inventoryApi.getDashboard({ ...get().filters, refresh });
      set({ data, cached: data.cached, loading: false, refreshing: false });
    } catch (err) {
      set({
        loading: false,
        refreshing: false,
        error: err.response?.data?.message || err.message || "Failed to load the dashboard",
      });
    }
  },

  /**
   * The category list, scoped to `brand` (or every allowed brand when empty).
   * Resolves "ok", "failed", or "stale" when a newer request superseded this
   * one — whose answer is then dropped, so quick brand switches cannot leave
   * one brand's categories under another.
   */
  fetchCategories: async (brand) => {
    const seq = ++categorySeq;
    try {
      const list = await inventoryApi.getCategories(brand);
      if (seq !== categorySeq) return "stale";
      set({ categories: list });
      return "ok";
    } catch {
      if (seq !== categorySeq) return "stale";
      // Non-blocking: the filter simply stays empty.
      set({ categories: [] });
      return "failed";
    }
  },
}));
