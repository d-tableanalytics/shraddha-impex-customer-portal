import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

/**
 * The booking drawer's Customer Name card shows the Shop No. — the one stamped
 * on the booking, else the customer profile's (same as the Sales Desk column).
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

const BOOKING = {
  orderId: "BO-2026-000290",
  user: "64aaaaaaaaaaaaaaaaaaaaaa",
  customer: "Maruti Suzuki India Limited",
  customerProfile: { customerName: "Sidhanshu", company: "Maruti Suzuki India Limited", shopNumber: "P-7" },
  createdBy: null,
  status: "PO Pending",
  poNumber: "-",
  locked: false,
  indent: { lines: [] },
  pricing: null,
  lines: [{ id: "l1", skuCode: "SKU-1", confirmedQty: 2, pendingQty: 0, unitPrice: null, amount: null }],
};

const open = (booking) => act(() => useSalesStore.setState({ selected: booking, pricing: null }));
const shopLine = () => screen.getByText(/^Shop No\.:/);

describe("Customer Name card — Shop No.", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSalesStore.getState().reset();
    api.get.mockResolvedValue({ data: { data: [] } });
    useUserStore.setState({ user: { _id: "a1", role: "Admin", permissions: ["*"] }, loading: false });
  });

  test("falls back to the customer profile's shop number", async () => {
    render(<MemoryRouter><SalesBookingDrawer /></MemoryRouter>);
    open(BOOKING);
    await screen.findByText("Sidhanshu");
    expect(shopLine().textContent).toBe("Shop No.: P-7");
  });

  test("prefers the shop number stamped on the booking", async () => {
    render(<MemoryRouter><SalesBookingDrawer /></MemoryRouter>);
    open({ ...BOOKING, shopNumber: "S-12" });
    await screen.findByText("Sidhanshu");
    expect(shopLine().textContent).toBe("Shop No.: S-12");
  });

  test("shows a dash when there is none", async () => {
    render(<MemoryRouter><SalesBookingDrawer /></MemoryRouter>);
    open({ ...BOOKING, customerProfile: { ...BOOKING.customerProfile, shopNumber: null } });
    await screen.findByText("Sidhanshu");
    expect(shopLine().textContent).toBe("Shop No.: —");
  });
});
