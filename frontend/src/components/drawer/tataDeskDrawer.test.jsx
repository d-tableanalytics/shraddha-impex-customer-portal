import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

/**
 * The Sales Desk booking drawer on a Tata booking: the partial-dispatch bar
 * with its live summary, the Original Booking table with Create Partial
 * Dispatch (after the PO, for the picklist permission only), the Partial
 * Dispatches table under it, and a generate that posts to the booking and
 * re-reads it. Regular bookings get none of it.
 */

vi.mock("react-hot-toast", () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("../../services/api", () => ({
  api,
  describeRequestFailure: (_e, f) => f,
  refreshAccessToken: vi.fn(),
}));

import { SalesBookingDrawer } from "./SalesBookingDrawer";
import { useSalesStore } from "../../store/salesStore";
import { useUserStore } from "../../store/userStore";

const split = (seq, quantity, status) => ({
  seq, quantity, status, source: "split", at: `2026-12-0${seq}T06:00:00.000Z`,
  requestedDispatchDate: "2026-12-19T18:30:00.000Z", createdByName: "Sales Person A",
});
const tataBooking = (allocations, over = {}) => ({
  orderId: "BO-2026-000777",
  company: "Tata Motors Ltd",
  customerProfile: { customerName: "Tata Motors", customerCategory: "TATA" },
  status: "PO Received",
  poNumber: "PO-T1",
  poStatus: "PO Generated",
  locked: true,
  indent: { lines: [] },
  pricing: null,
  lines: [{
    id: "l1", skuCode: "TATA-1", productName: "Hex Socket 10mm", bookedQty: 20, confirmedQty: 20, pendingQty: 0,
    status: "PO Received", unitPrice: null, amount: null, allocations,
  }],
  ...over,
});

const renderDrawer = (b) => {
  render(<MemoryRouter><SalesBookingDrawer /></MemoryRouter>);
  act(() => useSalesStore.setState({ selected: b, saving: false }));
};
const asUser = (user) => useUserStore.setState({ user: { _id: "u1", ...user }, loading: false });

describe("a Tata booking on the Sales Desk", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.get.mockResolvedValue({ data: { data: [] } });
  });

  test("after its PO: the live summary and an enabled + Create Partial Dispatch in the Partial Dispatches header", () => {
    asUser({ role: "Admin", permissions: ["*"] });
    renderDrawer(tataBooking([split(1, 12, "Dispatched"), split(2, 5, "PO Received")]));
    const bar = screen.getByTestId("partial-dispatch-bar");
    expect(bar.textContent).toContain("Booked 20");
    expect(bar.textContent).toContain("Dispatched 12");
    expect(bar.textContent).toContain("On picklists 5");
    expect(bar.textContent).toContain("Unallocated 3");
    const partialDispatches = screen.getByTestId("partial-dispatches");
    expect(within(partialDispatches).getByText("Create Partial Dispatch").closest("button").disabled).toBe(false);
    expect(within(screen.getByTestId("original-booking")).queryByText("Create Partial Dispatch")).toBeNull();
    expect(screen.getByText("Partial Dispatches")).toBeTruthy();
    expect(screen.getAllByTestId("picklist-reference").map((n) => n.textContent))
      .toEqual(["BO-2026-000777-PD1", "BO-2026-000777-PD2"]);
  });

  test("before the PO: the summary, and the button shown but disabled", () => {
    asUser({ role: "Admin", permissions: ["*"] });
    renderDrawer(tataBooking([], { locked: false, poNumber: "-", poStatus: "PO Pending" }));
    const bar = screen.getByTestId("partial-dispatch-bar");
    const button = within(screen.getByTestId("partial-dispatches")).getByText("Create Partial Dispatch").closest("button");
    expect(button.disabled).toBe(true);
    expect(button.title).toBe("Available once the PO is raised");
    expect(bar.textContent).toContain("once the PO is raised");
  });

  test("without generate_partial_picklist there is no button", () => {
    asUser({ role: "Sales", permissions: ["view_all_bookings", "manage_orders"] });
    renderDrawer(tataBooking([]));
    expect(screen.queryByText("Create Partial Dispatch")).toBeNull();
  });

  test("a Regular booking has no partial-dispatch bar", () => {
    asUser({ role: "Admin", permissions: ["*"] });
    renderDrawer(tataBooking([], { customerProfile: { customerName: "Reg", customerCategory: "Customer" } }));
    expect(screen.queryByTestId("partial-dispatch-bar")).toBeNull();
    expect(screen.queryByText("Create Partial Dispatch")).toBeNull();
  });

  test("generating 12 of 20 posts against the original booking and re-reads it", async () => {
    asUser({ role: "Admin", permissions: ["*"] });
    const after = tataBooking([split(1, 12, "PO Received")]);
    api.post.mockResolvedValue({ data: { success: true, data: { reference: "BO-2026-000777-PD1", batch: 1 } } });
    api.get.mockImplementation((url) => Promise.resolve({ data: { data: url.startsWith("/sales/bookings/") ? after : [] } }));
    renderDrawer(tataBooking([]));

    fireEvent.click(screen.getByText("Create Partial Dispatch"));
    fireEvent.change(screen.getByLabelText("Quantity for TATA-1"), { target: { value: "12" } });
    expect(screen.getByTestId("remaining-TATA-1").textContent).toBe("8");
    fireEvent.change(screen.getByLabelText("Requested dispatch date"), { target: { value: "2026-12-20" } });
    fireEvent.click(screen.getByText("Generate picklist"));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      "/orders/booking/BO-2026-000777/partial-picklist",
      { lines: [{ lineId: "l1", quantity: 12 }], requestedDispatchDate: "2026-12-20", remarks: undefined },
    ));
    // The booking is re-read: the bar and the history follow without a reload.
    await waitFor(() => expect(screen.getByTestId("partial-dispatch-bar").textContent).toContain("Unallocated 8"));
    expect(screen.getByTestId("picklist-reference").textContent).toBe("BO-2026-000777-PD1");
  });
});
