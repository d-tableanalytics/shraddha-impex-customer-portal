import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

/**
 * A BOOKING IS A PAGE, NOT A PANEL — Booking History.
 *
 * The record view used to be a side panel over the table. What this file pins
 * is the three things that changing it could have broken:
 *
 *   1. a row OPENS the booking — at its own URL, which is what makes it
 *      linkable, bookmarkable and reachable from a notification;
 *   2. BACK returns to the listing as the reader left it: same search, same
 *      page. The listing reloads itself on arrival, and before this that
 *      reload reset the page number (see `resetPage` in applyFilters);
 *   3. a URL for a booking that is NOT there says so, which a panel never had
 *      to answer because it could only open over a row already on screen.
 *
 * It does NOT re-test what the view shows: that is the same component the
 * panel rendered, and the suites that covered it still do.
 */

vi.mock("react-hot-toast", () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("../../services/api", () => ({
  api,
  describeRequestFailure: (_e, f) => f,
  refreshAccessToken: vi.fn(),
}));

import { OrderHistory } from "./OrderHistory";
import { BookingDetailPage } from "./BookingDetailPage";
import { useUserStore } from "../../store/userStore";
import { useOrderHistoryStore } from "../../store/orderHistoryStore";
import { resetSessionStores } from "../../store/sessionReset";

const line = (n) => ({
  _id: `r${n}`,
  orderId: `BO-2026-0001${String(n).padStart(2, "0")}`,
  skuCode: `SKU-${n}`,
  brand: "Koken",
  company: "ABC Motors",
  status: "PO Received",
  createdAt: `2026-10-${String((n % 28) + 1).padStart(2, "0")}T10:00:00Z`,
  requestedQty: 5, bookedQty: 5, confirmedQty: 5, pendingQty: 0,
  poNumber: "-", user: "c1",
});

/*
 * Twelve bookings, so there is a second page to come back to. The listing
 * sorts newest first, so page 1 ends at …103 and page 2 holds …102 and …101.
 */
const ORDERS = Array.from({ length: 12 }, (_, i) => line(i + 1));
const NEWEST = "BO-2026-000112";   // first row of page 1
const OLDEST = "BO-2026-000101";   // last row of page 2

let here = { pathname: "" };
const Where = () => { here = useLocation(); return null; };

const renderApp = async (at = "/orders/history") => {
  render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path="/orders/history" element={<OrderHistory />} />
        <Route path="/orders/history/:orderNumber" element={<BookingDetailPage />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
  await waitFor(() => expect(useOrderHistoryStore.getState().allOrders.length).toBe(12));
};

beforeEach(() => {
  resetSessionStores();
  // The listing's view state is deliberately long-lived — that is what Back
  // relies on — so a test that moves to page 2 would otherwise leave the next
  // one there.
  useOrderHistoryStore.setState({
    page: 1, searchQuery: "", ordersFetchedAt: 0,
    filters: { status: "all", customer: "all", dateOn: "", dateFrom: "", dateTo: "" },
  });
  useUserStore.setState({ user: { _id: "a1", role: "Admin", permissions: ["*"] }, loading: false });
  api.get.mockImplementation((url) => {
    if (url === "/orders") return Promise.resolve({ data: { data: ORDERS } });
    if (url === "/reservations/pending") return Promise.resolve({ data: { data: [] } });
    if (url === "/reservations/cancelled-count") return Promise.resolve({ data: { data: { count: 0 } } });
    if (url.includes("/quantity-history")) return Promise.resolve({ data: { data: { entries: [] } } });
    if (url.includes("/timeline")) return Promise.resolve({ data: { data: { timeline: [] } } });
    return Promise.resolve({ data: { data: [] } });
  });
});
afterEach(() => vi.restoreAllMocks());

describe("opening a booking", () => {
  test("a row click goes to the booking's own URL and shows it there", async () => {
    await renderApp();
    fireEvent.click(screen.getByText(NEWEST));

    await waitFor(() => expect(here.pathname).toBe(`/orders/history/${NEWEST}`));
    // The page's heading and the record view's, both naming the booking.
    expect((await screen.findAllByText(`Booking ${NEWEST}`)).length).toBeGreaterThan(0);
  });

  test("a bookmark opens the booking directly", async () => {
    await renderApp(`/orders/history/${OLDEST}`);
    expect((await screen.findAllByText(`Booking ${OLDEST}`)).length).toBeGreaterThan(0);
  });

  test("a booking that is not there says so, and still offers the way back", async () => {
    await renderApp("/orders/history/BO-NOPE");
    expect(await screen.findByText("Booking not found")).toBeTruthy();
    expect(screen.getByText("Back to Booking History")).toBeTruthy();
  });
});

describe("coming back", () => {
  test("Back returns to the listing", async () => {
    await renderApp();
    fireEvent.click(screen.getByText(NEWEST));
    await waitFor(() => expect(here.pathname).toBe(`/orders/history/${NEWEST}`));

    fireEvent.click(screen.getByText("Back to Booking History"));
    await waitFor(() => expect(here.pathname).toBe("/orders/history"));
    expect(await screen.findByText("Track, search and manage bookings in one place.")).toBeTruthy();
  });

  /**
   * The regression this change could most easily have introduced. The listing
   * re-reads its bookings when it mounts, and that read used to call
   * applyFilters(), which reset the page to 1 — so a reader who opened a
   * booking from page 2 came back to page 1 of the list.
   */
  test("the page number and the search survive the round trip", async () => {
    await renderApp();
    act(() => {
      useOrderHistoryStore.getState().setFilters({ status: "PO Received" });
      useOrderHistoryStore.setState({ searchQuery: "SKU", page: 2 });
    });

    // A row that only exists on page 2 — which is the point of the test.
    fireEvent.click(await screen.findByText(OLDEST));
    await waitFor(() => expect(here.pathname).toBe(`/orders/history/${OLDEST}`));
    fireEvent.click(screen.getByText("Back to Booking History"));
    await waitFor(() => expect(here.pathname).toBe("/orders/history"));

    await waitFor(() => {
      const s = useOrderHistoryStore.getState();
      expect(s.page).toBe(2);
      expect(s.searchQuery).toBe("SKU");
      expect(s.filters.status).toBe("PO Received");
    });
  });

  test("leaving a booking does not leave it selected behind the listing", async () => {
    await renderApp();
    fireEvent.click(screen.getByText(NEWEST));
    await waitFor(() => expect(useOrderHistoryStore.getState().selectedOrder).toBeTruthy());

    fireEvent.click(screen.getByText("Back to Booking History"));
    await waitFor(() => expect(useOrderHistoryStore.getState().selectedOrder).toBeNull());
  });
});
