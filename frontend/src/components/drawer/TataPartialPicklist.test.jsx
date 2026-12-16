import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

vi.mock("react-hot-toast", () => {
  const toast = { success: vi.fn(), error: vi.fn() };
  return { default: toast, toast };
});

import toast from "react-hot-toast";
import { PartialPicklistModal, TataPartialPicklistButton } from "./TataPartialPicklist";
import { allocationBatches } from "../../utils/allocationBatches";

/**
 * The Generate / Edit Partial Picklist dialog. The business example: Tata
 * books 20; the customer asks for 12 (8 stay unallocated), then 5 (3 stay),
 * then the last 3. Every figure is recalculated as the quantity is typed.
 */
const T = (d) => `2026-12-${String(d).padStart(2, "0")}T06:00:00.000Z`;
const split = (seq, quantity, status) => ({
  seq, quantity, status, source: "split", at: T(seq), requestedDispatchDate: "2026-12-19T18:30:00.000Z",
  remarks: "first lot", createdByName: "Sales Person A",
});
const line = (allocations, extra = {}) => ({
  id: "L1", skuCode: "TATA-1", productName: "Hex Socket 10mm", bookedQty: 20, confirmedQty: 20, pendingQty: 0,
  status: "PO Received", allocations, ...extra,
});
const bookingWith = (lines) => ({ orderId: "BO-2026-000777", poNumber: "PO-T1", customerProfile: { customerName: "Tata Motors", customerCategory: "TATA" }, lines });
const fresh = bookingWith([line([])]);
const after12 = bookingWith([line([split(1, 12, "Dispatched")])]);
// 20 reserved: 12 dispatched, 5 on an unprocessed picklist, 3 unallocated.
const after12and5 = bookingWith([line([split(1, 12, "Dispatched"), split(2, 5, "PO Received")])]);
const batchOf = (b, i) => allocationBatches(b.lines.map((l) => ({ ...l, lineId: l.id })))[i];
const qtyBox = () => screen.getByLabelText("Quantity for TATA-1");
const remaining = () => screen.getByTestId("remaining-TATA-1").textContent;

beforeEach(() => { toast.success.mockClear(); toast.error.mockClear(); });

describe("generating: the live 20 → 12 / 5 / 3 calculation", () => {
  test("shows every quantity of the line and who the booking is for", () => {
    render(<PartialPicklistModal booking={fresh} onSubmit={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByText("Hex Socket 10mm")).toBeTruthy();
    expect(screen.getByText("PO-T1")).toBeTruthy();
    expect(screen.getByText("Tata Motors")).toBeTruthy();
    const cells = qtyBox().closest("tr").querySelectorAll("td");
    // [select, product, booked, confirmed, pending indent, dispatched, on picklists, eligible, qty, remaining]
    expect([...cells].slice(2, 8).map((c) => c.textContent)).toEqual(["20", "20", "0", "0", "0", "20"]);
    expect(remaining()).toBe("20");
  });

  test("12 of 20: 8 remain, recalculated as it is typed", () => {
    render(<PartialPicklistModal booking={fresh} onSubmit={vi.fn()} onClose={vi.fn()} />);
    fireEvent.change(qtyBox(), { target: { value: "1" } });
    expect(remaining()).toBe("19");
    fireEvent.change(qtyBox(), { target: { value: "12" } });
    expect(remaining()).toBe("8");
    expect(screen.getByTestId("picklist-units").textContent).toBe("12");
    expect(screen.getByTestId("remaining-after").textContent).toBe("8");
    expect(screen.getByLabelText("Include TATA-1").checked).toBe(true);
  });

  test("next time only 8 are eligible; 5 leaves 3", () => {
    render(<PartialPicklistModal booking={after12} onSubmit={vi.fn()} onClose={vi.fn()} />);
    const cells = qtyBox().closest("tr").querySelectorAll("td");
    expect(cells[5].textContent).toBe("12"); // dispatched
    expect(cells[7].textContent).toBe("8"); // eligible
    fireEvent.change(qtyBox(), { target: { value: "5" } });
    expect(remaining()).toBe("3");
  });

  test("'All' takes the whole eligible quantity; the header box selects every line", () => {
    const two = bookingWith([line([split(1, 12, "Dispatched"), split(2, 5, "PO Received")]), {
      id: "L2", skuCode: "TATA-2", bookedQty: 10, confirmedQty: 10, status: "PO Received", allocations: [],
    }]);
    render(<PartialPicklistModal booking={two} onSubmit={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByLabelText("All 3 of TATA-1"));
    expect(qtyBox().value).toBe("3");
    expect(remaining()).toBe("0");
    fireEvent.click(screen.getByLabelText("Select every eligible unit"));
    expect(screen.getByLabelText("Quantity for TATA-2").value).toBe("10");
    expect(screen.getByTestId("picklist-units").textContent).toBe("13");
    expect(screen.getByTestId("remaining-after").textContent).toBe("0");
  });

  test("an unticked line is left off whatever its box says", async () => {
    const onSubmit = vi.fn().mockResolvedValue({ success: true, data: { reference: "BO-2026-000777-PD1" } });
    render(<PartialPicklistModal booking={fresh} onSubmit={onSubmit} onClose={vi.fn()} />);
    fireEvent.change(qtyBox(), { target: { value: "12" } });
    fireEvent.click(screen.getByLabelText("Include TATA-1"));
    expect(remaining()).toBe("20");
    fireEvent.click(screen.getByText("Generate picklist"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Select at least one SKU"));
  });

  test("more than eligible is flagged at once and cannot be submitted", () => {
    const onSubmit = vi.fn();
    render(<PartialPicklistModal booking={after12} onSubmit={onSubmit} onClose={vi.fn()} />);
    fireEvent.change(qtyBox(), { target: { value: "9" } });
    expect(remaining()).toBe("-1");
    expect(screen.getByText("A quantity is above what is eligible.")).toBeTruthy();
    expect(screen.getByText("Generate picklist").closest("button").disabled).toBe(true);
    fireEvent.click(screen.getByText("Generate picklist"));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  test("sends the lines, the mandatory date and the instructions; names the new reference", async () => {
    const onSubmit = vi.fn().mockResolvedValue({ success: true, data: { reference: "BO-2026-000777-PD1" } });
    const onClose = vi.fn();
    render(<PartialPicklistModal booking={fresh} onSubmit={onSubmit} onClose={onClose} />);
    fireEvent.change(qtyBox(), { target: { value: "12" } });
    fireEvent.change(screen.getByLabelText("Requested dispatch date"), { target: { value: "" } });
    fireEvent.click(screen.getByText("Generate picklist"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("Enter the requested dispatch date.");

    fireEvent.change(screen.getByLabelText("Requested dispatch date"), { target: { value: "2026-12-20" } });
    fireEvent.change(screen.getByLabelText("Remarks"), { target: { value: "Pune plant, gate 3" } });
    fireEvent.click(screen.getByText("Generate picklist"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({
      lines: [{ lineId: "L1", quantity: 12 }], requestedDispatchDate: "2026-12-20", remarks: "Pune plant, gate 3",
    }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("BO-2026-000777-PD1"));
  });

  test("a server refusal (e.g. a concurrent picklist took the units) keeps the dialog open", async () => {
    const onSubmit = vi.fn().mockResolvedValue({ success: false, error: "Only 2 unit(s) of TATA-1 are left to put on a picklist" });
    const onClose = vi.fn();
    render(<PartialPicklistModal booking={fresh} onSubmit={onSubmit} onClose={onClose} />);
    fireEvent.change(qtyBox(), { target: { value: "12" } });
    fireEvent.click(screen.getByText("Generate picklist"));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Only 2 unit(s)")));
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("editing an unprocessed partial picklist", () => {
  test("prefilled, with the ceiling the server applies and a live remainder", () => {
    render(<PartialPicklistModal booking={after12and5} batch={batchOf(after12and5, 1)} onSubmit={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByText(/Edit Partial Dispatch 2/)).toBeTruthy();
    expect(qtyBox().value).toBe("5");
    expect(remaining()).toBe("3"); // up to 8 (5 on it + 3 unallocated)
    expect(screen.getByLabelText("Requested dispatch date").value).toBe("2026-12-20");
    expect(screen.getByLabelText("Remarks").value).toBe("first lot");
    fireEvent.change(qtyBox(), { target: { value: "7" } });
    expect(remaining()).toBe("1");
  });

  test("zero is not an edit — taking a SKU off is Cancel", () => {
    const onSubmit = vi.fn();
    render(<PartialPicklistModal booking={after12and5} batch={batchOf(after12and5, 1)} onSubmit={onSubmit} onClose={vi.fn()} />);
    fireEvent.change(qtyBox(), { target: { value: "0" } });
    fireEvent.click(screen.getByText("Save changes"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("at least 1"));
  });

  test("sends the batch, every SKU's quantity, the date and the remarks", async () => {
    const onSubmit = vi.fn().mockResolvedValue({ success: true, data: { changed: true } });
    const onClose = vi.fn();
    const batch = batchOf(after12and5, 1);
    render(<PartialPicklistModal booking={after12and5} batch={batch} onSubmit={onSubmit} onClose={onClose} />);
    fireEvent.change(qtyBox(), { target: { value: "7" } });
    fireEvent.change(screen.getByLabelText("Requested dispatch date"), { target: { value: "2026-12-24" } });
    fireEvent.change(screen.getByLabelText("Remarks"), { target: { value: "  " } });
    fireEvent.click(screen.getByText("Save changes"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({
      at: batch.at, lines: [{ lineId: "L1", quantity: 7 }], requestedDispatchDate: "2026-12-24", remarks: "",
    }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(toast.success).toHaveBeenCalledWith("Partial Dispatch 2 updated.");
  });
});

describe("the Create Partial Dispatch button", () => {
  test("opens the dialog with only what is unallocated", async () => {
    const onGenerate = vi.fn().mockResolvedValue({ success: true, data: {} });
    render(<TataPartialPicklistButton booking={after12and5} onGenerate={onGenerate} />);
    fireEvent.click(screen.getByText("Create Partial Dispatch"));
    fireEvent.click(screen.getByLabelText("All 3 of TATA-1"));
    fireEvent.click(screen.getByText("Generate picklist"));
    await waitFor(() => expect(onGenerate).toHaveBeenCalledWith(expect.objectContaining({ lines: [{ lineId: "L1", quantity: 3 }] })));
  });

  test("stays visible but disabled, with the reason, once every unit is allocated", () => {
    const full = bookingWith([line([split(1, 12, "Dispatched"), split(2, 8, "PO Received")])]);
    render(<TataPartialPicklistButton booking={full} onGenerate={vi.fn()} />);
    const btn = screen.getByText("Create Partial Dispatch").closest("button");
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("title")).toMatch(/already dispatched or on an active picklist/);
  });
});
