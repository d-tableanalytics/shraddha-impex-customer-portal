import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const navigate = vi.fn();
vi.mock("react-router-dom", async (orig) => ({ ...(await orig()), useNavigate: () => navigate }));
vi.mock("../../services/sales", () => ({ salesApi: { getTataDispatches: vi.fn() } }));

import { salesApi } from "../../services/sales";
import { TataDispatchesPanel } from "./TataDispatchesPanel";

/**
 * Tata Dispatches: one screen for every partial-dispatch booking, so overdue
 * and upcoming picklists are seen without opening each booking. The panel
 * only reads; it asks the server with whatever the filters say.
 */
const payload = {
  bookings: [{
    orderId: "BO-2026-000101", customerName: "Tata Motors", company: "Tata Motors Ltd", poNumber: "PO-T1",
    dispatchState: "In progress", lineCount: 1, openPicklists: 1, overduePicklists: 1,
    nextDispatchDate: "2026-12-10T18:30:00.000Z",
    totals: { bookedQty: 20, dispatchedQty: 12, onPicklistQty: 5, unallocatedQty: 3, pendingIndentQty: 0 },
  }],
  picklists: [{
    orderId: "BO-2026-000101", customerName: "Tata Motors", poNumber: "PO-T1", at: "2026-12-05T06:00:00.000Z",
    batch: 2, label: "Partial Dispatch 2", status: "PO Received", requestedDispatchDate: "2026-12-10T18:30:00.000Z",
    overdue: true, quantity: 5, remarks: null, skus: [{ skuCode: "TATA-1", quantity: 5 }],
  }],
  meta: { bookings: 1, picklists: 1, overdue: 1, dueToday: 0, dueThisWeek: 2, unallocatedQty: 3 },
};

const renderPanel = () => render(<MemoryRouter><TataDispatchesPanel /></MemoryRouter>);
const lastFilters = () => salesApi.getTataDispatches.mock.calls.at(-1)[0];

beforeEach(() => {
  navigate.mockClear();
  salesApi.getTataDispatches.mockReset();
  salesApi.getTataDispatches.mockResolvedValue(payload);
});

describe("Tata Dispatches", () => {
  test("lists each booking's balances and flags the overdue one", async () => {
    renderPanel();
    await screen.findByText("BO-2026-000101");
    expect(lastFilters()).toMatchObject({ state: "open", status: "", from: "", to: "", overdue: false, search: "" });
    expect(screen.getByText("Tata Motors")).toBeTruthy();
    expect(screen.getByText("In progress")).toBeTruthy();
    expect(screen.getByText("Overdue")).toBeTruthy();
    expect(screen.getByText("1 overdue")).toBeTruthy();
    expect(screen.getByText("2 due in 7 days")).toBeTruthy();
    expect(screen.getByText("3 units unscheduled")).toBeTruthy();
  });

  test("the picklist view shows each batch with its SKUs and date", async () => {
    renderPanel();
    await screen.findByText("BO-2026-000101");
    fireEvent.click(screen.getByRole("button", { name: "Picklists" }));
    expect(screen.getByText("Partial Dispatch 2")).toBeTruthy();
    expect(screen.getByText("TATA-1 x5")).toBeTruthy();
    // The stage cell (the status filter also lists the label as an option).
    expect(screen.getAllByText("Booking Received").some((el) => el.tagName === "TD")).toBe(true);
  });

  test("every filter is sent to the server", async () => {
    renderPanel();
    await screen.findByText("BO-2026-000101");
    fireEvent.change(screen.getByLabelText("Booking state"), { target: { value: "all" } });
    await waitFor(() => expect(lastFilters().state).toBe("all"));
    fireEvent.change(screen.getByLabelText("Picklist status"), { target: { value: "open" } });
    await waitFor(() => expect(lastFilters().status).toBe("open"));
    fireEvent.change(screen.getByLabelText("Dispatch from"), { target: { value: "2026-12-01" } });
    fireEvent.change(screen.getByLabelText("Dispatch to"), { target: { value: "2026-12-31" } });
    await waitFor(() => expect(lastFilters()).toMatchObject({ from: "2026-12-01", to: "2026-12-31" }));
    fireEvent.click(screen.getByText("1 overdue"));
    await waitFor(() => expect(lastFilters().overdue).toBe(true));
  });

  test("a row opens the booking, where every action is taken", async () => {
    renderPanel();
    fireEvent.click(await screen.findByText("BO-2026-000101"));
    expect(navigate).toHaveBeenCalledWith(expect.stringContaining("BO-2026-000101"));
  });

  test("an empty filtered view says so", async () => {
    salesApi.getTataDispatches.mockResolvedValue({ bookings: [], picklists: [], meta: {} });
    renderPanel();
    await screen.findByText("No Tata bookings in this view.");
    fireEvent.click(screen.getByLabelText("Overdue only"));
    await screen.findByText("No Tata bookings match these filters.");
  });
});
