import { describe, test, expect } from "vitest";

import {
  picklistFromSalesBooking,
  picklistFromCustomerOrder,
  allocationPicklistFromSalesBooking,
  allocationPicklistFromCustomerOrder,
} from "./picklistDocument";
import { allocationBatches } from "./allocationBatches";

/**
 * Pick lists when indent stock arrived later.
 *
 * Booking 50, 30 confirmed at booking time, then inward allocation 1 (10) and
 * allocation 2 (5). The line's confirmedQty is 45. The booking's own pick list
 * covers the 30; each allocation has its own, so no unit is picked twice.
 */
const line = {
  id: "row-1",
  skuCode: "183H.35-8",
  bookedQty: 50,
  confirmedQty: 45,
  pendingQty: 5,
  unitPrice: 100,
  amount: 4500, // the server's figure, covering the allocations too
  allocations: [
    { seq: 1, quantity: 10, at: "2026-10-12T00:00:00Z", status: "PO Received" },
    { seq: 2, quantity: 5, at: "2026-10-14T00:00:00Z", status: "PO Received" },
  ],
};
// A SKU with nothing confirmed at booking time, only an allocation.
const onlyAllocated = {
  id: "row-2", skuCode: "SKU-B", bookedQty: 12, confirmedQty: 4, pendingQty: 8, unitPrice: 50,
  allocations: [{ seq: 1, quantity: 4, at: "2026-10-12T00:00:00Z" }],
};

const salesBooking = { orderId: "BO-2026-001025", poNumber: "PO-1", locked: true, lines: [line, onlyAllocated], value: { indent: { quantity: 13 } } };
const customerOrder = { orderNumber: "BO-2026-001025", poNumber: "PO-1", locked: true, lineItems: [line, onlyAllocated] };

describe("the booking's own pick list", () => {
  test.each([
    ["sales desk", () => picklistFromSalesBooking(salesBooking)],
    ["customer", () => picklistFromCustomerOrder(customerOrder)],
  ])("%s copy prints what was confirmed at booking time", (_, build) => {
    const doc = build();
    expect(doc.lines.map((l) => [l.skuCode, l.quantity, l.amount])).toEqual([["183H.35-8", 30, 3000]]);
    expect(doc.allocationLabel).toBeNull();
  });
});

describe("an inward allocation's pick list — every SKU booked in that batch", () => {
  // Batch 1 (12 Oct): 10 of 183H.35-8 and the 4 of SKU-B. Batch 2 (14 Oct): 5 of 183H.35-8.
  const [batch1, batch2] = allocationBatches([line, onlyAllocated]);

  test("sales desk copy: one document for the batch, every SKU in it, no indent section", () => {
    const doc = allocationPicklistFromSalesBooking(salesBooking, batch1);
    expect(doc.allocationLabel).toBe("Inward allocation 1");
    expect(doc.orderId).toBe("BO-2026-001025");
    expect(doc.poNumber).toBe("PO-1");
    expect(doc.lines.map((l) => [l.skuCode, l.quantity, l.amount, l.pendingQty])).toEqual([
      ["183H.35-8", 10, 1000, 0],
      ["SKU-B", 4, 200, 0],
    ]);
    expect(doc.totals.indent).toBeNull();
  });

  test("customer copy: a later batch is its own document", () => {
    const doc = allocationPicklistFromCustomerOrder(customerOrder, batch2);
    expect(doc.allocationLabel).toBe("Inward allocation 2");
    expect(doc.lines.map((l) => [l.skuCode, l.quantity])).toEqual([["183H.35-8", 5]]);
  });

  test("two indents of one SKU in a batch make one pick line", () => {
    const twice = {
      ...line,
      allocations: [
        { seq: 1, quantity: 10, indentNumber: "PI-A", at: "2026-10-12T00:00:00Z" },
        { seq: 2, quantity: 6, indentNumber: "PI-B", at: "2026-10-12T00:00:00Z" },
      ],
    };
    const [batch] = allocationBatches([twice]);
    const doc = allocationPicklistFromSalesBooking({ ...salesBooking, lines: [twice] }, batch);
    expect(doc.lines.map((l) => [l.skuCode, l.quantity])).toEqual([["183H.35-8", 16]]);
  });
});

describe("bookings without allocations", () => {
  test("are printed exactly as before", () => {
    const plain = { ...line, confirmedQty: 30, amount: 3000, allocations: [] };
    const doc = picklistFromSalesBooking({ ...salesBooking, lines: [plain] });
    expect(doc.lines.map((l) => [l.quantity, l.amount])).toEqual([[30, 3000]]);
  });
});

/**
 * A Tata partial picklist's paper: ONLY that batch's live quantities, its own
 * "Partial Dispatch N" label and its requested dispatch date. The booking's
 * own document leaves every picklisted unit off, so nothing is picked twice.
 */
describe("a Tata partial picklist's document", () => {
  const tata = {
    id: "row-t", skuCode: "TATA-1", bookedQty: 20, confirmedQty: 20, pendingQty: 0, unitPrice: 10,
    allocations: [
      { seq: 1, quantity: 12, at: "2026-12-01T06:00:00Z", status: "Dispatched", source: "split", requestedDispatchDate: "2026-12-04T18:30:00Z" },
      { seq: 2, quantity: 5, at: "2026-12-02T06:00:00Z", status: "Cancelled", source: "split", cancelledAt: "2026-12-03T06:00:00Z" },
      { seq: 3, quantity: 5, at: "2026-12-05T06:00:00Z", status: "PO Received", source: "split", requestedDispatchDate: "2026-12-19T18:30:00Z" },
    ],
  };
  const booking = { ...salesBooking, lines: [tata] };

  test("prints the selected batch only, labelled and dated", () => {
    const batches = allocationBatches([tata]);
    expect(batches.map((b) => b.number)).toEqual([1, 2, 3]);
    const doc = allocationPicklistFromSalesBooking(booking, batches[2]);
    expect(doc.allocationLabel).toBe("Partial Dispatch 3");
    expect(doc.requestedDispatchDate).toBe("2026-12-19T18:30:00Z");
    expect(doc.lines.map((l) => [l.skuCode, l.quantity])).toEqual([["TATA-1", 5]]);
  });

  test("a cancelled picklist prints nothing to pick", () => {
    const [, cancelled] = allocationBatches([tata]);
    const doc = allocationPicklistFromSalesBooking(booking, cancelled);
    expect(doc?.lines?.length ?? 0).toBe(0);
  });

  test("the booking's own document holds only what is on no picklist", () => {
    const doc = picklistFromSalesBooking(booking);
    // 20 reserved − 12 dispatched − 5 open picklist = 3 (the cancelled 5 is back on the booking).
    expect(doc.lines.map((l) => [l.skuCode, l.quantity])).toEqual([["TATA-1", 3]]);
    expect(doc.requestedDispatchDate).toBeUndefined();
  });

  test("an inward allocation carries no dispatch date", () => {
    const [batch1] = allocationBatches([line, onlyAllocated]);
    expect(allocationPicklistFromSalesBooking(salesBooking, batch1).requestedDispatchDate).toBeNull();
  });
});

describe("a partial picklist's paper names it", () => {
  const tata = {
    id: "row-t", skuCode: "TATA-1", bookedQty: 20, confirmedQty: 20, pendingQty: 0,
    allocations: [{
      seq: 1, quantity: 12, at: "2026-12-01T06:00:00Z", status: "PO Received", source: "split",
      requestedDispatchDate: "2026-12-19T18:30:00Z", remarks: "Gate 3", createdByName: "Sales Person A",
    }],
  };
  const [batch] = allocationBatches([tata]);

  test("internal copy: reference, instructions, creator and time", () => {
    const doc = allocationPicklistFromSalesBooking({ ...salesBooking, lines: [tata] }, batch);
    expect(doc.picklistReference).toBe("BO-2026-001025-PD1");
    expect(doc.picklistRemarks).toBe("Gate 3");
    expect(doc.picklistCreatedBy).toBe("Sales Person A");
    expect(doc.picklistCreatedAt).toBe("2026-12-01T06:00:00Z");
    expect(doc.lines.map((l) => l.quantity)).toEqual([12]);
  });

  test("customer copy: the reference and date, not staff remarks or names", () => {
    const doc = allocationPicklistFromCustomerOrder({ ...customerOrder, lineItems: [tata] }, batch);
    expect(doc.picklistReference).toBe("BO-2026-001025-PD1");
    expect(doc.requestedDispatchDate).toBe("2026-12-19T18:30:00Z");
    expect(doc.picklistRemarks).toBeNull();
    expect(doc.picklistCreatedBy).toBeNull();
  });
});
