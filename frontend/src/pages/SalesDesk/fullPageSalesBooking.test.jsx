import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

/**
 * A BOOKING IS A PAGE, NOT A PANEL — the Sales Desk.
 *
 * The desk's record view is the whole job: pricing, line editing, the PO box,
 * allocations, the indent, cancellation. It was being done in a 896px panel
 * over the list it came from. It has its own URL now.
 *
 * What is pinned here is the ROUTING, not the view: the view is the same
 * component the panel rendered (`asPage`), and the suites that cover its
 * actions and permissions still do. The review drawer is stubbed for that
 * reason — it pulls in half the app, and none of it is the question here.
 */

const api = vi.hoisted(() => ({ getBookings: vi.fn(), getHistory: vi.fn(), getBooking: vi.fn() }));
vi.mock("../../services/sales", () => ({ salesApi: api }));
vi.mock("../../store/userStore", () => ({
  useUserStore: () => ({ user: { role: "Sales", permissions: ["view_all_bookings"] } }),
}));
vi.mock("../../components/drawer/SalesBookingDrawer", () => ({
  SalesBookingDrawer: () => <div>review view</div>,
}));
vi.mock("../../components/drawer/BookingHistoryDrawer", () => ({ BookingHistoryDrawer: () => null }));

import { SalesDesk } from "./SalesDesk";
import { SalesBookingPage } from "./SalesBookingPage";
import { useSalesStore } from "../../store/salesStore";
import { queryClient } from "../../lib/queryClient";

const booking = (orderId, customerName) => ({
  orderId,
  customer: "NT Pvt Ltd",
  customerProfile: { customerName, company: "NT Pvt Ltd" },
  createdBy: null,
  date: "2026-11-01",
  locked: false,
  poNumber: null,
  lineCount: 1,
  totalQuantity: 5,
});
const ALL = [booking("BO-2026-000101", "Sharma Auto Parts"), booking("BO-2026-000102", "Nikita Traders")];

let here = { pathname: "" };
const Where = () => { here = useLocation(); return null; };

const renderApp = (at = "/sales") => render(
  <QueryClientProvider client={queryClient}>
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path="/sales" element={<SalesDesk />} />
        <Route path="/sales/bookings/:orderId" element={<SalesBookingPage />} />
      </Routes>
      <Where />
    </MemoryRouter>
  </QueryClientProvider>,
);

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  useSalesStore.getState().reset();
  api.getBookings.mockResolvedValue({ data: ALL, meta: { total: 2, pendingPo: 2, generated: 0 } });
  api.getBooking.mockImplementation(async (orderId) => ({ ...ALL[0], orderId, indent: { lines: [] } }));
});

describe("opening a booking from the desk", () => {
  test("a row click goes to the booking's own URL and reads it there", async () => {
    renderApp();
    fireEvent.click((await screen.findByText("Nikita Traders")).closest("tr"));

    await waitFor(() => expect(here.pathname).toBe("/sales/bookings/BO-2026-000102"));
    await waitFor(() => expect(api.getBooking).toHaveBeenCalledWith("BO-2026-000102"));
    expect(await screen.findByText("review view")).toBeTruthy();
    expect(useSalesStore.getState().selected?.orderId).toBe("BO-2026-000102");
  });

  test("a bookmark opens the booking directly", async () => {
    renderApp("/sales/bookings/BO-2026-000101");
    expect(await screen.findByText("review view")).toBeTruthy();
    expect(api.getBooking).toHaveBeenCalledWith("BO-2026-000101");
  });

  test("a booking that is not there says so, and still offers the way back", async () => {
    api.getBooking.mockResolvedValue(null);
    renderApp("/sales/bookings/BO-NOPE");
    expect(await screen.findByText("Booking not found")).toBeTruthy();
    expect(screen.getByText("Back to Sales Desk")).toBeTruthy();
  });

  test("Back returns to the desk, with its tab and search intact", async () => {
    renderApp();
    await screen.findByText("Nikita Traders");
    useSalesStore.setState({ scope: "pending", search: "nikita", appliedScope: "pending", appliedSearch: "nikita" });

    fireEvent.click(screen.getByText("Nikita Traders").closest("tr"));
    await waitFor(() => expect(here.pathname).toBe("/sales/bookings/BO-2026-000102"));

    fireEvent.click(screen.getByText("Back to Sales Desk"));
    await waitFor(() => expect(here.pathname).toBe("/sales"));
    expect(useSalesStore.getState().scope).toBe("pending");
    expect(useSalesStore.getState().search).toBe("nikita");
  });

  /* The store is global and the desk reads `selected` too. A booking left
     behind would reopen over the desk the next time anything rendered it. */
  test("leaving the page clears the open booking", async () => {
    renderApp();
    fireEvent.click((await screen.findByText("Nikita Traders")).closest("tr"));
    await waitFor(() => expect(useSalesStore.getState().selected).toBeTruthy());

    fireEvent.click(screen.getByText("Back to Sales Desk"));
    await waitFor(() => expect(useSalesStore.getState().selected).toBeNull());
  });
});
