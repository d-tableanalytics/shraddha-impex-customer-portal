import { describe, test, expect, vi, beforeEach } from "vitest";
import { render as rtlRender, screen, within, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";

/**
 * STANDALONE INDENT BOOKINGS ON THE SALES DESK.
 *
 * A request stock could not cover at all writes no `Order` row, so the desk —
 * which listed from `orders` — never showed it. The server now shapes those
 * bookings from their reservations and flags them `standaloneIndent`, and the
 * desk has two jobs with that flag:
 *
 *   SAY SO.  A "Pending Indent" badge, beside the PO status rather than in
 *            place of it: the PO genuinely is still pending, and the separate
 *            fact is that there is nothing to dispatch yet.
 *
 *   DON'T CLAIM A ZERO.  Qty is CONFIRMED units. Printing 0 for a booking that
 *            never booked anything reads as "we booked none of it" instead of
 *            "none of it could be booked", and those are different things to
 *            tell a customer. An em dash; the quantity they asked for is in the
 *            Total Booking and Pending Indent columns beside it.
 *
 * Everything else — the row, the columns, the tabs, the counts — is deliberately
 * NOT special-cased, because the server sends the same booking shape. These
 * check that too: a standalone row must be an ordinary row with one badge.
 */

const api = vi.hoisted(() => ({ getBookings: vi.fn(), getHistory: vi.fn(), getBooking: vi.fn() }));
vi.mock("../../services/sales", () => ({ salesApi: api }));
vi.mock("../../store/userStore", () => ({
  useUserStore: () => ({ user: { role: "Sales", permissions: ["view_all_bookings"] } }),
}));
vi.mock("../../components/drawer/SalesBookingDrawer", () => ({ SalesBookingDrawer: () => null }));

import { SalesDesk } from "./SalesDesk";
import { useSalesStore } from "../../store/salesStore";
import { queryClient } from "../../lib/queryClient";

const render = (ui) => rtlRender(
  <QueryClientProvider client={queryClient}>
    <MemoryRouter initialEntries={["/sales-desk"]}>{ui}</MemoryRouter>
  </QueryClientProvider>,
);

/** Fully booked: every line covered by stock. */
const FULL = {
  orderId: "BO-2026-000201",
  customer: "Acme Tools Pvt Ltd",
  customerProfile: { customerName: "Acme Tools", company: "Acme Tools Pvt Ltd" },
  createdBy: null,
  date: "2026-11-20",
  locked: false,
  poNumber: null,
  lineCount: 1,
  totalQuantity: 10,
  totals: { totalBookedQty: 10, allocatedQty: 10, pendingIndentQty: 0 },
};

/** Partially booked: some stock, some indent. */
const PARTIAL = {
  ...FULL,
  orderId: "BO-2026-000202",
  totalQuantity: 4,
  totals: { totalBookedQty: 10, allocatedQty: 4, pendingIndentQty: 6 },
};

/** Standalone: nothing booked at all. No order rows exist behind it. */
const STANDALONE = {
  ...FULL,
  orderId: "BO-2026-000203",
  totalQuantity: 0,
  standaloneIndent: true,
  totals: { totalBookedQty: 25, allocatedQty: 0, pendingIndentQty: 25 },
};

const ALL = [FULL, PARTIAL, STANDALONE];

const respond = ({ search = "", status = "all" } = {}) => {
  const term = search.trim().toLowerCase();
  let data = ALL.filter((b) => !term || b.orderId.toLowerCase().includes(term));
  if (status === "pending") data = data.filter((b) => !b.locked);
  if (status === "generated") data = data.filter((b) => b.locked);
  return Promise.resolve({
    data,
    meta: {
      total: ALL.length,
      pendingPo: ALL.filter((b) => !b.locked).length,
      generated: 0,
      standaloneIndents: ALL.filter((b) => b.standaloneIndent).length,
    },
  });
};

const rowFor = (orderId) => screen.getByText(orderId).closest("tr");

/**
 * One row's cell under a named column heading.
 *
 * Looked up by HEADING rather than by a hard-coded index. The indices were
 * literal numbers with a comment listing the columns beside them, and adding a
 * column to the desk (Shop No., 2026-12-14) silently shifted every one of them
 * — so the tests failed for a reason that had nothing to do with what they are
 * about. The heading is the stable fact; its position is not.
 */
const cellUnder = (orderId, heading) => {
  const heads = [...screen.getAllByRole("columnheader")];
  const idx = heads.findIndex((h) => h.textContent.trim().toLowerCase() === heading.toLowerCase());
  expect(idx, `no "${heading}" column on the desk`).toBeGreaterThanOrEqual(0);
  return within(rowFor(orderId)).getAllByRole("cell")[idx];
};

describe("Sales Desk — standalone indent bookings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    useSalesStore.getState().reset();
    api.getBookings.mockImplementation(respond);
  });

  test("all three booking scenarios are listed, once each", async () => {
    render(<SalesDesk />);
    for (const b of ALL) expect(await screen.findByText(b.orderId)).toBeTruthy();
    for (const b of ALL) expect(screen.getAllByText(b.orderId)).toHaveLength(1);
  });

  test("🔴 the standalone booking carries a Pending Indent badge", async () => {
    render(<SalesDesk />);
    await screen.findByText(STANDALONE.orderId);
    expect(within(rowFor(STANDALONE.orderId)).getByText("Pending Indent")).toBeTruthy();
  });

  test("the badge is ONLY on the standalone booking", async () => {
    render(<SalesDesk />);
    await screen.findByText(FULL.orderId);
    expect(within(rowFor(FULL.orderId)).queryByText("Pending Indent")).toBeNull();
    expect(within(rowFor(PARTIAL.orderId)).queryByText("Pending Indent")).toBeNull();
  });

  test("the PO status still reads PO Pending — the PO really is pending", async () => {
    render(<SalesDesk />);
    await screen.findByText(STANDALONE.orderId);
    expect(within(rowFor(STANDALONE.orderId)).getByText(/PO Pending/i)).toBeTruthy();
  });

  test("🔴 Qty is an em dash, not a zero", async () => {
    render(<SalesDesk />);
    await screen.findByText(STANDALONE.orderId);
    expect(cellUnder(STANDALONE.orderId, "Qty").textContent.trim()).toBe("—");
    // A booking that DID book shows its number, unchanged.
    expect(cellUnder(FULL.orderId, "Qty").textContent.trim()).toBe("10");
  });

  test("the quantity the customer asked for is still shown, in its own columns", async () => {
    render(<SalesDesk />);
    await screen.findByText(STANDALONE.orderId);
    expect(cellUnder(STANDALONE.orderId, "Total Booking").textContent.trim()).toBe("25");
    expect(cellUnder(STANDALONE.orderId, "Allocated").textContent.trim()).toBe("0"); // none set aside
    expect(cellUnder(STANDALONE.orderId, "Pending Indent").textContent.trim()).toBe("25");
  });

  test("it shows the ordinary columns like any other booking", async () => {
    render(<SalesDesk />);
    await screen.findByText(STANDALONE.orderId);
    const row = within(rowFor(STANDALONE.orderId));
    expect(row.getByText("Acme Tools")).toBeTruthy();
    expect(row.getByText("Acme Tools Pvt Ltd")).toBeTruthy();
  });

  test("it is counted in the summary tiles", async () => {
    render(<SalesDesk />);
    await screen.findByText(STANDALONE.orderId);
    const total = screen.getByText("Total Bookings").closest("div");
    expect(within(total).getByText("3")).toBeTruthy();
  });

  test("it survives the search, which the server answers", async () => {
    render(<SalesDesk />);
    await screen.findByText(STANDALONE.orderId);
    useSalesStore.getState().setSearch(STANDALONE.orderId);
    await waitFor(() => expect(screen.queryByText(FULL.orderId)).toBeNull());
    expect(screen.getByText(STANDALONE.orderId)).toBeTruthy();
    expect(within(rowFor(STANDALONE.orderId)).getByText("Pending Indent")).toBeTruthy();
  });

  test("an older payload with no flag renders exactly as it used to", async () => {
    // The flag is new. A cached or older response carries none, and such a row
    // must not start claiming anything about itself.
    api.getBookings.mockResolvedValue({
      data: [{ ...STANDALONE, standaloneIndent: undefined, totalQuantity: 0 }],
      meta: { total: 1, pendingPo: 1, generated: 0 },
    });
    render(<SalesDesk />);
    await screen.findByText(STANDALONE.orderId);
    const row = within(rowFor(STANDALONE.orderId));
    expect(row.queryByText("Pending Indent")).toBeNull();
    expect(cellUnder(STANDALONE.orderId, "Qty").textContent.trim()).toBe("0");
  });
});
