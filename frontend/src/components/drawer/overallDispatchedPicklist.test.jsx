import { describe, test, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

import { DispatchWorkflowSection } from "./DispatchWorkflowSection";
import { dispatchedPicklistFromSalesBooking } from "../../utils/picklistDocument";

/**
 * The overall picklist on the Dispatched table: ONE document with the total of
 * every dispatch, one line per SKU, nothing counted twice — and it follows the
 * table, so a new dispatch is in it straight away.
 *
 * The booking mirrors BO-2026-000295 as the desk saw it: SKUs sent in two
 * picklists and from several arrivals each, plus one released picklist.
 */
const PL1 = "2026-12-23T06:00:00.000Z";
const PL2 = "2026-12-23T09:00:00.000Z";
const RELEASED = "2026-12-23T07:00:00.000Z";
const sent = (at, arrivalKind, arrivalSeq, quantity, seq, status = "Dispatched") => ({
  at, arrivalKind, arrivalSeq, quantity, seq, status, dispatchedAt: at, statusAt: at,
});

const LINES = [
  {
    lineId: "l1", skuCode: "10099A", bookedQty: 37, confirmedQty: 37, pendingQty: 0, status: "Ready for Dispatch",
    dispatches: [sent(PL1, "booking", null, 37, 1)],
  },
  {
    lineId: "l2", skuCode: "100H.32-10", bookedQty: 15, confirmedQty: 10, pendingQty: 5, status: "Ready for Dispatch",
    allocations: [{ seq: 1, quantity: 10, at: "2026-12-23T01:00:00.000Z", status: "Ready for Dispatch" }],
    dispatches: [sent(PL1, "inward", 1, 10, 1)],
  },
  {
    lineId: "l3", skuCode: "113.250-10", bookedQty: 30, confirmedQty: 30, pendingQty: 0, status: "Ready for Dispatch",
    allocations: [
      { seq: 2, quantity: 5, at: "2026-12-23T02:00:00.000Z", status: "Ready for Dispatch" },
      { seq: 3, quantity: 5, at: "2026-12-23T03:00:00.000Z", status: "Ready for Dispatch" },
    ],
    dispatches: [
      sent(PL1, "booking", null, 20, 1),
      sent(PL1, "inward", 2, 5, 2),
      sent(PL2, "inward", 3, 5, 3),
      // Released: its units went back to Ready to Dispatch. Never counted.
      sent(RELEASED, "booking", null, 4, 4, "Cancelled"),
    ],
  },
  {
    lineId: "l4", skuCode: "121H.70-3", bookedQty: 20, confirmedQty: 20, pendingQty: 0, status: "Ready for Dispatch",
    allocations: [{ seq: 4, quantity: 8, at: "2026-12-23T04:00:00.000Z", status: "Ready for Dispatch" }],
    dispatches: [sent(PL1, "booking", null, 12, 1), sent(PL2, "inward", 4, 8, 2)],
  },
];

const BOOKING = { orderId: "BO-2026-000295", poNumber: "12345", locked: true, lines: LINES };

const renderSection = (lines, onDownload = vi.fn()) => render(
  <DispatchWorkflowSection
    lines={lines}
    orderId="BO-2026-000295"
    canManage
    poRaised
    onDispatch={vi.fn()}
    onSetStatus={vi.fn()}
    onCancel={vi.fn()}
    onViewDispatchedPicklist={vi.fn()}
    onDownloadDispatchedPicklist={onDownload}
  />,
);

const bySku = (doc) => Object.fromEntries(doc.lines.map((l) => [l.skuCode, l.quantity]));

describe("overall dispatched picklist", () => {
  test("the Dispatched table offers one picklist with the total of every dispatch", async () => {
    const onDownload = vi.fn();
    renderSection(LINES, onDownload);

    // 37 + 10 + (20 + 5 + 5) + (12 + 8) = 97; the released 4 are not in it.
    expect(screen.getByTestId("dispatched-picklist").textContent).toMatch(/Overall picklist · 97 pcs/);
    fireEvent.click(screen.getByRole("button", { name: "Download the overall dispatched picklist" }));
    await waitFor(() => expect(onDownload).toHaveBeenCalledTimes(1));

    const doc = dispatchedPicklistFromSalesBooking(BOOKING, onDownload.mock.calls[0][0]);
    expect(doc.allocationLabel).toBe("Overall Dispatched");
    // One line per SKU, each with its full total — no SKU listed twice.
    expect(doc.lines).toHaveLength(4);
    expect(bySku(doc)).toEqual({ "10099A": 37, "100H.32-10": 10, "113.250-10": 30, "121H.70-3": 20 });
  });

  test("a new dispatch is in the overall picklist as soon as it is in the table", async () => {
    const onDownload = vi.fn();
    const { rerender } = renderSection(LINES, onDownload);
    expect(screen.getByTestId("dispatched-picklist").textContent).toMatch(/97 pcs/);

    // Picklist 3: the 5 of 100H.32-10 still on indent arrive and go out.
    const more = LINES.map((l) => (l.lineId !== "l2" ? l : {
      ...l,
      confirmedQty: 15,
      pendingQty: 0,
      allocations: [...l.allocations, { seq: 5, quantity: 5, at: "2026-12-24T01:00:00.000Z", status: "Ready for Dispatch" }],
      dispatches: [...l.dispatches, sent("2026-12-24T06:00:00.000Z", "inward", 5, 5, 2)],
    }));
    rerender(
      <DispatchWorkflowSection
        lines={more}
        orderId="BO-2026-000295"
        canManage
        poRaised
        onDispatch={vi.fn()}
        onSetStatus={vi.fn()}
        onCancel={vi.fn()}
        onViewDispatchedPicklist={vi.fn()}
        onDownloadDispatchedPicklist={onDownload}
      />,
    );

    expect(screen.getByTestId("dispatched-picklist").textContent).toMatch(/102 pcs/);
    fireEvent.click(screen.getByRole("button", { name: "Download the overall dispatched picklist" }));
    await waitFor(() => expect(onDownload).toHaveBeenCalledTimes(1));
    const doc = dispatchedPicklistFromSalesBooking({ ...BOOKING, lines: more }, onDownload.mock.calls[0][0]);
    expect(bySku(doc)["100H.32-10"]).toBe(15);
    expect(doc.lines).toHaveLength(4);
  });

  test("nothing dispatched: no overall picklist is offered", () => {
    renderSection(LINES.map((l) => ({ ...l, dispatches: [] })));
    expect(screen.queryByTestId("dispatched-picklist")).toBeNull();
  });
});
