import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

vi.mock("react-hot-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock("../../services/sales", () => ({
  salesApi: { getPicklistRequests: vi.fn(), decidePicklistLine: vi.fn() },
}));
vi.mock("../../services/orders", () => ({
  ordersApi: { getPicklistAccess: vi.fn(), requestPicklistAccess: vi.fn() },
}));

import { salesApi } from "../../services/sales";
import { ordersApi } from "../../services/orders";
import {
  isPicklistLocked, orderWithSkus, batchWithSkus, skusOfOrder, skusOfBatch,
  PicklistAccessModal, PicklistRequestsSection,
} from "./PicklistAccess";

/**
 * MSIL picklist access after the Supply Date. The rule is the server's
 * (backend/utils/picklistAccess.js); these only send the right request, show
 * where each SKU stands, and cut the picklist down to the approved SKUs.
 */

beforeEach(() => vi.clearAllMocks());

const locked = {
  applies: true,
  open: false,
  supplyDate: "2026-12-19T18:30:00.000Z",
  canRequest: true,
  approvedSkus: ["A"],
  skus: [
    { skuCode: "A", state: "approved", accessUntil: "2026-12-25T18:29:59.999Z" },
    { skuCode: "B", state: "none" },
  ],
};

describe("helpers", () => {
  test("locked only when the rule applies and the date has passed", () => {
    expect(isPicklistLocked({ applies: false })).toBe(false);
    expect(isPicklistLocked({ applies: true, open: true })).toBe(false);
    expect(isPicklistLocked(locked)).toBe(true);
    expect(isPicklistLocked(null)).toBe(false);
  });

  test("the booking and an allocation are cut to the approved SKUs", () => {
    const order = { lineItems: [{ skuCode: "A" }, { skuCode: "B" }], items: [{ product: { code: "B" } }], value: { indent: 5 } };
    expect(skusOfOrder(order)).toEqual(["A", "B"]);
    const cut = orderWithSkus(order, ["A"]);
    expect(cut.lineItems).toEqual([{ skuCode: "A" }]);
    expect(cut.items).toEqual([]);
    expect(cut.value).toBeNull();

    const batch = { entries: [
      { line: { skuCode: "A" }, allocation: { status: "Booked" } },
      { line: { skuCode: "B" }, allocation: { status: "Booked" } },
      { line: { skuCode: "C" }, allocation: { status: "Cancelled" } },
    ] };
    expect(skusOfBatch(batch)).toEqual(["A", "B"]);
    expect(batchWithSkus(batch, ["B"]).entries.map((e) => e.line.skuCode)).toEqual(["B"]);
  });
});

describe("PicklistAccessModal (customer)", () => {
  test("shows each SKU and sends one request for the booking", async () => {
    const next = { ...locked, canRequest: false, skus: [locked.skus[0], { skuCode: "B", state: "pending" }] };
    ordersApi.requestPicklistAccess.mockResolvedValue(next);
    const onAccessChange = vi.fn();
    render(
      <PicklistAccessModal isOpen onClose={() => {}} orderNumber="BO-1" access={locked} onAccessChange={onAccessChange} />,
    );
    expect(screen.getByText(/20 Dec 2026/)).toBeTruthy();
    expect(screen.getByText(/Approved until 25 Dec 2026/)).toBeTruthy();
    expect(screen.getByText("Not requested")).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText("Why you need the picklist"), { target: { value: "dock" } });
    fireEvent.click(screen.getByRole("button", { name: /Request access/ }));
    await waitFor(() => expect(ordersApi.requestPicklistAccess).toHaveBeenCalledWith("BO-1", "dock"));
    await waitFor(() => expect(onAccessChange).toHaveBeenCalledWith(next));
  });

  test("offers the approved SKUs' picklist", () => {
    const onViewApproved = vi.fn();
    render(
      <PicklistAccessModal isOpen onClose={() => {}} orderNumber="BO-1" access={locked} onViewApproved={onViewApproved} viewableCount={1} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /View picklist \(1 approved SKU\)/ }));
    expect(onViewApproved).toHaveBeenCalled();
  });

  test("renders nothing when the rule does not apply", () => {
    const { container } = render(<PicklistAccessModal isOpen onClose={() => {}} access={{ applies: false }} />);
    expect(container.textContent).toBe("");
  });
});

describe("PicklistRequestsSection (desk)", () => {
  const request = {
    _id: "r1", requestedAt: "2026-12-21T05:00:00.000Z", note: "dock",
    lines: [{ skuCode: "A", status: "Pending" }, { skuCode: "B", status: "Approved", accessUntil: "2026-12-25T18:29:59.999Z", decidedByName: "Desk" }],
  };

  test("renders nothing without requests", async () => {
    salesApi.getPicklistRequests.mockResolvedValue([]);
    const { container } = render(<PicklistRequestsSection orderId="BO-1" canDecide />);
    await waitFor(() => expect(salesApi.getPicklistRequests).toHaveBeenCalledWith("BO-1"));
    expect(container.textContent).toBe("");
  });

  test("approves one SKU until the chosen day", async () => {
    salesApi.getPicklistRequests.mockResolvedValue([request]);
    salesApi.decidePicklistLine.mockResolvedValue({});
    const onChanged = vi.fn();
    render(<PicklistRequestsSection orderId="BO-1" canDecide onChanged={onChanged} />);
    await screen.findByText("Picklist Access Requests");
    expect(screen.getByText(/Approved · until 25 Dec 2026/)).toBeTruthy();
    // The customer's remark sits with the request.
    expect(screen.getByText("Customer remark")).toBeTruthy();
    expect(screen.getByText("dock")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^Approve$/ }));
    fireEvent.change(screen.getByLabelText("Access until for A"), { target: { value: "2026-12-30" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm approval/ }));
    await waitFor(() => expect(salesApi.decidePicklistLine)
      .toHaveBeenCalledWith("r1", "A", { decision: "approve", accessUntil: "2026-12-30" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  test("rejects with a reason", async () => {
    salesApi.getPicklistRequests.mockResolvedValue([request]);
    salesApi.decidePicklistLine.mockResolvedValue({});
    render(<PicklistRequestsSection orderId="BO-1" canDecide />);
    await screen.findByText("Picklist Access Requests");
    fireEvent.click(screen.getByRole("button", { name: /^Reject$/ }));
    fireEvent.change(screen.getByLabelText("Reject reason for A"), { target: { value: "Too late" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm rejection/ }));
    await waitFor(() => expect(salesApi.decidePicklistLine)
      .toHaveBeenCalledWith("r1", "A", { decision: "reject", reason: "Too late" }));
  });

  test("no decision controls without the permission", async () => {
    salesApi.getPicklistRequests.mockResolvedValue([request]);
    render(<PicklistRequestsSection orderId="BO-1" canDecide={false} />);
    await screen.findByText("Picklist Access Requests");
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });
});
