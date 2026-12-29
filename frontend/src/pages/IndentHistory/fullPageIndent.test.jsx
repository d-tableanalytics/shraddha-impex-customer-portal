import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

/**
 * AN INDENT IS A PAGE, NOT A PANEL — Indent History.
 *
 * The counterpart of pages/OrderHistory/fullPageBooking.test.jsx, pinning the
 * same three things for the indent side: the row opens a URL, Back returns to
 * the listing as it was, and a URL for an indent that is not there says so.
 *
 * One extra thing is pinned here that Booking History did not need: this
 * screen used to re-read its indents unconditionally on mount. Coming back
 * from an indent would have blanked the table and shown a loading state over
 * the list the reader had just left. It asks `ensureIndents` now.
 */

vi.mock("react-hot-toast", () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("../../services/api", () => ({
  api,
  describeRequestFailure: (_e, f) => f,
  refreshAccessToken: vi.fn(),
}));

import { IndentHistory } from "./IndentHistory";
import { IndentDetailPage } from "./IndentDetailPage";
import { useUserStore } from "../../store/userStore";
import { useIndentHistoryStore } from "../../store/indentHistoryStore";
import { resetSessionStores } from "../../store/sessionReset";

const reservation = (n) => ({
  _id: `i${n}`,
  indentNumber: `PI-2026-0000${String(n).padStart(2, "0")}`,
  orderId: `BO-2026-0001${String(n).padStart(2, "0")}`,
  status: "Pending",
  quantity: 5,
  pendingQuantity: 5,
  createdAt: `2026-10-${String((n % 28) + 1).padStart(2, "0")}T10:00:00Z`,
  customerId: { _id: "c1", company: "ABC Motors", shopNumber: "SHOP-9" },
  productId: { code: `SKU-${n}`, brand: "Koken", availableForSale: 0 },
});

/*
 * Twelve indents, so there is a second page to come back to. The listing
 * lists ten to a page, so the last two sit on page 2.
 */
const PENDING = Array.from({ length: 12 }, (_, i) => reservation(i + 1));
const ON_PAGE_1 = "PI-2026-000001";  // a row of the first page
const ON_PAGE_2 = "PI-2026-000011";  // a row only the second page shows

let here = { pathname: "" };
const Where = () => { here = useLocation(); return null; };

const renderApp = async (at = "/orders/indent-history") => {
  render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path="/orders/indent-history" element={<IndentHistory />} />
        <Route path="/orders/indent-history/:indentNumber" element={<IndentDetailPage />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
  await waitFor(() => expect(useIndentHistoryStore.getState().allIndents.length).toBe(12));
};

beforeEach(() => {
  resetSessionStores();
  // The listing's view state is deliberately long-lived — that is what Back
  // relies on — so a test that moves to page 2 would otherwise leave the next
  // one there.
  useIndentHistoryStore.setState({
    page: 1, searchQuery: "", indentsFetchedAt: 0,
    filters: { status: "all", customer: "all", dateOn: "", dateFrom: "", dateTo: "" },
  });
  useUserStore.setState({ user: { _id: "a1", role: "Admin", permissions: ["*"] }, loading: false });
  api.get.mockImplementation((url) => {
    if (url === "/reservations/pending") return Promise.resolve({ data: { data: PENDING } });
    return Promise.resolve({ data: { data: [] } });
  });
});
afterEach(() => vi.restoreAllMocks());

describe("opening an indent", () => {
  test("a row click goes to the indent's own URL and shows it there", async () => {
    await renderApp();
    fireEvent.click(screen.getByText(ON_PAGE_1));

    await waitFor(() => expect(here.pathname).toBe(`/orders/indent-history/${ON_PAGE_1}`));
    expect((await screen.findAllByText(`Indent ${ON_PAGE_1}`)).length).toBeGreaterThan(0);
  });

  test("a bookmark opens the indent directly", async () => {
    await renderApp(`/orders/indent-history/${ON_PAGE_2}`);
    // The page's heading and the record view's, both naming the indent.
    expect((await screen.findAllByText(`Indent ${ON_PAGE_2}`)).length).toBeGreaterThan(0);
  });

  test("an indent that is not there says so, and still offers the way back", async () => {
    await renderApp("/orders/indent-history/PI-NOPE");
    expect(await screen.findByText("Indent not found")).toBeTruthy();
    expect(screen.getByText("Back to Indent History")).toBeTruthy();
  });
});

describe("coming back", () => {
  test("Back returns to the listing, with the page number and search intact", async () => {
    await renderApp();
    act(() => {
      useIndentHistoryStore.getState().setFilters({ status: "Pending" });
      useIndentHistoryStore.setState({ searchQuery: "SKU", page: 2 });
    });

    // A row that only exists on page 2 — which is the point of the test.
    fireEvent.click(await screen.findByText(ON_PAGE_2));
    await waitFor(() => expect(here.pathname).toBe(`/orders/indent-history/${ON_PAGE_2}`));

    fireEvent.click(screen.getByText("Back to Indent History"));
    await waitFor(() => expect(here.pathname).toBe("/orders/indent-history"));

    await waitFor(() => {
      const s = useIndentHistoryStore.getState();
      expect(s.page).toBe(2);
      expect(s.searchQuery).toBe("SKU");
      expect(s.filters.status).toBe("Pending");
    });
  });

  test("returning does not download every indent again", async () => {
    await renderApp();
    const reads = () => api.get.mock.calls.filter(([u]) => u === "/reservations/pending").length;
    const before = reads();

    fireEvent.click(screen.getByText(ON_PAGE_1));
    await waitFor(() => expect(here.pathname).toBe(`/orders/indent-history/${ON_PAGE_1}`));
    fireEvent.click(screen.getByText("Back to Indent History"));
    await waitFor(() => expect(here.pathname).toBe("/orders/indent-history"));

    expect(reads()).toBe(before);
  });

  test("leaving an indent does not leave it selected behind the listing", async () => {
    await renderApp();
    fireEvent.click(screen.getByText(ON_PAGE_1));
    await waitFor(() => expect(useIndentHistoryStore.getState().selectedIndent).toBeTruthy());

    fireEvent.click(screen.getByText("Back to Indent History"));
    await waitFor(() => expect(useIndentHistoryStore.getState().selectedIndent).toBeNull());
  });
});
