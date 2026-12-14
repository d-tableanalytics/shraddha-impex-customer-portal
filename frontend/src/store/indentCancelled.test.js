import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";

import { groupIndents, useIndentHistoryStore, INDENT_STATUSES } from "./indentHistoryStore";
import { reservationsApi } from "../services/reservations";

vi.mock("../services/reservations", () => ({
  reservationsApi: { getPending: vi.fn() },
}));

/**
 * CANCELLED INDENTS STAY ON INDENT HISTORY.
 *
 * An indent cancelled with its booking used to drop off this screen the moment
 * it closed, because the store asked only for the open statuses. It now asks
 * for the closed ones too — and everything the screen DERIVES has to keep
 * meaning what it meant, which is what most of these are about:
 *
 *   the quantity tiles count what is STILL OWED, so a closed indent is not in
 *     them: folding one into "Total Qty" would claim units nobody owes;
 *   "In Stock" means "this can be restored now", which a closed indent never
 *     can, whatever the stock position;
 *   a PART-cancelled indent is not a cancelled one — it is a live indent with
 *     one line called off, and it must still read as live.
 *
 * The companion backend test (tests/indent-history-cancelled.test.js) pins that
 * the widened request is opt-in and that the selection list's own call is
 * untouched.
 */

/** One reservation row, in the shape `groupIndents` consumes. */
const line = (over = {}) => ({
  _id: "r1",
  id: "RSV-1",
  status: "Pending",
  indentNumber: "PI-2026-000501",
  bookingId: "BO-2026-000501",
  pendingQuantity: 5,
  updatedAt: "2026-12-10T00:00:00.000Z",
  cancelledAt: null,
  cancellationReason: null,
  customer: { name: "ABC Motors Pvt Ltd" },
  customerProfile: null,
  product: { code: "SKU-1", availableStock: 100 },
  ...over,
});

const group = (...lines) => groupIndents(lines)[0];

describe("a wholly cancelled indent", () => {
  test("is flagged cancelled, and says when and why", () => {
    const r = group(line({
      status: "Cancelled",
      cancelledAt: "2026-12-10T05:00:00.000Z",
      cancellationReason: "Booking BO-2026-000501 cancelled by the desk",
    }));
    expect(r.cancelled).toBe(true);
    expect(r.status).toBe("Cancelled");
    expect(r.cancelledAt).toBe("2026-12-10T05:00:00.000Z");
    expect(r.cancellationReason).toMatch(/cancelled by the desk/);
  });

  test("an expired one is told apart from a cancelled one", () => {
    expect(group(line({ status: "Expired" })).cancelled).toBe(true);
    expect(group(line({ status: "Expired" })).status).toBe("Expired");
  });

  test("never wears the In Stock badge, however much stock there is", () => {
    // 100 in stock against 5 outstanding: an OPEN line here would be allReady.
    expect(group(line({ status: "Cancelled" })).allReady).toBe(false);
    expect(group(line()).allReady).toBe(true);
  });

  test("still reports the quantity it was raised for", () => {
    // Not 0: it WAS for these units, and they were called off. The tiles are
    // what exclude it from anything still owed.
    expect(group(line({ status: "Cancelled", pendingQuantity: 7 })).totalQuantity).toBe(7);
  });
});

describe("a part-cancelled indent is a live indent", () => {
  const partly = () => group(
    line({ _id: "a", status: "Cancelled", pendingQuantity: 4, product: { code: "SKU-A", availableStock: 0 } }),
    line({ _id: "b", status: "Pending", pendingQuantity: 6, product: { code: "SKU-B", availableStock: 50 } }),
  );

  test("is not flagged cancelled", () => {
    expect(partly().cancelled).toBe(false);
    expect(partly().cancelledAt).toBe(null);
  });

  test("is described by its live line, not by the cancelled one", () => {
    expect(partly().status).toBe("Pending");
  });

  test("counts only the quantity still owed", () => {
    expect(partly().totalQuantity).toBe(6);
  });

  test("is ready when every OPEN line is covered", () => {
    // The cancelled line has no stock behind it and must not hold this back.
    expect(partly().allReady).toBe(true);
  });
});

describe("the open indent is untouched", () => {
  test("every figure is what it was before closed lines arrived", () => {
    const r = group(
      line({ _id: "a", pendingQuantity: 3, product: { code: "SKU-A", availableStock: 3 } }),
      line({ _id: "b", status: "Partially Confirmed", pendingQuantity: 2, product: { code: "SKU-B", availableStock: 0 } }),
    );
    expect(r.cancelled).toBe(false);
    expect(r.totalQuantity).toBe(5);
    expect(r.itemCount).toBe(2);
    expect(r.readyLines).toBe(1);
    expect(r.allReady).toBe(false);
  });
});

describe("the store", () => {
  beforeEach(() => {
    reservationsApi.getPending.mockReset();
    useIndentHistoryStore.setState({
      allIndents: [], indents: [], searchQuery: "",
      filters: { status: "all", customer: "all", dateOn: "", dateFrom: "", dateTo: "" },
    });
  });
  afterEach(() => { vi.useRealTimers(); });

  /** The raw reservation rows the API returns, in server shape. */
  const raw = (over = {}) => ({
    _id: "x1",
    reservationId: "RSV-X1",
    status: "Pending",
    indentNumber: "PI-2026-000900",
    quantity: 10,
    updatedAt: "2026-12-10T00:00:00.000Z",
    customerId: { user: "Ravi", company: "Ravi Motors", shopNumber: "S-14" },
    productId: { availableForSale: 0 },
    skuCode: "SKU-Z",
    ...over,
  });

  test("asks for the cancelled ones", async () => {
    reservationsApi.getPending.mockResolvedValue([]);
    await useIndentHistoryStore.getState().fetchIndents();
    expect(reservationsApi.getPending).toHaveBeenCalledWith({ includeCancelled: true });
  });

  test("the tiles count what is still owed, and cancelled separately", async () => {
    reservationsApi.getPending.mockResolvedValue([
      raw({ _id: "o1", reservationId: "R1", indentNumber: "PI-1", quantity: 10 }),
      raw({ _id: "c1", reservationId: "R2", indentNumber: "PI-2", quantity: 25, status: "Cancelled" }),
    ]);
    await useIndentHistoryStore.getState().fetchIndents();
    const { metrics, allIndents } = useIndentHistoryStore.getState();
    // Both rows are on screen...
    expect(allIndents).toHaveLength(2);
    // ...but only the open one is owed to anybody.
    expect(metrics.total).toBe(1);
    expect(metrics.totalQty).toBe(10);
    expect(metrics.cancelled).toBe(1);
  });

  test("the status filter can select the cancelled ones", async () => {
    reservationsApi.getPending.mockResolvedValue([
      raw({ _id: "o1", reservationId: "R1", indentNumber: "PI-1" }),
      raw({ _id: "c1", reservationId: "R2", indentNumber: "PI-2", status: "Cancelled" }),
    ]);
    await useIndentHistoryStore.getState().fetchIndents();
    useIndentHistoryStore.getState().setFilters({ status: "Cancelled" });
    const { indents } = useIndentHistoryStore.getState();
    expect(indents.map((r) => r.indentNumber)).toEqual(["PI-2"]);
  });

  test("Cancelled and Expired are offered in the status filter", () => {
    expect(INDENT_STATUSES).toContain("Cancelled");
    expect(INDENT_STATUSES).toContain("Expired");
    // The open two still lead it: the queue is what the screen is mostly for.
    expect(INDENT_STATUSES.slice(0, 2)).toEqual(["Pending", "Partially Confirmed"]);
  });
});
