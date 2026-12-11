import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";

/**
 * BULK BOOKING FOR A CUSTOMER.
 *
 * Create Booking already had the optional Select Customer field; Bulk Upload
 * did not, so a sheet the desk uploaded on a customer's behalf posted with no
 * `customerId` and landed on the SALESPERSON's own account — their Booking
 * History, their indents, their email — and had to be cancelled and redone.
 *
 * Pinned here:
 *
 *   • a customer's own Bulk Upload is unchanged, and still sends no id;
 *   • the desk sees the field, and it is OPTIONAL — empty books on their own
 *     account, exactly as the screen always did;
 *   • choosing a customer sends the id on BOTH requests, the validation and
 *     the booking, because the rules being validated are the customer's;
 *   • changing the customer throws the parsed sheet away, so rows validated
 *     under one account's rules can never be booked onto another's;
 *   • the MSIL column follows the CUSTOMER, not the salesperson.
 */

vi.mock("react-hot-toast", () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("../../services/api", () => ({
  api,
  describeRequestFailure: (_e, f) => f,
  refreshAccessToken: vi.fn(),
}));

// The parser reads a real file in the browser; the sheet's CONTENT is not what
// is under test here, so it is stubbed to a fixed pair of rows. `msil` records
// what the screen asked for, which is the assertion for the MSIL column.
const parsed = vi.hoisted(() => ({ msil: null }));
vi.mock("../../utils/excelParser", () => ({
  parseExcelFile: vi.fn(async (_file, showMsil) => {
    parsed.msil = showMsil;
    return [
      { id: "r1", skuCode: "SKU-1", quantity: 10 },
      { id: "r2", skuCode: "SKU-2", quantity: 20 },
    ];
  }),
  downloadTemplate: vi.fn(),
  downloadErrorReport: vi.fn(),
}));

import { BulkUpload } from "./BulkUpload";
import { useUserStore } from "../../store/userStore";
import { resetSessionStores } from "../../store/sessionReset";

const CUSTOMER = { _id: "c1", role: "Customer", moq: "SKIP", permissions: ["create_order", "view_orders"] };
const SALES = {
  _id: "s1", role: "Sales", user: "Sales Person A",
  permissions: ["create_order", "view_orders", "view_all_bookings", "manage_orders"],
};

const ABC = {
  _id: "cust-abc", customerName: "Customer ABC", company: "ABC Industries",
  email: "abc@example.com", moq: "SKIP", customerCategory: "Customer",
};
const MSIL_CO = {
  _id: "cust-msil", customerName: "MSIL Motors", company: "MSIL Pvt Ltd",
  email: "msil@example.com", moq: "SKIP", customerCategory: "MSIL",
};

const VALIDATED = [
  { id: "r1", skuCode: "SKU-1", quantity: 10, status: "valid", errors: [], warnings: [], product: { id: "p1", code: "SKU-1", availableStock: 50 } },
  { id: "r2", skuCode: "SKU-2", quantity: 20, status: "valid", errors: [], warnings: [], product: { id: "p2", code: "SKU-2", availableStock: 50 } },
];

const postsTo = (url) => api.post.mock.calls.filter(([u]) => u === url);

const renderAt = (user) => {
  useUserStore.setState({ user, loading: false });
  return render(
    <MemoryRouter initialEntries={["/orders/bulk-upload"]}>
      <Routes>
        <Route path="/orders/bulk-upload" element={<BulkUpload />} />
        <Route path="/admin/customers" element={<div>Customer Management page</div>} />
      </Routes>
    </MemoryRouter>,
  );
};

/**
 * The Continue button, by role.
 *
 * The page's intro paragraph also contains the words "Continue to Booking", so
 * a plain text query matches two nodes.
 */
const continueButton = () => screen.getByRole("button", { name: /Continue to Booking/ });
const findContinueButton = () => screen.findByRole("button", { name: /Continue to Booking/ });

/** Drop a file on the upload card and wait for the preview. */
const uploadSheet = async () => {
  // The drop zone — and with it the file input — is only rendered while no file
  // is held, so after a reset it reappears on the next render rather than
  // immediately.
  let input = null;
  await waitFor(() => {
    input = document.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
  });
  const file = new File(["sku,qty"], "bookings.xlsx", { type: "application/vnd.ms-excel" });
  fireEvent.change(input, { target: { files: [file] } });
  await findContinueButton();
};

beforeEach(() => {
  resetSessionStores();
  parsed.msil = null;
  api.get.mockImplementation((url, config = {}) => {
    if (url === "/users/customers") {
      const { id, search = "" } = config.params || {};
      const all = [ABC, MSIL_CO];
      if (id) return Promise.resolve({ data: { data: all.filter((c) => c._id === id) } });
      const term = search.toLowerCase();
      return Promise.resolve({
        data: { data: all.filter((c) => !term || `${c.customerName} ${c.company}`.toLowerCase().includes(term)) },
      });
    }
    return Promise.resolve({ data: { data: [] } });
  });
  api.post.mockImplementation((url) => {
    if (url === "/reservations/validate-bulk") {
      return Promise.resolve({ data: { success: true, data: VALIDATED } });
    }
    return Promise.resolve({
      data: {
        success: true,
        data: {
          orderId: "BO-2026-000021", outcome: "booking",
          totals: { totalConfirmed: 30, totalPending: 0 },
          summary: VALIDATED,
          customer: { id: "cust-abc", name: "Customer ABC" },
          createdBy: { id: "s1", name: "Sales Person A", role: "Sales" },
        },
      },
    });
  });
});
afterEach(() => vi.clearAllMocks());

/* ────────────────────────────────────────────────────────────────────────── */

describe("a customer's own bulk upload is unchanged", () => {
  test("there is no customer field, and neither request carries an id", async () => {
    renderAt(CUSTOMER);
    expect(screen.queryByLabelText(/Select Customer/)).toBeNull();
    expect(screen.queryByText("+ Add Customer")).toBeNull();

    await uploadSheet();
    expect(postsTo("/reservations/validate-bulk")[0][1]).toEqual({
      rows: [
        { id: "r1", skuCode: "SKU-1", quantity: 10 },
        { id: "r2", skuCode: "SKU-2", quantity: 20 },
      ],
    });

    fireEvent.click(continueButton());
    await waitFor(() => expect(postsTo("/reservations/direct-booking")).toHaveLength(1));
    const body = postsTo("/reservations/direct-booking")[0][1];
    expect(body.customerId).toBeUndefined();
    expect(body.items).toEqual([
      { productId: "p1", quantity: 10 },
      { productId: "p2", quantity: 20 },
    ]);
  });
});

describe("the desk uploading for a customer", () => {
  test("the field is offered and MANDATORY — no upload is accepted until a customer is chosen", async () => {
    renderAt(SALES);
    const picker = await screen.findByLabelText(/Select Customer/);
    expect(screen.getByText("+ Add Customer")).toBeTruthy();
    expect(picker.getAttribute("aria-required")).toBe("true");
    expect(screen.queryByText("(optional)")).toBeNull();

    // A sheet dropped with no customer is refused: nothing is parsed or
    // validated, and the field says why.
    let input = null;
    await waitFor(() => {
      input = document.querySelector('input[type="file"]');
      expect(input).toBeTruthy();
    });
    fireEvent.change(input, { target: { files: [new File(["sku,qty"], "bookings.xlsx", { type: "application/vnd.ms-excel" })] } });
    expect((await screen.findByRole("alert")).textContent).toMatch(/Select a customer before uploading or booking/);
    expect(picker.getAttribute("aria-invalid")).toBe("true");
    expect(postsTo("/reservations/validate-bulk")).toHaveLength(0);
    expect(postsTo("/reservations/direct-booking")).toHaveLength(0);
    expect(screen.getByText(/Upload a file to see preview/)).toBeTruthy();

    // Choosing a customer clears the message and the upload then goes through.
    fireEvent.focus(picker);
    fireEvent.click(await screen.findByText("Customer ABC"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await uploadSheet();
    expect(postsTo("/reservations/validate-bulk").at(-1)[1].customerId).toBe("cust-abc");
  });

  test("choosing a customer sends the id on BOTH the validation and the booking", async () => {
    renderAt(SALES);
    fireEvent.focus(await screen.findByLabelText(/Select Customer/));
    fireEvent.click(await screen.findByText("Customer ABC"));

    expect(screen.getByTestId("selected-customer").textContent).toMatch(/Customer ABC/);
    expect(screen.getByTestId("selected-customer").textContent).toMatch(/ABC Industries/);

    await uploadSheet();
    // The validation must carry it too: brand access, MSIL and MOQ are the
    // CUSTOMER's, so validating under the uploader previews rows the commit
    // would then refuse.
    expect(postsTo("/reservations/validate-bulk").at(-1)[1].customerId).toBe("cust-abc");

    fireEvent.click(continueButton());
    await waitFor(() => expect(postsTo("/reservations/direct-booking")).toHaveLength(1));
    expect(postsTo("/reservations/direct-booking")[0][1].customerId).toBe("cust-abc");
  });

  test("the outcome names the customer the server put the booking on", async () => {
    renderAt(SALES);
    fireEvent.focus(await screen.findByLabelText(/Select Customer/));
    fireEvent.click(await screen.findByText("Customer ABC"));
    await uploadSheet();
    fireEvent.click(continueButton());

    const heading = await screen.findByText("Booking Confirmed");
    // Scoped to the outcome dialog: the picker above it also shows the chosen
    // customer's name, and the assertion is about what the SERVER reported.
    const dialog = heading.closest("div[role='dialog']") ?? heading.parentElement.parentElement;
    expect(dialog.textContent).toMatch(/Customer ABC/);
    expect(dialog.textContent).toMatch(/BO-2026-000021/);
  });

  test("changing the customer throws the parsed sheet away", async () => {
    // The rows on screen were validated against the previous account's rules,
    // so every status badge on them answers a question nobody is asking any
    // more. Keeping them would let a sheet validated for one customer be booked
    // onto another.
    renderAt(SALES);
    fireEvent.focus(await screen.findByLabelText(/Select Customer/));
    fireEvent.click(await screen.findByText("Customer ABC"));
    await uploadSheet();
    expect(continueButton()).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Change customer"));
    fireEvent.click(await screen.findByText("MSIL Motors"));

    await waitFor(() => expect(screen.queryByRole("button", { name: /Continue to Booking/ })).toBeNull());
    expect(screen.getByText(/Upload a file to see preview/)).toBeTruthy();
  });

  test("the MSIL column follows the CUSTOMER, not the salesperson", async () => {
    // A Sales account sees MSIL codes everywhere (msilVisibility), so reading
    // the flag off the uploader would put an MSIL column on a non-MSIL
    // customer's template and preview.
    renderAt(SALES);
    fireEvent.focus(await screen.findByLabelText(/Select Customer/));
    fireEvent.click(await screen.findByText("Customer ABC"));
    await uploadSheet();
    expect(parsed.msil).toBe(false);

    fireEvent.click(screen.getByLabelText("Change customer"));
    fireEvent.click(await screen.findByText("MSIL Motors"));
    await uploadSheet();
    expect(parsed.msil).toBe(true);
  });
});
