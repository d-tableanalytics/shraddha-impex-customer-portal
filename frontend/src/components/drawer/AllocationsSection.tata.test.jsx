import { describe, test, expect, vi } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";

import { AllocationsSection } from "./AllocationsSection";

/**
 * The allocations panel on a Tata (partial-dispatch) booking: picklists are
 * carved from the booking's own reservation, so they read differently from
 * inward allocations — their own numbering, a per-SKU breakdown the
 * completion rule can be checked against, forward-only stages, an overdue
 * flag, Edit, and a cancel offered only under the partial-picklist key.
 */
const T = (d) => `2026-12-${String(d).padStart(2, "0")}T06:00:00.000Z`;
const NOW = new Date("2026-12-15T06:00:00.000Z");
const split = (seq, quantity, status, extra = {}) => ({
  seq, quantity, status, source: "split", at: T(seq),
  requestedDispatchDate: "2026-12-19T18:30:00.000Z", ...extra,
});

// 20 booked and reserved: 12 dispatched, 5 on an open picklist, 3 unallocated.
const tataLine = {
  lineId: "row-1", skuCode: "TATA-1", bookedQty: 20, confirmedQty: 20, pendingQty: 0, status: "PO Received",
  allocations: [
    split(1, 12, "Dispatched"),
    split(2, 5, "PO Received", { remarks: "Pune plant" }),
  ],
};
const untouched = { lineId: "row-2", skuCode: "TATA-2", bookedQty: 10, confirmedQty: 10, pendingQty: 0, allocations: [] };

describe("a partial-dispatch booking's allocations", () => {
  test("headed as partial dispatches, numbered on their own", () => {
    render(<AllocationsSection lines={[tataLine]} now={NOW} />);
    expect(screen.getByText("Original Booking")).toBeTruthy();
    expect(screen.getByText("Partial Dispatches")).toBeTruthy();
    expect(screen.getByText("Partial Dispatch 1")).toBeTruthy();
    expect(screen.getByText("Partial Dispatch 2")).toBeTruthy();
    expect(screen.queryByText(/Inward allocation/)).toBeNull();
  });

  test("the Original Booking table names every quantity, including a line on no picklist yet", () => {
    render(<AllocationsSection lines={[tataLine, untouched]} partialDispatch indentBySku={{ "TATA-1": 0 }} now={NOW} />);
    const headers = within(screen.getByTestId("original-booking")).getAllByRole("columnheader").map((h) => h.textContent);
    // No line has anything on the indent, so that column is left out.
    expect(headers).toEqual(["Product / SKU", "Booked", "Confirmed", "On picklists", "Dispatched", "Remaining", "Unallocated"]);
    const cells = (row) => within(row).getAllByRole("cell").map((c) => c.textContent);
    const [first, second] = screen.getAllByTestId("partial-summary");
    expect(cells(first)).toEqual(["TATA-1", "20", "20", "5", "12", "8", "3"]);
    expect(cells(second)).toEqual(["TATA-2", "10", "10", "0", "0", "10", "10"]);
    expect(cells(screen.getByTestId("original-booking-total"))).toEqual(["Total · 2 SKUs", "30", "30", "5", "12", "18", "13"]);
    expect(screen.getByTestId("dispatch-progress").textContent).toBe("12 of 30 dispatched");
    expect(screen.queryByText(/Initially confirmed/)).toBeNull();
  });

  test("a picklist is offered only its current and later stages", () => {
    const ready = { ...tataLine, allocations: [split(1, 12, "Ready for Dispatch")] };
    render(<AllocationsSection lines={[ready]} onStatusChange={vi.fn()} now={NOW} />);
    const select = screen.getByRole("combobox", { name: /Status of partial dispatch 1/i });
    const options = within(select).getAllByRole("option").map((o) => o.value);
    expect(options).toEqual(["Ready for Dispatch", "Dispatched", "Delivered"]);
  });

  test("an inward allocation still offers every stage", () => {
    const inward = { ...tataLine, allocations: [{ seq: 1, quantity: 4, at: T(1), status: "Ready for Dispatch", indentNumber: "PI-1" }] };
    render(<AllocationsSection lines={[inward]} onStatusChange={vi.fn()} now={NOW} />);
    const options = within(screen.getByRole("combobox")).getAllByRole("option").map((o) => o.value);
    expect(options).toContain("PO Received");
  });

  test("overdue after its requested day — flagged only while not yet dispatched", () => {
    const later = new Date("2026-12-22T06:00:00.000Z");
    render(<AllocationsSection lines={[tataLine]} now={later} />);
    // Dispatch 1 has gone out; only Dispatch 2 is overdue.
    expect(screen.getAllByText("Overdue")).toHaveLength(1);
    expect(screen.getAllByTestId("dispatch-date")).toHaveLength(2);
  });

  test("not overdue on or before the day", () => {
    render(<AllocationsSection lines={[tataLine]} now={NOW} />);
    expect(screen.queryByText("Overdue")).toBeNull();
  });

  test("Edit is offered on an unprocessed picklist only, and only with the handler", () => {
    const onEdit = vi.fn();
    const { rerender } = render(<AllocationsSection lines={[tataLine]} onEditPicklist={onEdit} now={NOW} />);
    const edits = screen.getAllByRole("button", { name: /Edit/ });
    expect(edits).toHaveLength(1);
    fireEvent.click(edits[0]);
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ kind: "split", number: 2, quantity: 5 }));

    rerender(<AllocationsSection lines={[tataLine]} now={NOW} />);
    expect(screen.queryByRole("button", { name: /Edit/ })).toBeNull();
  });

  test("remarks show on the staff view only", () => {
    const { rerender } = render(<AllocationsSection lines={[tataLine]} now={NOW} />);
    expect(screen.queryByText(/Pune plant/)).toBeNull();
    rerender(<AllocationsSection lines={[tataLine]} internal now={NOW} />);
    expect(screen.getByText(/Pune plant/)).toBeTruthy();
  });

  test("cancel is offered per kind: the reader's predicate decides", () => {
    const mixed = {
      ...tataLine,
      allocations: [split(2, 5, "PO Received"), { seq: 9, quantity: 4, at: T(9), status: "PO Received", indentNumber: "PI-1" }],
    };
    const onCancel = vi.fn();
    const { rerender } = render(
      <AllocationsSection lines={[mixed]} onCancelAllocation={onCancel} canCancelAllocation={(a) => a.source === "split"} now={NOW} />,
    );
    expect(screen.getAllByRole("button", { name: "Cancel" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledWith(mixed, mixed.allocations[0]);

    rerender(
      <AllocationsSection lines={[mixed]} onCancelAllocation={onCancel} canCancelAllocation={(a) => a.source !== "split"} now={NOW} />,
    );
    expect(screen.getAllByRole("button", { name: "Cancel" })).toHaveLength(1);
    expect(screen.getByText("Partial Dispatches")).toBeTruthy();
    expect(screen.getByText("Indent-to-Booking Allocations")).toBeTruthy();
  });

  test("a picklist cancelled on its own went back to the booking; one cancelled with the booking was released", () => {
    const alone = { ...tataLine, allocations: [split(1, 5, "Cancelled", { cancelledAt: T(3) })] };
    const { rerender } = render(<AllocationsSection lines={[alone]} partialDispatch now={NOW} />);
    expect(screen.getByText("Cancelled — returned to this booking")).toBeTruthy();
    expect(screen.getByText(/available for another picklist/)).toBeTruthy();

    const withBooking = { ...tataLine, allocations: [split(1, 5, "Cancelled", { statusAt: T(3) })] };
    rerender(<AllocationsSection lines={[withBooking]} partialDispatch now={NOW} />);
    expect(screen.getByText("Cancelled with the booking")).toBeTruthy();
    expect(screen.getByText(/released with the booking/)).toBeTruthy();
    expect(screen.queryByText("Cancelled — stock released")).toBeNull();
  });
});

describe("Partial Dispatches — reference, creator and creation time", () => {
  test("each picklist names its unique reference and who drew it", () => {
    const stamped = {
      ...tataLine,
      allocations: [
        split(1, 12, "Dispatched", { createdByName: "Admin One" }),
        split(2, 5, "PO Received", { createdByName: "Sales Person A" }),
      ],
    };
    render(<AllocationsSection lines={[stamped]} orderId="BO-2026-000777" now={NOW} />);
    expect(screen.getAllByTestId("picklist-reference").map((n) => n.textContent))
      .toEqual(["BO-2026-000777-PD1", "BO-2026-000777-PD2"]);
    expect(screen.getByText(/by Admin One/)).toBeTruthy();
    expect(screen.getByText(/by Sales Person A/)).toBeTruthy();
  });
});
