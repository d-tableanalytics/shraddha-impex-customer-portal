import { describe, test, expect, vi, beforeEach } from "vitest";
import { render as rtlRender, screen, act, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";

/**
 * THE LIST FOLLOWS A CONVERSION MADE SOMEWHERE ELSE.
 *
 * Arriving stock converts waiting indents by itself, and the Import Team
 * converts them by hand on Indent Stock Assignment — neither of which this
 * screen is party to. Both change what the table should say: booked and pending
 * figures, and sometimes a booking that did not exist a moment ago, because an
 * indent whose own booking was gone is converted into a new one.
 *
 * The stale marker alone could not do this. It sets the store's `fetchedAt` to
 * 0, which is read on the NEXT visit — so a desk left open on screen went on
 * showing the position from before the conversion for as long as it was left
 * there. The screen now listens and re-reads.
 */

const api = vi.hoisted(() => ({ getBookings: vi.fn(), getHistory: vi.fn(), getBooking: vi.fn() }));
vi.mock("../../services/sales", () => ({ salesApi: api }));
const currentUser = vi.hoisted(() => ({ value: { role: "Sales", permissions: ["view_all_bookings"] } }));
vi.mock("../../store/userStore", () => ({ useUserStore: () => ({ user: currentUser.value }) }));
vi.mock("../../components/drawer/SalesBookingDrawer", () => ({ SalesBookingDrawer: () => null }));

import { io } from "socket.io-client";
import { SalesDesk } from "./SalesDesk";
import { useSalesStore } from "../../store/salesStore";
import { queryClient } from "../../lib/queryClient";

const render = (ui) => rtlRender(
  <QueryClientProvider client={queryClient}>
    <MemoryRouter initialEntries={["/sales-desk"]}>{ui}</MemoryRouter>
  </QueryClientProvider>,
);

const booking = (orderId, totalQuantity) => ({
  orderId,
  customer: "Sharma Group",
  customerProfile: { customerName: "Sharma Auto Parts", company: "Sharma Group" },
  createdBy: null,
  date: "2026-11-01",
  locked: false,
  poNumber: null,
  lineCount: 1,
  totalQuantity,
});

/** The server announcing a conversion, through the stubbed transport. */
const convert = (orderId = "BO-2026-000101") => act(() => {
  io().emit("indent:converted", {
    orderId,
    created: false,
    skuCodes: ["SKU-1"],
    lines: [{ skuCode: "SKU-1", quantity: 8, remaining: 6, indentNumber: "PI-2026-000101" }],
  });
});

const serve = (rows) => api.getBookings.mockResolvedValue({
  data: rows,
  meta: { total: rows.length, pendingPo: rows.length, generated: 0 },
});

describe("the Sales Desk list after a conversion elsewhere", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser.value = { role: "Sales", permissions: ["view_all_bookings"] };
    useSalesStore.getState().reset();
    serve([booking("BO-2026-000101", 20)]);
  });

  test("re-reads the list, so the converted figures replace the old ones", async () => {
    render(<SalesDesk />);
    expect(await screen.findByText("BO-2026-000101")).toBeTruthy();
    expect(api.getBookings).toHaveBeenCalledTimes(1);

    // The conversion lands: the same booking, now holding 8 more.
    serve([booking("BO-2026-000101", 28)]);
    convert();

    await waitFor(() => expect(api.getBookings).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      expect(useSalesStore.getState().bookings[0].totalQuantity).toBe(28);
    });
  });

  test("a booking RAISED by the conversion appears without a reload", async () => {
    render(<SalesDesk />);
    await screen.findByText("BO-2026-000101");

    // An indent whose own booking was gone becomes a booking of its own.
    serve([booking("BO-2026-000101", 20), booking("BO-2026-000777", 10)]);
    convert("BO-2026-000777");

    expect(await screen.findByText("BO-2026-000777")).toBeTruthy();
  });

  test("a burst of conversions collapses into one re-read, not one per indent", async () => {
    render(<SalesDesk />);
    await screen.findByText("BO-2026-000101");
    api.getBookings.mockClear();

    // One shipment covering five waiting indents announces five times.
    for (let i = 0; i < 5; i += 1) convert();

    // The first runs at once; the rest collapse into the throttle's trailing
    // run, so the desk ends on the server's latest list either way.
    await waitFor(() => expect(api.getBookings.mock.calls.length).toBeGreaterThan(0));
    expect(api.getBookings.mock.calls.length).toBeLessThan(5);
  });

  test("a user who may not use the desk never subscribes", async () => {
    currentUser.value = { role: "Customer", permissions: ["view_catalogue"] };
    render(<SalesDesk />);
    api.getBookings.mockClear();

    convert();
    await act(async () => {});
    expect(api.getBookings).not.toHaveBeenCalled();
  });
});
