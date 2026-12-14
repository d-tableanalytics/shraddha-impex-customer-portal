import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

/**
 * THE PO STATUS COLUMN ON BOOKING HISTORY.
 *
 * Cancelled bookings were never filtered off this screen — the Status filter
 * has offered "Cancelled" for as long as it has existed — but the table had no
 * status column, so the filter selected rows the reader could not then tell
 * apart from live ones.
 *
 * The column shows the SERVER's `poStatus` (backend/utils/poStatus.js), the
 * same field the Sales Desk renders, so one booking cannot read differently on
 * the two screens. The distinction it carries could not have been made here:
 * a booking the seven-day job closed and one somebody cancelled share the
 * stored status 'Cancelled'.
 *
 * Also pinned: a PART-cancelled booking is still a live booking.
 */

vi.mock("react-hot-toast", () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("../../services/api", () => ({
  api,
  describeRequestFailure: (_e, f) => f,
  refreshAccessToken: vi.fn(),
}));

import { OrderHistory } from "../../pages/OrderHistory/OrderHistory";
import { useUserStore } from "../../store/userStore";
import { useOrderHistoryStore } from "../../store/orderHistoryStore";
import { resetSessionStores } from "../../store/sessionReset";

const SALES = { _id: "s1", role: "Sales", permissions: ["view_orders", "view_all_bookings", "manage_orders"] };

/** One Order row — the backend stores a booking as one document per line. */
const row = (over = {}) => ({
  _id: `r-${over.orderId || "x"}-${over.skuCode || "SKU-1"}`,
  orderId: "BO-2026-000001",
  skuCode: "SKU-1",
  brand: "Koken",
  company: "ABC Motors",
  status: "PO Received",
  createdAt: "2026-12-01T10:00:00Z",
  requestedQty: 5, bookedQty: 5, confirmedQty: 5, pendingQty: 0,
  poNumber: "-",
  user: "c1",
  ...over,
});

const load = async (rows) => {
  api.get.mockImplementation((url) => {
    if (url === "/orders") return Promise.resolve({ data: { data: rows } });
    if (url === "/reservations/pending") return Promise.resolve({ data: { data: [] } });
    if (url === "/reservations/cancelled-count") return Promise.resolve({ data: { data: { count: 0 } } });
    return Promise.resolve({ data: { data: [] } });
  });
  render(<MemoryRouter><OrderHistory /></MemoryRouter>);
  await waitFor(() => expect(useOrderHistoryStore.getState().orders.length).toBeGreaterThan(0));
};

const rowFor = (orderId) => screen.getByText(orderId).closest("tr");

beforeEach(() => {
  resetSessionStores();
  useUserStore.setState({ user: SALES, loading: false });
});
afterEach(() => vi.restoreAllMocks());

describe("the PO Status column", () => {
  test("a cancelled booking keeps its row and reads Cancelled", async () => {
    await load([row({
      status: "Cancelled", poStatus: "Cancelled",
      cancelledAt: "2026-12-09T00:00:00Z", cancellationReason: "Customer withdrew it",
    })]);
    const badge = within(rowFor("BO-2026-000001")).getByText("Cancelled");
    expect(badge.closest("span").getAttribute("title")).toMatch(/Customer withdrew it/);
  });

  test("one the 7-day job closed reads PO Expired, not Cancelled", async () => {
    await load([row({ status: "Cancelled", poStatus: "PO Expired", autoCancelledAt: "2026-12-09T00:00:00Z" })]);
    const r = within(rowFor("BO-2026-000001"));
    expect(r.getByText("PO Expired")).toBeTruthy();
    expect(r.queryByText("Cancelled")).toBeNull();
  });

  test("the two closed states do not share a colour", async () => {
    await load([
      row({ orderId: "BO-A", status: "Cancelled", poStatus: "Cancelled" }),
      row({ orderId: "BO-B", status: "Cancelled", poStatus: "PO Expired" }),
    ]);
    const cancelled = within(rowFor("BO-A")).getByText("Cancelled").closest("span");
    const expired = within(rowFor("BO-B")).getByText("PO Expired").closest("span");
    expect(cancelled.className).not.toBe(expired.className);
  });

  test("a live booking reads PO Pending; one with a PO reads PO Generated", async () => {
    await load([
      row({ orderId: "BO-A", poStatus: "PO Pending" }),
      row({ orderId: "BO-B", poStatus: "PO Generated", poNumber: "PO-2026-1" }),
    ]);
    expect(within(rowFor("BO-A")).getByText("PO Pending")).toBeTruthy();
    expect(within(rowFor("BO-B")).getByText("PO Generated")).toBeTruthy();
  });
});

describe("the Status filter", () => {
  /**
   * Cancelled and PO Expired share a stored status, so filtering on that
   * stored value selected BOTH under one label — the very distinction the
   * column exists to draw. They are matched on `poStatus` instead.
   */
  const twoClosed = () => load([
    row({ orderId: "BO-LIVE", status: "PO Received", poStatus: "PO Pending" }),
    row({ orderId: "BO-CANX", status: "Cancelled", poStatus: "Cancelled" }),
    row({ orderId: "BO-GONE", status: "Cancelled", poStatus: "PO Expired", autoCancelledAt: "2026-12-09T00:00:00Z" }),
  ]);

  const filtered = async (status) => {
    useOrderHistoryStore.getState().setFilters({ status });
    await waitFor(() => expect(useOrderHistoryStore.getState().orders).toBeTruthy());
    return useOrderHistoryStore.getState().orders.map((o) => o.orderNumber);
  };

  test("Cancelled selects only the one somebody cancelled", async () => {
    await twoClosed();
    expect(await filtered("Cancelled")).toEqual(["BO-CANX"]);
  });

  test("PO Expired selects only the one the deadline closed", async () => {
    await twoClosed();
    expect(await filtered("PO Expired")).toEqual(["BO-GONE"]);
  });

  test("a lifecycle stage is still matched on the stored status", async () => {
    await twoClosed();
    expect(await filtered("PO Received")).toEqual(["BO-LIVE"]);
  });
});

describe("a booking that is still live", () => {
  test("one line cancelled out of two is still a live booking", async () => {
    await load([
      row({ skuCode: "SKU-1", status: "Cancelled", poStatus: "PO Pending" }),
      row({ skuCode: "SKU-2", status: "PO Received", poStatus: "PO Pending" }),
    ]);
    const r = within(rowFor("BO-2026-000001"));
    expect(r.getByText("PO Pending")).toBeTruthy();
    expect(r.queryByText("Cancelled")).toBeNull();
  });
});
