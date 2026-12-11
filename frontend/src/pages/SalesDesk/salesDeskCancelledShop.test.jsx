import { describe, test, expect, vi, beforeEach } from "vitest";
import { render as rtlRender, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";

/**
 * Cancelled bookings stay on the desk with their own badge and tab, and the
 * Shop No. column shows the booking's own number, else the customer's.
 */

const api = vi.hoisted(() => ({ getBookings: vi.fn(), getHistory: vi.fn(), getBooking: vi.fn() }));
vi.mock("../../services/sales", () => ({ salesApi: api }));
vi.mock("../../store/userStore", () => ({
  useUserStore: () => ({ user: { role: "Sales", permissions: ["view_all_bookings"] } }),
}));
vi.mock("../../components/drawer/SalesBookingDrawer", () => ({ SalesBookingDrawer: () => null }));

import { SalesDesk, shopNoOf } from "./SalesDesk";
import { useSalesStore } from "../../store/salesStore";
import { queryClient } from "../../lib/queryClient";

const render = (ui) => rtlRender(
  <QueryClientProvider client={queryClient}>
    <MemoryRouter initialEntries={["/sales-desk"]}>{ui}</MemoryRouter>
  </QueryClientProvider>,
);

const base = { date: "2026-11-01", locked: false, poNumber: null, lineCount: 1, totalQuantity: 5 };
const LIVE = { ...base, orderId: "BO-LIVE", shopNumber: "S-12", customerProfile: { customerName: "A" } };
const CANCELLED = { ...base, orderId: "BO-CANC", cancelled: true, customerProfile: { customerName: "B", shopNumber: "P-7" } };

const rowFor = (id) => screen.getByText(id).closest("tr");

describe("Sales Desk — cancelled bookings and Shop No.", () => {
  beforeEach(() => {
    useSalesStore.getState().reset?.();
    useSalesStore.setState({ fetchedAt: 0, scope: "all", search: "" });
    api.getBookings.mockReset();
    api.getBookings.mockResolvedValue({
      data: [LIVE, CANCELLED],
      meta: { total: 2, pendingPo: 1, generated: 0, expired: 0, cancelled: 1 },
    });
  });

  test("a cancelled booking is listed with a Cancelled badge, not PO Pending", async () => {
    render(<SalesDesk />);
    await screen.findByText(CANCELLED.orderId);
    const cancelled = within(rowFor(CANCELLED.orderId));
    expect(cancelled.getByText("Cancelled")).toBeTruthy();
    expect(cancelled.queryByText("PO Pending")).toBeNull();
    expect(within(rowFor(LIVE.orderId)).getByText("PO Pending")).toBeTruthy();
  });

  test("the Cancelled tab asks the server for cancelled bookings", async () => {
    render(<SalesDesk />);
    await screen.findByText(CANCELLED.orderId);
    fireEvent.click(screen.getAllByRole("button", { name: /Cancelled/ })[0]);
    await waitFor(() => expect(api.getBookings.mock.calls.at(-1)[0]).toEqual(
      expect.objectContaining({ status: "cancelled" }),
    ));
  });

  test("Shop No. shows the booking's own number, else the customer's profile", async () => {
    render(<SalesDesk />);
    await screen.findByText(LIVE.orderId);
    expect(within(rowFor(LIVE.orderId)).getByText("S-12")).toBeTruthy();
    expect(within(rowFor(CANCELLED.orderId)).getByText("P-7")).toBeTruthy();
    expect(shopNoOf({})).toBeNull();
  });
});
