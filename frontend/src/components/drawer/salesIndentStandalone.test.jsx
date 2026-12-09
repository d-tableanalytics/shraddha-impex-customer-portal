import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, act, within, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

/**
 * THE SALES DESK DRAWER'S THREE TABLES.
 *
 * ---------------------------------------------------------------------------
 * WHAT THE THREE ARE
 * ---------------------------------------------------------------------------
 *
 *   1. ALL BOOKINGS        the complete record of the booking — every order row
 *                          plus every STANDALONE indent line, which has no
 *                          order row to appear as.
 *   2. SUCCESSFULLY BOOKED `confirmedQty` only. Stock the booking actually
 *                          holds, with every indent quantity taken out.
 *   3. INDENTS             the WHOLE open indent: partial shortfalls and
 *                          standalone lines together, each marked with a Type.
 *
 * They replaced four — Booking Items, Standalone Indents, the Indent card and
 * (unchanged, still present) Allocations — where the desk had to read two
 * tables and add them up to answer "what is this customer still owed?".
 *
 * ---------------------------------------------------------------------------
 * WHAT A STANDALONE LINE IS, AND WHY IT IS THE AWKWARD ONE
 * ---------------------------------------------------------------------------
 *
 * A standalone indent line is one that no order row accounts for. Confirmation
 * only writes an order row when `confirmedQty > 0`, so a SKU stock could not
 * cover at all exists purely as a reservation — which is exactly the line a
 * desk cross-checking the customer's paper PO must not miss.
 *
 * It appears in TWO of the three tables, and that is deliberate: in All
 * Bookings because that table is the complete record of what was ordered, and
 * in Indents because it is wholly outstanding. It is not double-counting,
 * because no quantity is ever summed ACROSS the two tables — they answer
 * different questions. In All Bookings it is read-only, with an em dash in
 * every column that belongs to an order row, because inventing a zero there
 * would read as "booked none" rather than "never booked at all".
 *
 * ---------------------------------------------------------------------------
 * THE INVARIANTS THESE TESTS EXIST FOR
 * ---------------------------------------------------------------------------
 *
 * - No SKU is listed TWICE WITHIN one table. One SKU appearing twice on one
 *   table reads as two separate reservations and doubles what the desk thinks
 *   the customer is owed.
 * - Successfully Booked and Indents share no units: confirmed stock on one
 *   side, open reservation on the other. Their totals add up to the booking.
 * - Indents is the whole open indent. Partial + standalone, nothing missing.
 *
 * ---------------------------------------------------------------------------
 * AND WHY THE SCREEN MUST NOT WORK THE SPLIT OUT ITSELF
 * ---------------------------------------------------------------------------
 *
 * The drawer used to decide it by asking whether the SKU was in `draft`.
 * `draft` is the desk's UNSAVED working copy, so typing the missing SKU into
 * it made the warning about that SKU disappear — before anything had been
 * saved, and precisely while it still mattered. The server sends `standalone`
 * per line, computed by the same `bookingJourney.js` that builds the
 * confirmation email, and the screen honours it.
 *
 * The fixtures are the real payload `GET /sales/bookings/:orderId` produced for
 * a mixed booking (12 of a stocked SKU, 6 of 20 on a short one, and two SKUs
 * with no stock at all), copied from an end-to-end run rather than invented.
 */

vi.mock("react-hot-toast", () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("../../services/api", () => ({ api, describeRequestFailure: (_e, f) => f, refreshAccessToken: vi.fn() }));

import { SalesBookingDrawer } from "./SalesBookingDrawer";
import { useSalesStore } from "../../store/salesStore";
import { useUserStore } from "../../store/userStore";

const indentLine = (skuCode, quantity, standalone, productName, status = "Pending") => ({
  reservationId: `RES-${skuCode}`,
  skuCode,
  msilCode: `M-${skuCode}`,
  productName,
  quantity,
  standalone,
  status,
  expiresOn: "2026-12-02T07:39:42.915Z",
  supplyDate: null,
  supplyCheck: null,
  unitPrice: null,
  amount: null,
});

/** Two standalone lines and one partial — the mixed case. */
const MIXED_INDENT = {
  indentNumber: "PI-2026-000004",
  totalQuantity: 47,
  standaloneCount: 2,
  standaloneQuantity: 33,
  lines: [
    indentLine("SKU-PART", 14, false, "Torque Wrench 1/2in", "Partially Confirmed"),
    indentLine("SKU-ZERO", 25, true, "Impact Socket Set 10pc"),
    indentLine("SKU-ZERO2", 8, true, "Hex Key Set 9pc"),
  ],
};

const booking = (over = {}) => ({
  orderId: "BO-2026-000004",
  company: "Rao Motors",
  status: "PO Received",
  poNumber: "-",
  locked: false,
  pricing: null,
  totals: { booked: 18, indent: 47, total: 65 },
  lines: [
    { id: "l1", skuCode: "SKU-FULL", msilCode: "M-SKU-FULL", bookedQty: 12, confirmedQty: 12, pendingQty: 0, status: "PO Received", allocations: [] },
    { id: "l2", skuCode: "SKU-PART", msilCode: "M-SKU-PART", bookedQty: 20, confirmedQty: 6, pendingQty: 14, status: "PO Received", allocations: [] },
  ],
  indent: MIXED_INDENT,
  ...over,
});

const open = (b) => act(() => useSalesStore.setState({ selected: b, saving: false }));

/** Each of the three tables, by the test id its section carries. */
const allBookingsTable = () => screen.getByText("All Bookings").closest("div.bg-white");
const bookedTable = () => screen.queryByTestId("successfully-booked");
const indentsTable = () => screen.queryByTestId("indents");

/** Rows of a card, flattened, in the order they are painted. */
const rowsOf = (card) =>
  [...card.querySelectorAll("tr")].map((tr) =>
    [...tr.querySelectorAll("th,td")]
      .map((c) => c.textContent.replace(/\s+/g, " ").trim())
      .join(" | "));

/** How many rows of a table mention this SKU — the double-count check. */
const timesListed = (card, sku) =>
  rowsOf(card).filter((r) => new RegExp(`\\b${sku}\\b`).test(r)).length;

describe("the Sales Desk drawer's three tables", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUserStore.setState({ user: { _id: "a1", role: "Super Admin", permissions: ["*"] }, loading: false });
    api.get.mockResolvedValue({ data: { data: [] } });
    render(<MemoryRouter><SalesBookingDrawer /></MemoryRouter>);
  });

  test("🔴 exactly three tables, in the order the desk reads them", () => {
    open(booking());

    expect(screen.getByText("All Bookings")).toBeTruthy();
    expect(screen.getByText("Successfully Booked")).toBeTruthy();
    expect(screen.getByText("Indents")).toBeTruthy();

    // The old tables are gone, not merely renamed around.
    expect(screen.queryByText("Booking Items")).toBeNull();
    expect(screen.queryByTestId("standalone-indents")).toBeNull();

    // Painted in the order they were asked for: the first two both precede
    // Indents (DOCUMENT_POSITION_FOLLOWING), and Indents matches itself at 0.
    const against = (t) =>
      screen.getByText(t).compareDocumentPosition(screen.getByText("Indents"));
    expect(against("All Bookings") & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(against("Successfully Booked") & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(against("Indents")).toBe(0);
  });

  // ── 1. ALL BOOKINGS ──────────────────────────────────────────────────────

  test("🔴 All Bookings is the COMPLETE record — order rows and standalone lines", () => {
    open(booking());
    const all = rowsOf(allBookingsTable()).join("\n");

    // The two order rows…
    expect(all).toMatch(/SKU-FULL/);
    expect(all).toMatch(/SKU-PART/);
    // …and both materials that never became one.
    expect(all).toMatch(/SKU-ZERO\b/);
    expect(all).toMatch(/SKU-ZERO2/);
  });

  test("🔴 no SKU is listed twice inside All Bookings", () => {
    open(booking());
    const table = allBookingsTable();

    ["SKU-FULL", "SKU-PART", "SKU-ZERO2"].forEach((sku) => {
      expect(timesListed(table, sku)).toBe(1);
    });
    // SKU-ZERO's row also matches SKU-ZERO2 under a loose test, so it is
    // counted with a boundary that excludes the longer code.
    expect(rowsOf(table).filter((r) => /SKU-ZERO(?!2)/.test(r))).toHaveLength(1);
  });

  test("a standalone row carries its indent quantity, not an invented zero", () => {
    open(booking());
    const rows = rowsOf(allBookingsTable()).join("\n");

    expect(rows).toMatch(/SKU-ZERO.*Impact Socket Set 10pc.*Indent only.*\| 25 \|/);
    expect(rows).toMatch(/SKU-ZERO2.*Hex Key Set 9pc.*Indent only.*\| 8 \|/);
  });

  test("🔴 standalone rows are READ-ONLY — they have no order row to edit", () => {
    open(booking({ status: "Pending PO", locked: false }));
    const standaloneRows = [...allBookingsTable().querySelectorAll(
      '[data-testid="all-bookings-standalone-row"]',
    )];

    expect(standaloneRows).toHaveLength(2);
    standaloneRows.forEach((row) => {
      // No quantity box and no remove button: both are bound to `draft` by
      // index, and these rows are not in `draft` at all.
      expect(row.querySelectorAll("input")).toHaveLength(0);
      expect(row.querySelectorAll("button")).toHaveLength(0);
    });
  });

  // ── 2. SUCCESSFULLY BOOKED ───────────────────────────────────────────────

  test("🔴 Successfully Booked is confirmed stock ONLY — no indent anywhere in it", () => {
    open(booking());
    const rows = rowsOf(bookedTable()).join("\n");

    // The stocked line in full, and the partial line's CONFIRMED half.
    expect(rows).toMatch(/SKU-FULL.*\| 12 \|/);
    expect(rows).toMatch(/SKU-PART.*\| 6\s*of 20 ordered \|/);

    // Neither standalone line is here: they hold no stock at all.
    expect(rows).not.toMatch(/SKU-ZERO/);
  });

  test("the confirmed total is the booked figure, with no indent added to it", () => {
    open(booking());
    // 12 + 6 = 18, which is `totals.booked`. NOT 65, and not 32.
    expect(within(bookedTable()).getByText("18")).toBeTruthy();
  });

  test("a booking entirely on indent shows no booked rows, and says why", () => {
    open(booking({
      lines: [],
      totals: { booked: 0, indent: 33, total: 33 },
      indent: {
        indentNumber: "PI-2026-000009",
        totalQuantity: 33,
        standaloneCount: 2,
        standaloneQuantity: 33,
        lines: [
          indentLine("SKU-ZERO", 25, true, "Impact Socket Set 10pc"),
          indentLine("SKU-ZERO2", 8, true, "Hex Key Set 9pc"),
        ],
      },
    }));

    expect(screen.getByText(/entirely on indent/i)).toBeTruthy();
    expect(rowsOf(bookedTable()).join("\n")).not.toMatch(/SKU-ZERO/);
    // …while Indents carries both, in full.
    expect(rowsOf(indentsTable()).join("\n")).toMatch(/SKU-ZERO/);
    expect(within(indentsTable()).getByText("33")).toBeTruthy();
  });

  // ── 3. INDENTS ───────────────────────────────────────────────────────────

  test("🔴 Indents is the WHOLE open indent — partial and standalone together", () => {
    open(booking());
    const rows = rowsOf(indentsTable());

    // "Actions" because this fixture is a Super Admin, who holds
    // edit_booking_pre_po: the indent's own edit / withdraw controls.
    expect(rows[0]).toBe(
      "Booking ID | Indent ID | SKU / Product Code | MSIL Code | Product Name | Indent Quantity | Type | Status | Price | Actions",
    );
    expect(rows.join("\n")).toMatch(/SKU-PART.*Torque Wrench 1\/2in \| 14 \| Partial \|/);
    expect(rows.join("\n")).toMatch(/SKU-ZERO.*Impact Socket Set 10pc \| 25 \| Standalone \|/);
    expect(rows.join("\n")).toMatch(/SKU-ZERO2.*Hex Key Set 9pc \| 8 \| Standalone \|/);
  });

  test("🔴 the indent quantities add up to the whole indent, counted once", () => {
    open(booking());
    // 14 partial + 25 + 8 standalone = 47, which is `totals.indent`.
    expect(within(indentsTable()).getByText("47")).toBeTruthy();

    // And no SKU is in the table twice.
    ["SKU-PART", "SKU-ZERO2"].forEach((sku) => {
      expect(timesListed(indentsTable(), sku)).toBe(1);
    });
  });

  test("🔴 Successfully Booked and Indents share no units", () => {
    open(booking());
    // SKU-PART is the one line in both: 6 confirmed there, 14 outstanding here.
    // 6 + 14 = 20, the quantity ordered — so the two halves, never the whole.
    expect(rowsOf(bookedTable()).join("\n")).toMatch(/SKU-PART.*\| 6\s*of 20 ordered \|/);
    expect(rowsOf(indentsTable()).join("\n")).toMatch(/SKU-PART.*\| 14 \|/);

    // Booked 18 + indent 47 = 65 = totals.total, the booking counted once.
    expect(within(bookedTable()).getByText("18")).toBeTruthy();
    expect(within(indentsTable()).getByText("47")).toBeTruthy();
  });

  test("names the booking and the indent on every row, not just in a heading", () => {
    // The question this table answers is "is this indent really against THIS
    // booking?" — an answer carried down from a heading gets carried wrongly.
    open(booking());
    const table = indentsTable();

    expect(within(table).getAllByText("BO-2026-000004")).toHaveLength(3);
    // Three times in the body, once in the card heading.
    expect(within(table).getAllByText("PI-2026-000004").length).toBeGreaterThanOrEqual(3);
  });

  test("🔴 the SERVER's flag decides which rows are standalone, not the line table", () => {
    // SKU-PART IS in `lines`, so the old derivation would have called it
    // partial. The server says standalone — the case of a line the desk has
    // removed, or is about to — and the screen must say what the server says.
    open(booking({
      indent: {
        ...MIXED_INDENT,
        standaloneCount: 3,
        standaloneQuantity: 47,
        lines: MIXED_INDENT.lines.map((l) => ({ ...l, standalone: true })),
      },
    }));

    const rows = rowsOf(indentsTable()).join("\n");
    expect(rows).toMatch(/SKU-PART.*\| 14 \| Standalone \|/);
    // No row is typed Partial any more. Bounded on both sides so the status
    // "Partially Confirmed" in the next column cannot satisfy it.
    expect(rows).not.toMatch(/\| Partial \|/);
    expect(screen.getByText(/every outstanding line is standalone/i)).toBeTruthy();
  });

  test("an older payload with no flag still separates what is missing", () => {
    // Backward compatibility: a cached row predating the server flag falls back
    // to comparing against the line table, which is what the screen did before.
    // SKU-ZERO is not in `lines`, so it is still called out as standalone.
    open(booking({
      indent: {
        indentNumber: "PI-2026-000004",
        totalQuantity: 39,
        lines: [
          { ...indentLine("SKU-PART", 14, undefined, "Torque Wrench 1/2in", "Partially Confirmed"), standalone: undefined },
          { ...indentLine("SKU-ZERO", 25, undefined, "Impact Socket Set 10pc"), standalone: undefined },
        ],
      },
    }));

    const rows = rowsOf(indentsTable()).join("\n");
    expect(rows).toMatch(/SKU-ZERO.*\| 25 \| Standalone \|/);
    expect(rows).toMatch(/SKU-PART.*\| 14 \| Partial \|/);
  });

  test("a SKU the master has no name for shows a dash, not the code again", () => {
    open(booking({
      indent: { ...MIXED_INDENT, lines: [indentLine("SKU-ZERO", 25, true, null)] },
    }));
    expect(rowsOf(indentsTable()).join("\n")).toMatch(/SKU-ZERO \| M-SKU-ZERO \| — \| 25/);
  });

  test("🔴 a booking with no indent at all shows no Indents table", () => {
    open(booking({
      lines: [booking().lines[0]],
      totals: { booked: 12, indent: 0, total: 12 },
      indent: null,
    }));

    expect(indentsTable()).toBeNull();
    // …and the booked table is untouched.
    expect(rowsOf(bookedTable()).join("\n")).toMatch(/SKU-FULL.*\| 12 \|/);
  });

  test("a booking stock covered in full still says so, with an empty indent", () => {
    open(booking({
      lines: [booking().lines[0]],
      totals: { booked: 12, indent: 0, total: 12 },
      indent: { indentNumber: "PI-2026-000001", lines: [], totalQuantity: 0, standaloneCount: 0, standaloneQuantity: 0 },
    }));

    expect(screen.getByText(/stock covered this booking in full/i)).toBeTruthy();
    // No rows, so nothing for the desk to mistake for an outstanding line.
    expect(rowsOf(indentsTable()).join("\n")).not.toMatch(/SKU-/);
  });

  // ── ACCESS CONTROL ───────────────────────────────────────────────────────

  test("🔴 which materials are missing is not pricing — it survives without view_pricing", () => {
    useUserStore.setState({ user: { _id: "s1", role: "Sales", permissions: ["view_all_bookings"] }, loading: false });
    open(booking());

    // The money column is gone from both read-only tables; the identifiers,
    // names and quantities are operational facts and stay.
    // No Price (no view_pricing) and no Actions (no edit_booking_pre_po).
    expect(rowsOf(indentsTable())[0]).toBe(
      "Booking ID | Indent ID | SKU / Product Code | MSIL Code | Product Name | Indent Quantity | Type | Status",
    );
    expect(rowsOf(indentsTable()).join("\n")).toMatch(/Impact Socket Set 10pc \| 25 \| Standalone \|/);
    expect(rowsOf(indentsTable()).join("\n")).toMatch(/Hex Key Set 9pc \| 8 \| Standalone \|/);

    expect(rowsOf(bookedTable())[0]).not.toMatch(/Price/);
    expect(rowsOf(bookedTable()).join("\n")).toMatch(/SKU-FULL.*\| 12 \|/);
  });

  test("a held line keeps Convert / Cancel wherever it now sits", () => {
    // The MSIL supply decision moved tables with the line. Losing it would
    // quietly take the decision away from the desk.
    const held = {
      ...indentLine("SKU-ZERO", 25, true, "Impact Socket Set 10pc"),
      supplyCheck: { status: "Awaiting decision", reason: "MSIL supply date is after the dispatch date." },
    };
    open(booking({ indent: { ...MIXED_INDENT, lines: [held] } }));

    expect(within(indentsTable()).getByText("Convert")).toBeTruthy();
    expect(within(indentsTable()).getByText("Cancel")).toBeTruthy();
  });

  // ── EDITING THE INDENT ───────────────────────────────────────────────────

  /**
   * The controls are offered on BOTH kinds of line.
   *
   * A partial line's shortfall can also be moved from the booked table above
   * (type the line's TOTAL), but that is a different gesture answering a
   * different question — "how many does the customer want in all" rather than
   * "how many are still outstanding". The desk asked for the second, so every
   * row in this table carries it.
   */
  test("🔴 every indent line — partial and standalone — gets edit and withdraw", () => {
    open(booking());
    const rows = within(indentsTable()).getAllByRole("row").slice(1, -1);
    expect(rows.length).toBe(3);
    for (const row of rows) {
      expect(within(row).getByLabelText(/^Edit the indent line for /)).toBeTruthy();
      expect(within(row).getByLabelText(/^Withdraw the indent line for /)).toBeTruthy();
    }
  });

  test("🔴 without edit_booking_pre_po the indent is read-only", () => {
    useUserStore.setState({ user: { _id: "s3", role: "Sales", permissions: ["view_all_bookings", "view_pricing"] }, loading: false });
    open(booking());

    expect(rowsOf(indentsTable())[0]).not.toMatch(/Actions/);
    expect(within(indentsTable()).queryByLabelText(/^Edit the indent line for /)).toBeNull();
    expect(within(indentsTable()).queryByLabelText(/^Withdraw the indent line for /)).toBeNull();
  });

  test("the editor opens on the line's current SKU and quantity", async () => {
    open(booking());
    const row = within(indentsTable()).getAllByRole("row")[1];
    fireEvent.click(within(row).getByLabelText(/^Edit the indent line for /));

    const qty = within(indentsTable()).getByRole("spinbutton");
    expect(qty.value).toBe("14");
    // Save / discard replace the pencil and bin while the row is open.
    expect(within(indentsTable()).getByLabelText(/^Save the indent line for /)).toBeTruthy();
    expect(within(indentsTable()).getByLabelText(/^Discard the changes to /)).toBeTruthy();
  });

  /**
   * One row at a time — see the note on `editing` in IndentsSection. Each line
   * is its own reservation saved by its own request, so a shared draft could
   * commit three rows and have the fourth refused.
   */
  test("opening one editor disables the others", () => {
    open(booking());
    const rows = within(indentsTable()).getAllByRole("row").slice(1, -1);
    fireEvent.click(within(rows[0]).getByLabelText(/^Edit the indent line for /));

    expect(within(rows[1]).getByLabelText(/^Edit the indent line for /).disabled).toBe(true);
    expect(within(rows[2]).getByLabelText(/^Withdraw the indent line for /).disabled).toBe(true);
  });

  test("discarding closes the editor and changes nothing", () => {
    open(booking());
    const row = within(indentsTable()).getAllByRole("row")[1];
    fireEvent.click(within(row).getByLabelText(/^Edit the indent line for /));
    fireEvent.click(within(indentsTable()).getByLabelText(/^Discard the changes to /));

    expect(within(indentsTable()).queryByRole("spinbutton")).toBeNull();
    expect(rowsOf(indentsTable()).join(String.fromCharCode(10))).toMatch(/[|] 14 [|] Partial [|]/);
  });

  /**
   * The sentence that stops the dangerous misreading. A desk that assumed
   * withdrawing an indent put units back on the shelf would double-count the
   * next time it booked against them.
   */
  test("🔴 the table says plainly that editing the indent moves no stock", () => {
    open(booking());
    expect(screen.getByText(/moves no stock: a pending indent holds none/i)).toBeTruthy();
  });

  test("without assign_indent_stock the decision buttons are not offered", () => {
    useUserStore.setState({ user: { _id: "s2", role: "Sales", permissions: ["view_all_bookings"] }, loading: false });
    const held = {
      ...indentLine("SKU-ZERO", 25, true, "Impact Socket Set 10pc"),
      supplyCheck: { status: "Awaiting decision", reason: "MSIL supply date is after the dispatch date." },
    };
    open(booking({ indent: { ...MIXED_INDENT, lines: [held] } }));

    expect(within(indentsTable()).queryByText("Convert")).toBeNull();
    // The status itself is still reported — it is a fact, not an action.
    expect(within(indentsTable()).getByText("Awaiting decision")).toBeTruthy();
  });

  // ── WHO CREATED THE BOOKING MAKES NO DIFFERENCE ──────────────────────────

  test("🔴 a booking placed ON BEHALF of the customer fills the tables identically", () => {
    // Ownership is the customer's however it was created (bookingParty.js), so
    // the three tables must not vary with `createdByRole` / `reservedBy`.
    open(booking({
      createdByRole: "Sales",
      createdByName: "SI Team",
      reservedBy: "u-sales-1",
      customerName: "Rao Motors",
    }));

    expect(rowsOf(allBookingsTable()).join("\n")).toMatch(/SKU-ZERO/);
    expect(rowsOf(bookedTable()).join("\n")).toMatch(/SKU-FULL.*\| 12 \|/);
    expect(within(bookedTable()).getByText("18")).toBeTruthy();
    expect(within(indentsTable()).getByText("47")).toBeTruthy();
  });
});

/**
 * A WHOLE-STANDALONE BOOKING — the one the Sales Desk could not show at all.
 *
 * Stock covered none of it, so the server shapes the booking from its own
 * reservations and `selected.lines` IS every material on the request. All
 * Bookings must therefore NOT also append the standalone rows: they are the
 * same materials, and printing each twice in one table is precisely the
 * double-count the invariant above exists to prevent.
 */
describe("a booking where nothing was booked at all", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUserStore.setState({ user: { _id: "a1", role: "Super Admin", permissions: ["*"] }, loading: false });
    api.get.mockResolvedValue({ data: { data: [] } });
    render(<MemoryRouter><SalesBookingDrawer /></MemoryRouter>);
  });

  const STANDALONE_ONLY = booking({
    orderId: "BO-2026-000009",
    status: "Pending Indent",
    standaloneIndent: true,
    totals: { booked: 0, indent: 33, total: 33 },
    lines: [
      { id: "s1", skuCode: "SKU-ZERO", msilCode: "M-SKU-ZERO", bookedQty: 25, confirmedQty: 0, pendingQty: 25, status: "Pending Indent", allocations: [] },
      { id: "s2", skuCode: "SKU-ZERO2", msilCode: "M-SKU-ZERO2", bookedQty: 8, confirmedQty: 0, pendingQty: 8, status: "Pending Indent", allocations: [] },
    ],
    indent: {
      indentNumber: "PI-2026-000009",
      totalQuantity: 33,
      standaloneCount: 2,
      standaloneQuantity: 33,
      lines: [
        indentLine("SKU-ZERO", 25, true, "Impact Socket Set 10pc"),
        indentLine("SKU-ZERO2", 8, true, "Hex Key Set 9pc"),
      ],
    },
  });

  test("🔴 no SKU is listed twice in All Bookings", () => {
    open(STANDALONE_ONLY);
    expect(timesListed(allBookingsTable(), "SKU-ZERO")).toBe(1);
    expect(timesListed(allBookingsTable(), "SKU-ZERO2")).toBe(1);
  });

  test("the appended standalone rows are suppressed — the draft already is them", () => {
    open(STANDALONE_ONLY);
    expect(screen.queryAllByTestId("all-bookings-standalone-row")).toHaveLength(0);
  });

  test("the Indents table still lists the whole open indent", () => {
    open(STANDALONE_ONLY);
    expect(timesListed(indentsTable(), "SKU-ZERO")).toBe(1);
    expect(timesListed(indentsTable(), "SKU-ZERO2")).toBe(1);
  });

  test("it says why the items cannot be edited", () => {
    open(STANDALONE_ONLY);
    expect(screen.getByText(/Nothing on this booking was covered by stock/)).toBeTruthy();
  });

  test("a MIXED booking still appends its standalone rows", () => {
    // The suppression is for the whole-standalone case only; a booking with
    // some order rows still needs its indent-only materials shown there.
    open(booking());
    expect(screen.queryAllByTestId("all-bookings-standalone-row").length).toBeGreaterThan(0);
    expect(timesListed(allBookingsTable(), "SKU-ZERO")).toBe(1);
  });
});
