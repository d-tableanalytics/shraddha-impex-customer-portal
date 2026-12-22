import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

/**
 * Save from the edited row (Sales Desk, All Bookings).
 *
 * Changing a quantity shows a Save button in THAT row, so the desk does not
 * have to scroll to the footer. It is the footer's Save changes - one request
 * carrying every line - and disappears once the booking matches the draft.
 */

vi.mock("react-hot-toast", () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("../../services/api", () => ({
  api,
  describeRequestFailure: (_e, f) => f,
  refreshAccessToken: vi.fn(),
}));

import toast from "react-hot-toast";
import { SalesBookingDrawer } from "./SalesBookingDrawer";
import { useSalesStore } from "../../store/salesStore";
import { useUserStore } from "../../store/userStore";

const booking = (over = {}) => ({
  orderId: "BO-2026-000001",
  company: "ABC Motors",
  status: "PO Received",
  poNumber: "-",
  locked: false,
  indent: { lines: [] },
  pricing: null,
  lines: [
    { id: "l1", skuCode: "SKU-1", confirmedQty: 2, pendingQty: 0 },
    { id: "l2", skuCode: "SKU-2", confirmedQty: 3, pendingQty: 0 },
  ],
  ...over,
});

const ROW_SAVE = /^Save changes \(/;

const renderDrawer = (b) => {
  render(<MemoryRouter><SalesBookingDrawer /></MemoryRouter>);
  act(() => useSalesStore.setState({ selected: b, saving: false }));
};

/** The All Bookings row for a SKU. */
const rowOf = (sku) => screen.getByDisplayValue(sku).closest("tr");
const qtyOf = (sku) => within(rowOf(sku)).getByRole("spinbutton");

describe("Save from the edited row", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUserStore.setState({ user: { _id: "a1", role: "Admin", permissions: ["*"] }, loading: false });
    api.get.mockResolvedValue({ data: { data: [] } });
  });

  test("no row offers Save until something changes", () => {
    renderDrawer(booking());
    expect(screen.queryByRole("button", { name: ROW_SAVE })).toBeNull();
  });

  test("editing a quantity shows Save in that row only", () => {
    renderDrawer(booking());
    fireEvent.change(qtyOf("SKU-1"), { target: { value: "5" } });

    expect(within(rowOf("SKU-1")).getByRole("button", { name: "Save changes (SKU-1)" })).toBeTruthy();
    expect(within(rowOf("SKU-2")).queryByRole("button", { name: ROW_SAVE })).toBeNull();
  });

  test("typing the saved quantity back hides it again", () => {
    renderDrawer(booking());
    fireEvent.change(qtyOf("SKU-1"), { target: { value: "5" } });
    fireEvent.change(qtyOf("SKU-1"), { target: { value: "2" } });
    expect(screen.queryByRole("button", { name: ROW_SAVE })).toBeNull();
  });

  test("the row's Save sends the whole booking, like the footer, and then goes away", async () => {
    const saved = booking({
      lines: [
        { id: "l1", skuCode: "SKU-1", confirmedQty: 5, pendingQty: 0 },
        { id: "l2", skuCode: "SKU-2", confirmedQty: 3, pendingQty: 0 },
      ],
    });
    api.put.mockResolvedValue({ data: { success: true, data: saved, changes: [{ type: "quantity" }] } });
    renderDrawer(booking());

    fireEvent.change(qtyOf("SKU-1"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes (SKU-1)" }));

    await waitFor(() => expect(api.put).toHaveBeenCalledWith(
      "/sales/bookings/BO-2026-000001/items",
      { lines: [{ id: "l1", skuCode: "SKU-1", quantity: 5 }, { id: "l2", skuCode: "SKU-2", quantity: 3 }] },
    ));
    await waitFor(() => expect(screen.queryByRole("button", { name: ROW_SAVE })).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("Booking updated — inventory adjusted.");
  });

  test("the same checks as the footer: an invalid quantity is refused, nothing sent", () => {
    renderDrawer(booking());
    fireEvent.change(qtyOf("SKU-1"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes (SKU-1)" }));
    expect(toast.error).toHaveBeenCalledWith("Quantity for SKU-1 must be a whole number above zero.");
    expect(api.put).not.toHaveBeenCalled();
  });

  test("a booking the user may not amend has no row Save", () => {
    // Locked after the PO, and a desk user without the post-PO amend or
    // override permission: the quantities are read-only for them.
    useUserStore.setState({ user: { _id: "s1", role: "Sales", permissions: ["view_all_bookings", "edit_booking_pre_po"] }, loading: false });
    renderDrawer(booking({ locked: true, status: "PO Raised", poNumber: "PO-1" }));
    expect(screen.queryAllByRole("spinbutton").every((i) => i.disabled)).toBe(true);
    expect(screen.queryByRole("button", { name: ROW_SAVE })).toBeNull();
  });
});
