/**
 * The Activity Log screen, judged on what a Sales user can read off it.
 *
 * These are not snapshot tests. Each one asserts a sentence the client
 * complained about being wrong:
 *
 *   - raising a PO must not look like a second stock deduction;
 *   - the Remaining Available column must read straight down;
 *   - the four figures must be on screen, told apart from one another;
 *   - nothing may be hidden — the nested records must still be reachable.
 *
 * The fixture is a real response shape from
 * GET /inventory/items/:sku/activity?group=transaction — the acceptance
 * scenario from the brief: 64 received, 5 booked, a PO raised, 15 booked.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, within, cleanup, fireEvent } from "@testing-library/react";

vi.mock("../../services/inventory", () => ({
  inventoryApi: {
    getSkuActivity: vi.fn(),
    listActivity: vi.fn(),
    getSkuActivitySummary: vi.fn(),
    listActivitySkus: vi.fn(async () => []),
    getActivityTypes: vi.fn(async () => []),
    exportSkuActivity: vi.fn(async () => true),
  },
}));

vi.mock("../../store/userStore", () => ({
  useUserStore: () => ({ user: { role: "Admin", permissions: ["view_stock_ledger"] } }),
}));

const { inventoryApi } = await import("../../services/inventory");
const { SkuActivityLog } = await import("./SkuActivityLog");
const { useActivityStore } = await import("../../store/activityStore");

// ── the acceptance scenario, as the API returns it ──────────────────────────

const availability = (pa, ch, ua, pp, up, pr, ur) => ({
  previousAvailable: pa, availableChange: ch, updatedAvailable: ua,
  previousPhysical: pp, updatedPhysical: up,
  previousReserved: pr, updatedReserved: ur,
  previousIndent: 0, updatedIndent: 0,
  known: true,
});

const RECORDS = [
  {
    id: "ORD-BO-2026-000002-AC-1-created",
    activityType: "BOOKING_CREATED",
    label: "Booking",
    description: "15 Units requested, 15 Units confirmed from stock",
    action: "Booking confirmed",
    skuCode: "AC-1",
    at: "2026-12-07T10:04:00.000Z",
    postedAt: "2026-12-07T10:04:00.000Z",
    referenceLabel: "Booking",
    referenceNumber: "BO-2026-000002",
    actor: { name: "Priya", type: "user" },
    details: { customer: "Acme Traders", bookingId: "BO-2026-000002" },
    availability: availability(59, -15, 44, 59, 59, 0, 15),
    relatedCount: 1,
    related: [{
      id: "TXN-2",
      activityType: "BOOKING_CONFIRMED",
      description: "15 Units set aside for a booking",
      at: "2026-12-07T10:04:01.000Z",
      affectsStock: true,
      balanceKind: "booked",
      previousStock: 0,
      updatedStock: 15,
      availability: availability(59, -15, 44, 59, 59, 0, 15),
    }],
  },
  {
    id: "ORD-BO-2026-000001-AC-1-po",
    activityType: "PO_RAISED",
    label: "Booking",
    description: "PO PO-260713-4821 raised — 5 Units committed for dispatch",
    action: "PO raised",
    skuCode: "AC-1",
    at: "2026-12-07T10:03:00.000Z",
    postedAt: "2026-12-07T10:03:00.000Z",
    referenceLabel: "Booking",
    referenceNumber: "BO-2026-000001",
    actor: { name: "Priya", type: "user" },
    details: { customer: "Acme Traders", poNumber: "PO-260713-4821" },
    // THE ROW THIS WHOLE FEATURE EXISTS FOR: physical and reserved both moved,
    // availability did not.
    availability: availability(59, 0, 59, 64, 59, 5, 0),
    relatedCount: 2,
    related: [
      {
        id: "TXN-ISSUE",
        activityType: "STOCK_OUT",
        description: "5 Units issued from the warehouse against the PO",
        at: "2026-12-07T10:03:01.000Z",
        affectsStock: true,
        balanceKind: "onHand",
        previousStock: 64,
        updatedStock: 59,
        availability: availability(64, -5, 59, 64, 59, 0, 0),
      },
      {
        id: "TXN-RELEASE",
        activityType: "BOOKING_RELEASED",
        description:
          "5 Units released from the booking and issued against the PO — not returned to available stock",
        at: "2026-12-07T10:03:01.000Z",
        affectsStock: true,
        balanceKind: "booked",
        previousStock: 5,
        updatedStock: 0,
        availability: availability(59, 5, 64, 64, 64, 5, 0),
      },
    ],
  },
  {
    id: "ORD-BO-2026-000001-AC-1-created",
    activityType: "BOOKING_CREATED",
    label: "Booking",
    description: "5 Units requested, 5 Units confirmed from stock",
    action: "Booking confirmed",
    skuCode: "AC-1",
    at: "2026-12-07T10:02:00.000Z",
    postedAt: "2026-12-07T10:02:00.000Z",
    referenceLabel: "Booking",
    referenceNumber: "BO-2026-000001",
    actor: { name: "Priya", type: "user" },
    details: { customer: "Acme Traders" },
    availability: availability(64, -5, 59, 64, 64, 0, 5),
    relatedCount: 0,
    related: [],
  },
  {
    id: "TXN-ADJ",
    activityType: "ADJUSTMENT",
    label: "Adjustment",
    description: "64 Units added by adjustment",
    action: "Stock updated by hand",
    skuCode: "AC-1",
    at: "2026-12-07T10:01:00.000Z",
    postedAt: "2026-12-07T10:01:00.000Z",
    referenceLabel: null,
    referenceNumber: null,
    actor: { name: "Warehouse", type: "user" },
    details: {},
    availability: availability(0, 64, 64, 0, 64, 0, 0),
    relatedCount: 0,
    related: [],
  },
];

const SUMMARY = {
  skuCode: "AC-1",
  openingStock: 0, stockIn: 64, stockOut: 5, closingStock: 59,
  netChange: 59, movementCount: 2, derivedFromBalance: false,
  reserved: 15, available: 44,
  position: {
    physical: 59, reserved: 15, available: 44, pendingIndent: 8,
    inTransit: 0, consistent: true, found: true,
  },
};

const TRAIL = {
  available: 44, physical: 59, reserved: 15, pendingIndent: 8,
  depth: 5, truncated: false, reconciles: true,
  residual: { onHand: 0, reserved: 0, available: 0 },
  unreliableBefore: null, invariantHolds: true,
};

const respond = ({ trail = TRAIL, summary = SUMMARY, records = RECORDS } = {}) => {
  inventoryApi.getSkuActivity.mockResolvedValue({
    records, item: { skuCode: "AC-1", productName: "Basin Mixer", brand: "Koken" },
    total: 8, pages: 1, groups: records.length, hasMore: false, trail,
  });
  inventoryApi.getSkuActivitySummary.mockResolvedValue(summary);
  inventoryApi.listActivity.mockResolvedValue({
    records: [], total: 0, pages: 1, groups: 0, hasMore: false, trail: null,
  });
};

/** Put the store on a chosen SKU and let the screen's own fetch resolve. */
const show = async (opts) => {
  respond(opts);
  useActivityStore.setState({ skuCode: "AC-1" });
  render(<SkuActivityLog />);
  await screen.findByText("Basin Mixer", { exact: false });
};

beforeEach(() => {
  vi.clearAllMocks();
  useActivityStore.setState({
    skuCode: "", item: null, records: [], summary: null, position: null, trail: null,
    total: 0, groups: 0, hasMore: false, loading: true, loadingMore: false,
    error: null, exporting: false, limit: 40,
    activityTypes: [], skuOptions: [], skuSearchLoading: false,
    filters: {
      activityType: "", search: "", customer: "", reference: "", userId: "", from: "", to: "",
    },
  });
});
afterEach(cleanup);

// ════════════════════════════════════════════════════════════════════════════

describe("the four figures", () => {
  test("physical, reserved, available and pending indent are all on screen, told apart", async () => {
    await show();

    for (const label of ["Physical Stock", "Reserved Stock", "Available Stock", "Pending Indent"]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    // The numbers, not just the labels — a card showing the wrong figure is
    // worse than no card.
    expect(screen.getAllByText("59").length).toBeGreaterThan(0);
    expect(screen.getAllByText("15").length).toBeGreaterThan(0);
    expect(screen.getAllByText("44").length).toBeGreaterThan(0);
    expect(screen.getAllByText("8").length).toBeGreaterThan(0);
  });

  test("a SKU whose stored figures do not balance says so instead of being corrected", async () => {
    await show({
      summary: { ...SUMMARY, position: { ...SUMMARY.position, consistent: false } },
    });
    expect(screen.getByText(/do not balance/i)).toBeTruthy();
  });

  test("an incomplete ledger is declared rather than quietly reconstructed", async () => {
    await show({
      trail: { ...TRAIL, reconciles: false, residual: { onHand: 30, reserved: 0, available: 30 } },
    });
    expect(screen.getByText(/stock history is incomplete/i)).toBeTruthy();
  });
});

describe("the PO raise", () => {
  test("reports no change to available stock, not a second deduction", async () => {
    await show();

    const row = screen.getByText(/PO raised/).closest("tr");
    const cells = within(row).getAllByRole("cell");
    const text = cells.slice(-3).map((c) => c.textContent.trim());

    expect(text).toEqual(["59", "No change", "59"]);
  });

  test("still carries both of its real stock movements, one click away", async () => {
    await show();

    const row = screen.getByText(/PO raised/).closest("tr");
    expect(within(row).getByText(/2 related records/i)).toBeTruthy();

    fireEvent.click(row);

    expect(screen.getByText(/5 Units issued from the warehouse against the PO/)).toBeTruthy();
    expect(screen.getByText(/not returned to available stock/)).toBeTruthy();
    // And the physical movement it really did make.
    expect(screen.getByText("64 → 59")).toBeTruthy();
  });

  test("never says the units went back to available stock", async () => {
    await show();
    fireEvent.click(screen.getByText(/PO raised/).closest("tr"));

    const released = screen.getByText(/released from the booking/);
    expect(released.textContent).toMatch(/not returned to available stock/);
  });
});

describe("the availability column", () => {
  test("reads straight down: every row's remaining is the next row's previous", async () => {
    await show();

    const rows = screen.getAllByRole("row")
      .filter((r) => within(r).queryAllByRole("cell").length >= 8);

    // Newest first on screen, so walk upwards from the bottom.
    const triples = rows.map((r) => {
      const cells = within(r).getAllByRole("cell").slice(-3);
      return cells.map((c) => c.textContent.trim());
    }).reverse();

    expect(triples).toEqual([
      ["0", "+64", "64"],
      ["64", "−5", "59"],
      ["59", "No change", "59"],
      ["59", "−15", "44"],
    ]);

    for (let i = 1; i < triples.length; i += 1) {
      expect(triples[i][0]).toBe(triples[i - 1][2]);
    }
    // And the bottom of the column is what the Available card says.
    expect(triples[triples.length - 1][2]).toBe("44");
  });

  test("a deduction is red, an addition green and no change neutral", async () => {
    await show();

    const toneOf = (match) => {
      const row = screen.getByText(match).closest("tr");
      const cell = within(row).getAllByRole("cell").slice(-2)[0];
      return cell.querySelector("span").className;
    };

    expect(toneOf(/64 Units added by adjustment/)).toMatch(/text-success-700/);
    expect(toneOf(/15 Units requested/)).toMatch(/text-error-600/);
    expect(toneOf(/PO raised/)).toMatch(/text-slate-500/);
  });
});

describe("the table the brief asked for", () => {
  test("carries all eight columns", async () => {
    await show();
    // Scoped to the header row: "Customer" and "Activity" are also filter
    // labels, and a bare text query would find those instead.
    const head = screen.getAllByRole("columnheader").map((c) => c.textContent.trim());
    expect(head).toEqual([
      "Date & Time", "Activity", "What happened", "Reference",
      "Customer / Performed by", "Prev. Available", "Qty Change", "Remaining Available",
    ]);
  });

  test("names the customer and the person who acted", async () => {
    await show();
    expect(screen.getAllByText("Acme Traders").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Priya").length).toBeGreaterThan(0);
  });

  test("uses meaningful labels rather than event names", async () => {
    await show();
    expect(screen.getAllByText("PO Raised").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Stock Adjustment").length).toBeGreaterThan(0);
    // The technical type must not leak through.
    expect(screen.queryByText("BOOKING_CONFIRMED")).toBeNull();
    expect(screen.queryByText("PO_RAISED")).toBeNull();
  });

  test("the expanded row carries the full before/after set the brief lists", async () => {
    await show();
    fireEvent.click(screen.getByText(/PO raised/).closest("tr"));

    for (const label of [
      "Physical stock", "Reserved stock", "Available stock", "Pending indent",
      "Customer", "PO number", "Performed by",
    ]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
  });
});

describe("filters and export", () => {
  test("offers every filter the brief lists", async () => {
    await show();
    for (const label of [
      "Item", "SKU or product name", "Customer", "Booking / PO / Indent no.",
      "Activity", "From", "To",
    ]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
  });

  test("the export sends the filters that are on screen", async () => {
    await show();
    useActivityStore.setState({
      filters: {
        activityType: "PO_RAISED", search: "basin", customer: "Acme",
        reference: "4821", userId: "", from: "2026-12-01", to: "2026-12-07",
      },
    });

    fireEvent.click(screen.getByText("Export"));

    expect(inventoryApi.exportSkuActivity).toHaveBeenCalledWith("AC-1", expect.objectContaining({
      activityType: "PO_RAISED", search: "basin", customer: "Acme", reference: "4821",
      from: "2026-12-01", to: "2026-12-07",
    }));
  });
});

describe("a release that was never recorded", () => {
  /**
   * THE EXACT ROW THE CLIENT SCREENSHOTTED.
   *
   * "Booking auto-cancelled (7-day PO deadline) — Booking BO-2026-000213
   * cancelled after 7 days without a PO. 88 unit(s) returned to stock."
   * beside Previous 145 · No change · Remaining 145.
   *
   * The units really were returned. The ledger movement that should have
   * recorded it was dropped by the old dual-write breaker, so the log had
   * nothing to show — and said "No change", which claims nothing moved.
   */
  const EXPIRY_ROW = {
    id: "AUD-expiry-213",
    activityType: "AUDIT_EVENT",
    label: "Booking auto-cancelled (7-day PO deadline)",
    action: "Booking auto-cancelled (7-day PO deadline)",
    description:
      "Booking BO-2026-000213 cancelled after 7 days without a PO. 88 unit(s) returned to stock.",
    skuCode: "AC-1",
    at: "2026-11-25T10:22:50.000Z",
    postedAt: "2026-11-25T10:22:50.000Z",
    referenceLabel: "Booking",
    referenceNumber: "BO-2026-000213",
    actor: { name: "System", type: "system" },
    details: { bookingId: "BO-2026-000213" },
    availability: {
      previousAvailable: null,
      availableChange: null,
      updatedAvailable: null,
      previousPhysical: null,
      updatedPhysical: null,
      previousReserved: null,
      updatedReserved: null,
      previousIndent: null,
      updatedIndent: null,
      known: false,
      unrecorded: true,
      positionAt: { available: 145, physical: 145, reserved: 88 },
    },
    relatedCount: 0,
    related: [],
  };

  test('says "Not recorded", never "No change"', async () => {
    await show({ records: [EXPIRY_ROW] });

    const row = screen.getByText(/88 unit\(s\) returned to stock/).closest("tr");
    const cells = within(row).getAllByRole("cell").slice(-3);
    const text = cells.map((c) => c.textContent.trim());

    expect(text[1]).toBe("Not recorded");
    expect(text[1]).not.toBe("No change");
    // And the Remaining column does not assert a figure it cannot stand behind.
    expect(text[2]).toBe("—");
  });

  test("shows where availability stood, labelled as context not as a before/after", async () => {
    await show({ records: [EXPIRY_ROW] });

    const row = screen.getByText(/88 unit\(s\) returned to stock/).closest("tr");
    const cells = within(row).getAllByRole("cell").slice(-3);

    expect(cells[0].textContent).toContain("145");
    expect(cells[0].textContent.toLowerCase()).toContain("at the time");
    // 145 must appear ONCE, not as a 145 -> 145 pair, which is the misreading
    // the whole change exists to remove.
    expect(cells[2].textContent.trim()).toBe("—");
  });

  test("is amber, not the neutral grey of a row where nothing happened", async () => {
    await show({ records: [EXPIRY_ROW] });
    const row = screen.getByText(/88 unit\(s\) returned to stock/).closest("tr");
    const change = within(row).getAllByRole("cell").slice(-2)[0].querySelector("span");
    expect(change.className).toMatch(/text-warning-700/);
  });

  test("the expanded row explains that inventory is correct and must not be re-released", async () => {
    await show({ records: [EXPIRY_ROW] });
    fireEvent.click(screen.getByText(/88 unit\(s\) returned to stock/).closest("tr"));

    expect(screen.getByText(/never recorded in the stock ledger/i)).toBeTruthy();
    expect(screen.getByText(/Inventory is correct and needs no action/i)).toBeTruthy();
    expect(screen.getByText(/would create stock that does not exist/i)).toBeTruthy();
  });

  test("a row where nothing genuinely moved still reads No change", async () => {
    const dispatch = {
      ...EXPIRY_ROW,
      id: "BSE-dispatch",
      activityType: "STATUS_CHANGED",
      action: "Status changed",
      description: "Status changed from Ready for Dispatch to Dispatched",
      availability: {
        previousAvailable: 145, availableChange: 0, updatedAvailable: 145,
        previousPhysical: 145, updatedPhysical: 145,
        previousReserved: 0, updatedReserved: 0,
        previousIndent: 0, updatedIndent: 0,
        known: true, unrecorded: false, positionAt: null,
      },
    };
    await show({ records: [dispatch] });

    const row = screen.getByText(/Status changed from/).closest("tr");
    const text = within(row).getAllByRole("cell").slice(-3).map((c) => c.textContent.trim());
    expect(text).toEqual(["145", "No change", "145"]);
  });
});
