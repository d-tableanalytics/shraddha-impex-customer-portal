import { describe, test, expect } from "vitest";

import {
  istYmd, hasSplitBatches, followsPartialDispatch, eligibleQty, isOverdue, lineBreakdown, forwardStages,
} from "./tataDispatch";
import { allocationBatches } from "./allocationBatches";

/**
 * The client's copy of backend/utils/tataDispatch.js. The worked example is
 * the business one: 100 in stock, a Tata booking of 20, dispatched 12 / 5 / 3.
 */
const T = (d) => `2026-12-${String(d).padStart(2, "0")}T06:00:00.000Z`;
const split = (seq, quantity, status = "PO Received", extra = {}) => ({
  seq, quantity, status, source: "split", at: T(seq), requestedDispatchDate: "2026-12-20T00:00:00.000Z", ...extra,
});

describe("lineBreakdown — every quantity of a partial-dispatch line, named", () => {
  test("20 booked: 12 dispatched, 5 on a picklist, 3 not yet on any", () => {
    const line = {
      skuCode: "S", bookedQty: 20, confirmedQty: 20, pendingQty: 0,
      allocations: [split(1, 12, "Dispatched"), split(2, 5, "Ready for Dispatch")],
    };
    expect(lineBreakdown(line)).toEqual({
      bookedQty: 20,
      reservedQty: 20,
      pendingIndentQty: 0,
      onPicklistQty: 5,
      dispatchedQty: 12,
      deliveredQty: 0,
      remainingReservedQty: 8,
      unallocatedQty: 3,
      releasedQty: 0,
      cancelledPicklistQty: 0,
    });
    expect(eligibleQty(line)).toBe(3);
  });

  test("a picklist cancelled on its own returns its units to the line, not to stock", () => {
    const line = {
      skuCode: "S", confirmedQty: 20,
      allocations: [split(1, 12, "Dispatched"), split(2, 5, "Cancelled", { cancelledAt: T(3) })],
    };
    const b = lineBreakdown(line);
    expect(b.unallocatedQty).toBe(8);
    expect(b.cancelledPicklistQty).toBe(5);
    expect(b.releasedQty).toBe(0);
    expect(eligibleQty(line)).toBe(8);
  });

  test("a cancelled line released only what had not gone out", () => {
    const line = { skuCode: "S", status: "Cancelled", confirmedQty: 20, allocations: [split(1, 12, "Dispatched")] };
    const b = lineBreakdown(line);
    expect(b.releasedQty).toBe(8);
    expect(b.dispatchedQty).toBe(12);
    expect(b.unallocatedQty).toBe(0);
  });

  test("the live indent balance overrides the line's frozen pendingQty", () => {
    const line = { skuCode: "S", bookedQty: 20, confirmedQty: 15, pendingQty: 5, allocations: [] };
    expect(lineBreakdown(line).pendingIndentQty).toBe(5);
    expect(lineBreakdown(line, { waitingOnIndent: 2 }).pendingIndentQty).toBe(2);
  });
});

describe("followsPartialDispatch", () => {
  const withSplit = [{ allocations: [split(1, 5)] }];
  const cancelledSplit = [{ allocations: [split(1, 5, "Cancelled")] }];
  test("a Tata customer's booking, whatever is on it", () => {
    expect(followsPartialDispatch({ customerCategory: " tata " }, [])).toBe(true);
  });
  test("any booking with a live picklist, whatever its customer is now", () => {
    expect(hasSplitBatches(withSplit)).toBe(true);
    expect(followsPartialDispatch({ customerCategory: "Customer" }, withSplit)).toBe(true);
  });
  test("not a Regular booking, nor one whose only picklist is cancelled", () => {
    expect(followsPartialDispatch({ customerCategory: "Customer" }, cancelledSplit)).toBe(false);
    expect(followsPartialDispatch({ customerCategory: "MSIL" }, [{ allocations: [{ quantity: 3, at: T(1) }] }])).toBe(false);
  });
});

describe("isOverdue — flagged after the requested IST day, never before", () => {
  // Requested 20 Dec (stored as the IST day start, 19 Dec 18:30Z).
  const a = split(1, 5, "PO Received", { requestedDispatchDate: "2026-12-19T18:30:00.000Z" });
  test("on the day itself it is due, not overdue", () => {
    expect(isOverdue(a, new Date("2026-12-20T17:00:00.000Z"))).toBe(false); // 22:30 IST on the 20th
  });
  test("from the next IST day it is overdue", () => {
    expect(isOverdue(a, new Date("2026-12-20T18:31:00.000Z"))).toBe(true); // 00:01 IST on the 21st
  });
  test("dispatched or cancelled is never overdue", () => {
    const later = new Date("2026-12-30T00:00:00.000Z");
    expect(isOverdue({ ...a, status: "Dispatched" }, later)).toBe(false);
    expect(isOverdue({ ...a, status: "Cancelled" }, later)).toBe(false);
    expect(isOverdue({ ...a, requestedDispatchDate: null }, later)).toBe(false);
  });
  test("istYmd reads the IST calendar day", () => {
    expect(istYmd("2026-12-19T18:30:00.000Z")).toBe("2026-12-20");
    expect(istYmd("2026-12-19T18:29:00.000Z")).toBe("2026-12-19");
  });
});

describe("forwardStages", () => {
  test("a partial picklist is offered its own stage and later ones only", () => {
    expect(forwardStages("Ready for Dispatch").map((s) => s.key)).toEqual(["Ready for Dispatch", "Dispatched", "Delivered"]);
    expect(forwardStages("PO Received").map((s) => s.key)).toEqual(["PO Received", "Ready for Dispatch", "Dispatched", "Delivered"]);
  });
});

describe("allocationBatches numbers each kind on its own", () => {
  test("Inward allocation 1 and Partial Dispatch 1, 2 — the server's batchNumbers rule", () => {
    const lines = [{
      lineId: "L", skuCode: "S", confirmedQty: 30,
      allocations: [
        { seq: 1, quantity: 10, at: T(1), status: "PO Received", indentNumber: "PI-1" },
        split(2, 5, "Cancelled", { cancelledAt: T(4), at: T(2) }),
        split(3, 7, "PO Received", { at: T(3), remarks: "Pune plant" }),
      ],
    }];
    const batches = allocationBatches(lines);
    expect(batches.map((b) => [b.kind, b.number])).toEqual([["inward", 1], ["split", 1], ["split", 2]]);
    expect(batches[2].requestedDispatchDate).toBe("2026-12-20T00:00:00.000Z");
    expect(batches[2].remarks).toBe("Pune plant");
    expect(batches[0].requestedDispatchDate).toBeNull();
  });
});
