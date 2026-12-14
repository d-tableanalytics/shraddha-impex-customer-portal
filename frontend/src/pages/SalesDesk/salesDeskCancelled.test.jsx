import { describe, test, expect, vi, beforeEach } from "vitest";
import { render as rtlRender, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";

/**
 * THE PO STATUS COLUMN ON THE SALES DESK.
 *
 * The desk has never filtered by status, so a cancelled booking was always in
 * the list — but the PO column said only "PO Pending" or "PO Generated", so a
 * booking whose stock went back to the pool days ago still read as work to
 * chase. One badge now carries all four states.
 *
 * What is pinned here:
 *
 *   the row STAYS, and the PO column says what happened to it;
 *   PO EXPIRED AND CANCELLED ARE NOT THE SAME BADGE — different words and
 *     different colours, because both are stored 'Cancelled' and only the
 *     server's `poStatus` can tell them apart;
 *   a booking past its deadline says so before the job has run;
 *   a live booking still reads PO Pending;
 *   a cancelled standalone booking does not also claim to be "Pending Indent",
 *     which would say the desk is still waiting for stock for it.
 */

const api = vi.hoisted(() => ({ getBookings: vi.fn(), getHistory: vi.fn(), getBooking: vi.fn() }));
vi.mock("../../services/sales", () => ({ salesApi: api }));
vi.mock("../../store/userStore", () => ({
  useUserStore: () => ({ user: { role: "Sales", permissions: ["view_all_bookings"] } }),
}));
vi.mock("../../components/drawer/SalesBookingDrawer", () => ({ SalesBookingDrawer: () => null }));
vi.mock("../../components/drawer/BookingHistoryDrawer", () => ({ BookingHistoryDrawer: () => null }));

import { SalesDesk } from "./SalesDesk";
import { useSalesStore } from "../../store/salesStore";
import { queryClient } from "../../lib/queryClient";

const render = (ui) => rtlRender(
  <QueryClientProvider client={queryClient}>
    <MemoryRouter initialEntries={["/sales-desk"]}>{ui}</MemoryRouter>
  </QueryClientProvider>,
);

const booking = (over = {}) => ({
  orderId: "BO-2026-000301",
  customer: "Acme Tools Pvt Ltd",
  customerProfile: { customerName: "Acme Tools", company: "Acme Tools Pvt Ltd", shopNumber: "S-9" },
  createdBy: null,
  date: "2026-12-01",
  locked: false,
  poNumber: null,
  lineCount: 1,
  totalQuantity: 4,
  status: "PO Received",
  statusLabel: "PO Received",
  totals: { totalBookedQty: 4, allocatedQty: 4, pendingIndentQty: 0 },
  ...over,
});

const rowFor = (orderId) => screen.getByText(orderId).closest("tr");

const show = async (...bookings) => {
  api.getBookings.mockResolvedValue({
    data: bookings,
    meta: { total: bookings.length, pendingPo: 0, generated: 0, expired: 0 },
  });
  render(<SalesDesk />);
  await screen.findByText(bookings[0].orderId);
};

beforeEach(() => {
  api.getBookings.mockReset();
  useSalesStore.getState().reset?.();
  useSalesStore.setState({ bookings: [], meta: {}, fetchedAt: 0, scope: "all", search: "", appliedSearch: "" });
});

describe("the PO Status column", () => {
  test("a cancelled booking stays on the desk and reads Cancelled", async () => {
    await show(booking({ status: "Cancelled", poStatus: "Cancelled" }));
    expect(within(rowFor("BO-2026-000301")).getByText("Cancelled")).toBeTruthy();
  });

  test("the reason and the time are on the badge, where there are any", async () => {
    await show(booking({
      status: "Cancelled",
      poStatus: "Cancelled",
      cancellationReason: "Customer changed the order",
    }));
    const badge = within(rowFor("BO-2026-000301")).getByText("Cancelled");
    expect(badge.closest("span").getAttribute("title")).toMatch(/Customer changed the order/);
  });

  /**
   * THE WHOLE POINT OF THE COLUMN. Both of these are stored 'Cancelled' and
   * both have released their stock; only the server's `poStatus` says which
   * happened, and the two must never render as the same thing.
   */
  test("a lapsed deadline reads PO Expired, not Cancelled", async () => {
    await show(booking({
      status: "Cancelled",
      poStatus: "PO Expired",
      expiry: { expired: true, autoCancelled: true, overdue: false },
    }));
    const row = within(rowFor("BO-2026-000301"));
    expect(row.getByText("PO Expired")).toBeTruthy();
    expect(row.queryByText("Cancelled")).toBeNull();
  });

  test("past the deadline before the job has run, it already reads PO Expired", async () => {
    await show(booking({
      poStatus: "PO Expired",
      expiry: { expired: true, autoCancelled: false, overdue: true },
    }));
    const row = within(rowFor("BO-2026-000301"));
    expect(row.getByText("PO Expired")).toBeTruthy();
    // The units are still held; the badge says so rather than claiming they
    // have already gone back.
    expect(row.getByText("PO Expired").closest("span").getAttribute("title"))
      .toMatch(/still held but are forfeit/);
  });

  test("the two closed states do not share a colour", async () => {
    await show(
      booking({ orderId: "BO-A", status: "Cancelled", poStatus: "Cancelled" }),
      booking({ orderId: "BO-B", status: "Cancelled", poStatus: "PO Expired" }),
    );
    const cancelled = within(rowFor("BO-A")).getByText("Cancelled").closest("span");
    const expired = within(rowFor("BO-B")).getByText("PO Expired").closest("span");
    expect(cancelled.className).not.toBe(expired.className);
    expect(cancelled.className).toMatch(/error/);
    expect(expired.className).toMatch(/warning/);
  });

  test("a cancelled standalone booking no longer claims to be pending an indent", async () => {
    await show(booking({ status: "Cancelled", poStatus: "Cancelled", standaloneIndent: true }));
    const row = within(rowFor("BO-2026-000301"));
    expect(row.getByText("Cancelled")).toBeTruthy();
    expect(row.queryByText("Pending Indent")).toBeNull();
  });
});

describe("a live booking is untouched", () => {
  test("still reads PO Pending, and nothing else", async () => {
    await show(booking({ poStatus: "PO Pending" }));
    const row = within(rowFor("BO-2026-000301"));
    expect(row.getByText("PO Pending")).toBeTruthy();
    expect(row.queryByText("Cancelled")).toBeNull();
    expect(row.queryByText("PO Expired")).toBeNull();
  });

  test("a response from before poStatus existed still shows the two it can work out", async () => {
    await show(booking({ poStatus: undefined, locked: true, poNumber: "PO-1" }));
    expect(within(rowFor("BO-2026-000301")).getByText("PO Generated")).toBeTruthy();
  });
});
