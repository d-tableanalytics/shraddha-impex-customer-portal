import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, act, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

/**
 * THE DESK FOLLOWS A CONVERSION MADE SOMEWHERE ELSE.
 *
 * An indent becomes booked stock without anyone touching this screen: a
 * shipment lands and the FIFO pass converts it, or the Import Team assigns it
 * on Indent Stock Assignment. Until the server started announcing it
 * (`indent:converted`), the drawer went on showing the booked quantity, the
 * pending indent and the pick list built from them exactly as they were before
 * the conversion — the desk could print a pick list for units that had already
 * moved, and only a page reload would have told it.
 *
 * Nothing is patched in from the payload. The drawer RE-READS the booking,
 * because every figure on it — All Bookings, Successfully Booked, Indents,
 * Allocations and the pick list — is derived from that one object, and a
 * re-read is the only thing that brings them back in step together.
 *
 * THE OTHER HALF OF THE RULE: re-reading replaces `selected`, which resets the
 * draft and closes whatever is open. So a conversion arriving while the desk
 * has unsaved work must NOT be applied behind the user's back; it waits, and
 * says so.
 */

vi.mock("react-hot-toast", () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("../../services/api", () => ({ api, describeRequestFailure: (_e, f) => f, refreshAccessToken: vi.fn() }));

import { io } from "socket.io-client";
import { SalesBookingDrawer } from "./SalesBookingDrawer";
import { useSalesStore } from "../../store/salesStore";
import { useUserStore } from "../../store/userStore";

/** The server announcing a conversion, through the stubbed transport. */
const convert = (payload) => act(() => {
  io().emit("indent:converted", payload);
});

const ORDER_ID = "BO-2026-000004";

/** The booking before the conversion: 6 of 20 booked, 14 still on indent. */
const before = {
  orderId: ORDER_ID,
  company: "Rao Motors",
  status: "PO Received",
  poNumber: "PO-77",
  locked: false,
  pricing: null,
  totals: { booked: 6, indent: 14, total: 20 },
  lines: [
    {
      id: "l1", skuCode: "SKU-PART", msilCode: "M-1",
      bookedQty: 20, confirmedQty: 6, pendingQty: 14, status: "PO Received", allocations: [],
    },
  ],
  indent: {
    indentNumber: "PI-2026-000004",
    totalQuantity: 14,
    standaloneCount: 0,
    standaloneQuantity: 0,
    lines: [{
      reservationId: "RES-1", skuCode: "SKU-PART", msilCode: "M-1", productName: "Torque Wrench",
      quantity: 14, standalone: false, status: "Partially Confirmed",
      expiresOn: null, supplyDate: null, supplyCheck: null, unitPrice: null, amount: null,
    }],
  },
};

/** What the server would serve after 8 of the 14 are allocated. */
const after = {
  ...before,
  totals: { booked: 14, indent: 6, total: 20 },
  lines: [{
    ...before.lines[0],
    confirmedQty: 14,
    pendingQty: 6,
    allocations: [{ seq: 1, quantity: 8, indentNumber: "PI-2026-000004", status: "PO Received", at: new Date().toISOString() }],
  }],
  indent: {
    ...before.indent,
    totalQuantity: 6,
    lines: [{ ...before.indent.lines[0], quantity: 6 }],
  },
};

const open = (b) => act(() => useSalesStore.setState({ selected: b, saving: false }));

/** The server's answer to the drawer's re-read. */
const serveBooking = (b) => {
  api.get.mockImplementation((url) => {
    // `salesApi.getBooking` unwraps res.data.data.
    if (String(url).includes(`/sales/bookings/${ORDER_ID}`)) return Promise.resolve({ data: { data: b } });
    return Promise.resolve({ data: { data: [] } });
  });
};

/** The quantity box of the first All Bookings line. */
const quantityBox = () => screen.getAllByRole("spinbutton")[0];

describe("a conversion elsewhere reaches the open booking", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSalesStore.setState({ selected: null, saving: false });
    useUserStore.setState({ user: { _id: "a1", role: "Super Admin", permissions: ["*"] }, loading: false });
    serveBooking(before);
    render(<MemoryRouter><SalesBookingDrawer /></MemoryRouter>);
  });

  test("an idle drawer re-reads the booking and shows the converted figures", async () => {
    open(before);
    // 6 booked + 14 indent = the line total the desk edits.
    expect(quantityBox().value).toBe("20");
    expect(screen.getAllByText(/PI-2026-000004/).length).toBeGreaterThan(0);

    serveBooking(after);
    convert({ orderId: ORDER_ID, created: false, skuCodes: ["SKU-PART"], lines: [{ skuCode: "SKU-PART", quantity: 8, remaining: 6, indentNumber: "PI-2026-000004" }] });

    // The re-read happened, and the Indents table now shows the 6 still owed
    // rather than the 14 from before.
    await waitFor(() => {
      expect(useSalesStore.getState().selected.lines[0].confirmedQty).toBe(14);
    });
    const indents = screen.getByTestId("indents");
    expect(indents.textContent).toMatch(/\b6\b/);
    // No notice: nothing had to wait.
    expect(screen.queryByText(/Stock was allocated to this booking/)).toBeNull();
  });

  test("a conversion for ANOTHER booking is ignored", async () => {
    open(before);
    api.get.mockClear();

    convert({ orderId: "BO-2026-000099", created: false, skuCodes: ["SKU-X"], lines: [{ skuCode: "SKU-X", quantity: 1, remaining: 0, indentNumber: "PI-2026-000099" }] });

    await act(async () => {});
    expect(api.get).not.toHaveBeenCalledWith(
      expect.stringContaining(`/sales/bookings/${ORDER_ID}`),
      expect.anything(),
    );
    expect(screen.queryByText(/Stock was allocated to this booking/)).toBeNull();
  });

  test("UNSAVED LINE EDITS ARE NOT THROWN AWAY — the re-read waits and says so", async () => {
    open(before);
    // The desk is mid-amendment: 20 changed to 25, not saved.
    fireEvent.change(quantityBox(), { target: { value: "25" } });
    expect(quantityBox().value).toBe("25");

    serveBooking(after);
    convert({ orderId: ORDER_ID, created: false, skuCodes: ["SKU-PART"], lines: [{ skuCode: "SKU-PART", quantity: 8, remaining: 6, indentNumber: "PI-2026-000004" }] });
    await act(async () => {});

    // The typed quantity survived, the booking was NOT replaced, and the desk
    // is told why what it is looking at is behind.
    expect(quantityBox().value).toBe("25");
    expect(useSalesStore.getState().selected.lines[0].confirmedQty).toBe(6);
    expect(screen.getByText(/Stock was allocated to this booking/)).toBeTruthy();
  });

  test("the waiting re-read runs by itself once the edit is dropped", async () => {
    open(before);
    fireEvent.change(quantityBox(), { target: { value: "25" } });

    serveBooking(after);
    convert({ orderId: ORDER_ID, created: false, skuCodes: ["SKU-PART"], lines: [{ skuCode: "SKU-PART", quantity: 8, remaining: 6, indentNumber: "PI-2026-000004" }] });
    await act(async () => {});
    expect(screen.getByText(/Stock was allocated to this booking/)).toBeTruthy();

    // Reset drops the amendment, so nothing is at risk any more. The re-read
    // takes itself — the desk does not have to notice the notice.
    fireEvent.click(screen.getByRole("button", { name: /Reset/ }));

    await waitFor(() => {
      expect(useSalesStore.getState().selected.lines[0].confirmedQty).toBe(14);
    });
    expect(screen.queryByText(/Stock was allocated to this booking/)).toBeNull();
  });

  test("the notice's own button takes the re-read on demand", async () => {
    open(before);
    fireEvent.change(quantityBox(), { target: { value: "25" } });

    serveBooking(after);
    convert({ orderId: ORDER_ID, created: false, skuCodes: ["SKU-PART"], lines: [{ skuCode: "SKU-PART", quantity: 8, remaining: 6, indentNumber: "PI-2026-000004" }] });
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: /Refresh booking/ }));
    await waitFor(() => {
      expect(useSalesStore.getState().selected.lines[0].confirmedQty).toBe(14);
    });
    expect(screen.queryByText(/Stock was allocated to this booking/)).toBeNull();
  });
});
