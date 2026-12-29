import { describe, test, expect, vi, beforeEach } from "vitest";
import { render as rtlRender, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";

/**
 * THE PO DEADLINE COLUMN ON THE SALES DESK.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 *
 * Bookings sat on the desk reading "PO Pending" in the PO Status column with
 * "Overdue" beside it — for weeks, on a deadline that is meant to close a
 * booking within the hour after it lapses. "Overdue" is a state a thing comes
 * back from; this one you cannot. So the desk kept chasing POs that could
 * never be accepted, on bookings nothing was going to close.
 *
 * The backend half of that is in backend/tests/po-expiry-standalone.test.js —
 * indent-only bookings were invisible to the settlement job. This is the
 * display half, which could have hidden the backend bug for ever:
 *
 *   past the deadline the cell says EXPIRED, never "Overdue";
 *   a booking with a PO, and a booking somebody cancelled, show no countdown
 *     at all — a deadline nothing is waiting for is noise;
 *   the tooltip does NOT claim the stock is back until it actually is, because
 *     telling a desk that units are available before they have been released
 *     is how a SKU is sold twice;
 *   a booking past its deadline sheds the "Pending Indent" badge: the desk is
 *     not waiting for stock against a request that is forfeit.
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

const DAY = 86_400_000;
const inDays = (n) => new Date(Date.now() + n * DAY).toISOString();

const booking = (over = {}) => ({
  orderId: "BO-2026-000301",
  customer: "Acme Tools Pvt Ltd",
  customerProfile: { customerName: "Acme Tools", company: "Acme Tools Pvt Ltd" },
  createdBy: null,
  date: "2026-12-01",
  locked: false,
  poNumber: null,
  lineCount: 1,
  totalQuantity: 4,
  status: "PO Received",
  statusLabel: "PO Received",
  poStatus: "PO Pending",
  poDueAt: inDays(3),
  expiry: { expired: false, overdue: false, autoCancelled: false, overdueDays: 0, dueAt: inDays(3), reason: null },
  totals: { totalBookedQty: 4, allocatedQty: 4, pendingIndentQty: 0 },
  ...over,
});

const rowFor = (orderId) => screen.getByText(orderId).closest("tr");

/** The PO Deadline cell of a row, found by its column heading. */
const deadlineCell = (orderId) => {
  const heads = [...screen.getAllByRole("columnheader")];
  const idx = heads.findIndex((h) => h.textContent.trim().toLowerCase() === "po deadline");
  expect(idx, "no PO Deadline column on the desk").toBeGreaterThanOrEqual(0);
  return within(rowFor(orderId)).getAllByRole("cell")[idx];
};

const show = async (...bookings) => {
  api.getBookings.mockResolvedValue({
    data: bookings,
    meta: { total: bookings.length, pendingPo: 0, generated: 0, expired: 0 },
  });
  render(<SalesDesk />);
  await screen.findByText(bookings[0].orderId);
};

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  useSalesStore.getState().reset();
});

describe("a booking still inside its window", () => {
  test("counts down, and says when the PO is due", async () => {
    await show(booking());
    const cell = deadlineCell("BO-2026-000301");
    expect(cell.textContent).toMatch(/left$/);
    expect(cell.textContent).not.toMatch(/Overdue|Expired/);
  });
});

describe("a booking past its deadline", () => {
  const overdue = (over = {}) => booking({
    poDueAt: inDays(-4),
    poStatus: "PO Expired",
    expiry: { expired: true, overdue: true, autoCancelled: false, overdueDays: 4, dueAt: inDays(-4), reason: "No PO raised within 7 days" },
    ...over,
  });

  test("reads Expired, never Overdue", async () => {
    await show(overdue());
    const cell = deadlineCell("BO-2026-000301");
    expect(within(cell).getByText("Expired")).toBeTruthy();
    expect(cell.textContent).not.toMatch(/Overdue/);
  });

  /**
   * The settlement job has not reached it yet, so the units it holds are
   * forfeit but have NOT gone back. The wording has to survive that gap.
   */
  test("does not claim the stock is back before the job has run", async () => {
    await show(overdue());
    const chip = within(deadlineCell("BO-2026-000301")).getByText("Expired").closest("span");
    expect(chip.getAttribute("title")).toMatch(/settlement run/i);
    expect(chip.getAttribute("title")).not.toMatch(/was cancelled/i);
  });

  test("once the job HAS run, it says the stock was returned", async () => {
    await show(overdue({
      status: "Cancelled",
      expiry: { expired: true, overdue: false, autoCancelled: true, overdueDays: 4, dueAt: inDays(-4), reason: "No PO raised within 7 days" },
    }));
    const chip = within(deadlineCell("BO-2026-000301")).getByText("Expired").closest("span");
    expect(chip.getAttribute("title")).toMatch(/returned to stock/i);
  });

  /* The screenshot's row: "PO Pending" + "Overdue" + "Pending Indent", all at
     once, on a booking a week past its deadline. */
  test("an indent-only booking past its deadline drops the Pending Indent badge", async () => {
    await show(overdue({ standaloneIndent: true, status: "Pending Indent", statusLabel: "Pending Indent" }));
    const row = rowFor("BO-2026-000301");
    expect(within(row).queryByText("Pending Indent")).toBeNull();
    expect(within(row).getByText("PO Expired")).toBeTruthy();
    expect(row.textContent).not.toMatch(/Overdue/);
  });

  test("a live indent-only booking keeps it", async () => {
    await show(booking({ standaloneIndent: true, status: "Pending Indent", statusLabel: "Pending Indent" }));
    expect(within(rowFor("BO-2026-000301")).getByText("Pending Indent")).toBeTruthy();
  });
});

describe("a booking the deadline no longer applies to", () => {
  test("one with a PO shows no countdown", async () => {
    await show(booking({ locked: true, poNumber: "PO/2026/0001", poStatus: "PO Generated", poDueAt: null }));
    expect(deadlineCell("BO-2026-000301").textContent.trim()).toBe("—");
  });

  test("one somebody cancelled shows no countdown", async () => {
    await show(booking({
      status: "Cancelled",
      poStatus: "Cancelled",
      poDueAt: inDays(-4),
      expiry: { expired: false, overdue: false, autoCancelled: false, overdueDays: 0, dueAt: null, reason: null },
    }));
    const cell = deadlineCell("BO-2026-000301");
    expect(cell.textContent.trim()).toBe("—");
    expect(within(rowFor("BO-2026-000301")).getByText("Cancelled")).toBeTruthy();
  });
});
