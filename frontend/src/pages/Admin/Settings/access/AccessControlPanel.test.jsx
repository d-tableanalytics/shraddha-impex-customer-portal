import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";

/**
 * The unified Roles & Permissions panel. Identical in both repositories.
 *
 * Only the admin API is mocked: the store, the matrix rules and the permission
 * helpers are real.
 */

vi.mock("../../../../services/admin", () => ({
  adminApi: {
    getRoles: vi.fn(),
    getUsers: vi.fn(),
    getUnifiedRegistry: vi.fn(),
    getModuleRegistry: vi.fn(),
    updateRole: vi.fn(),
    createRole: vi.fn(),
    deleteRole: vi.fn(),
    updateUserAccessAllPanels: vi.fn(),
    updateUserAccess: vi.fn(),
  },
}));
vi.mock("react-hot-toast", () => ({ default: { success: vi.fn(), error: vi.fn() }, Toaster: () => null }));

import { adminApi } from "../../../../services/admin";
import { useAdminStore } from "../../../../store/adminStore";
import { useUserStore } from "../../../../store/userStore";
import { AccessControlPanel } from "./AccessControlPanel";

const RULES = {
  narrowed: { "administration.customers": { actions: ["view", "create", "edit"], key: "manage_customer_users" } },
  derived: { "customer_portal.create_booking": ["view"], "administration.overview": ["view"] },
};
const REGISTRY = {
  actions: ["view", "create", "edit", "delete", "approve"],
  rules: RULES,
  scope: "all",
  modules: [
    { key: "customer_portal", label: "Customer Portal", portals: ["customer"], submodules: [
      { key: "create_booking", label: "New Booking", path: "/orders/new", portals: ["customer"], actions: ["view", "create"] },
    ] },
    { key: "sales", label: "Sales Desk", portals: ["customer"], submodules: [
      { key: "bookings", label: "Booking Desk", path: "/sales", portals: ["customer"], actions: ["view", "create", "edit", "delete", "approve"] },
    ] },
    { key: "o2d", label: "FMS", portals: ["employee"], submodules: [
      { key: "orders", label: "Order Tracker", path: "/fms/o2d/orders", portals: ["employee"], actions: ["view", "create", "edit", "delete", "approve"] },
      { key: "hold", label: "Hold & Resume", path: null, portals: ["employee"], actions: ["edit"] },
    ] },
    { key: "administration", label: "Administration", portals: ["customer", "employee"], submodules: [
      { key: "customers", label: "Customer Management", path: "/admin/customers", portals: ["customer"], actions: ["view", "create", "edit", "delete"] },
      { key: "users", label: "User Management", path: "/admin/users", portals: ["customer", "employee"], actions: ["view", "create", "edit", "delete"] },
    ] },
  ],
};
const SALES = {
  _id: "r-sales", name: "Sales", isSystem: true, userCount: 2, updatedAt: "1",
  description: "Works the sales desk.",
  permissions: ["manage_customer_users"],
  legacyGrants: [],
  grants: [
    { module: "sales", submodule: "bookings", actions: ["view", "approve"] },
    { module: "o2d", submodule: "orders", actions: ["view"] },
  ],
};
const SUPER = { _id: "r-super", name: "Super Admin", isSuperAdmin: true, isSystem: true, grants: [], permissions: [], userCount: 1, effectivePermissions: ["*"] };
const CUSTOMER = { _id: "r-cust", name: "Customer", portalOnly: true, isSystem: true, grants: [], permissions: [], userCount: 1 };
const USERS = [
  { _id: "u-nidhi", user: "Nidhi", email: "sales.testing@example.com", role: "Sales", status: "Active", extraGrants: [] },
  { _id: "u-s2", user: "Sales2", email: "sales2@example.com", role: "Sales", status: "Active",
    extraGrants: [{ module: "o2d", submodule: "orders", actions: ["edit"] }] },
  { _id: "u-shop", user: "A Shop", email: "shop@example.com", role: "Customer", status: "Active", extraGrants: [] },
];

const signIn = (over = {}) => useUserStore.setState({
  user: { _id: "me", role: "Super Admin", permissions: ["*"], grants: [], ...over }, loading: false,
});

beforeEach(() => {
  vi.clearAllMocks();
  useAdminStore.setState({ roles: [], users: [], accessRegistry: null, accessLoading: false, accessError: null, accessUsersError: null });
  adminApi.getRoles.mockResolvedValue([SUPER, SALES, CUSTOMER]);
  adminApi.getUnifiedRegistry.mockResolvedValue(REGISTRY);
  adminApi.getUsers.mockResolvedValue(USERS);
  signIn();
});

const roleList = () => screen.getByRole("list", { name: "Roles" });
const selectRole = async (name) => {
  await screen.findByRole("list", { name: "Roles" });
  const btn = [...roleList().querySelectorAll("button[data-role-name]")].find((b) => b.dataset.roleName === name);
  fireEvent.click(btn);
  return screen.getByRole("region", { name: `${name} permissions` });
};
const showUsers = async (roleName) => {
  await screen.findByRole("list", { name: "Roles" });
  fireEvent.click(screen.getByRole("button", { name: `Show users of ${roleName}` }));
  return screen.getByRole("list", { name: `Users of ${roleName}` });
};
const expand = (region, label) => {
  const btn = within(region).getAllByRole("button")
    .find((b) => b.getAttribute("aria-expanded") !== null && b.textContent.startsWith(label));
  if (btn.getAttribute("aria-expanded") === "false") fireEvent.click(btn);
};
const box = (region, action, mod, sub) => within(region).getByRole("checkbox", { name: `${action} — ${mod} / ${sub}` });

describe("access", () => {
  test("is refused without manage_roles, and loads nothing", () => {
    signIn({ role: "Sales", permissions: ["view_all_bookings"] });
    render(<AccessControlPanel />);
    expect(screen.getByText(/do not have permission to manage roles/)).toBeTruthy();
    expect(adminApi.getRoles).not.toHaveBeenCalled();
  });

  test("loads roles, users and BOTH panels' registry", async () => {
    render(<AccessControlPanel />);
    await screen.findByRole("list", { name: "Roles" });
    expect(adminApi.getUnifiedRegistry).toHaveBeenCalledTimes(1);
    expect(adminApi.getModuleRegistry).not.toHaveBeenCalled();
    expect(adminApi.getUsers).toHaveBeenCalledTimes(1);
  });
});

describe("roles are dropdowns of their users", () => {
  test("each role shows its own users when opened", async () => {
    render(<AccessControlPanel />);
    const list = await showUsers("Sales");
    expect(within(list).getByText("Nidhi")).toBeTruthy();
    expect(within(list).getByText("Sales2")).toBeTruthy();
    expect(within(list).queryByText("A Shop")).toBeNull();
  });

  test("clicking the role NAME opens it and shows its users; clicking again folds them", async () => {
    render(<AccessControlPanel />);
    const sales = await selectRole("Sales");
    expect(sales).toBeTruthy();
    const list = screen.getByRole("list", { name: "Users of Sales" });
    expect(within(list).getByText("Nidhi")).toBeTruthy();
    await selectRole("Sales");
    expect(screen.queryByRole("list", { name: "Users of Sales" })).toBeNull();
  });

  test("a user with extra access carries a +N badge", async () => {
    render(<AccessControlPanel />);
    const list = await showUsers("Sales");
    expect(within(list).getByTitle("1 extra permission beyond the role")).toBeTruthy();
  });

  test("searching a user's name finds them under their role", async () => {
    render(<AccessControlPanel />);
    await screen.findByRole("list", { name: "Roles" });
    fireEvent.change(screen.getByLabelText("Search roles or users"), { target: { value: "shop" } });
    expect(within(screen.getByRole("list", { name: "Users of Customer" })).getByText("A Shop")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Users of Sales" })).toBeNull();
  });
});

describe("a role: both panels on one matrix", () => {
  test("rows are grouped by panel, and the role opens with its real ticks", async () => {
    render(<AccessControlPanel />);
    const sales = await selectRole("Sales");
    expect(within(sales).getByText("ERP · Employee Portal")).toBeTruthy();
    expect(within(sales).getAllByText("Customer Portal").length).toBeGreaterThan(0);
    expect(within(sales).getByText("Both panels")).toBeTruthy();
    expect(box(sales, "View", "FMS", "Order Tracker").checked).toBe(true);
    expect(box(sales, "Approve", "Sales Desk", "Booking Desk").checked).toBe(true);
    expand(sales, "Administration");
    expect(box(sales, "Edit", "Administration", "Customer Management").checked).toBe(true); // from the flat key
    expect(within(sales).getByText("Customer Portal only")).toBeTruthy();
  });

  test("the table scrolls only once the page has nothing left to scroll", async () => {
    // jsdom has no layout, so the page "fits" and the table may scroll.
    render(<AccessControlPanel />);
    const sales = await selectRole("Sales");
    const scroller = within(sales).getByRole("table").parentElement;
    expect(scroller.className).toContain("lg:overflow-y-auto");
    expect(scroller.className).not.toContain("lg:overflow-y-hidden");
  });

  test("the panel filter narrows the matrix to one panel", async () => {
    render(<AccessControlPanel />);
    const sales = await selectRole("Sales");
    fireEvent.click(within(sales).getByRole("tab", { name: "ERP" }));
    expect(within(sales).queryByText("Sales Desk")).toBeNull();
    expect(within(sales).getByText("FMS")).toBeTruthy();
    fireEvent.click(within(sales).getByRole("tab", { name: "Customer Portal" }));
    expect(within(sales).queryByText("FMS")).toBeNull();
  });

  test("Save sends every cell of both panels with scope 'all', and no derived action", async () => {
    adminApi.updateRole.mockImplementation(async (id, body) => ({ ...SALES, grants: body.grants, updatedAt: "2" }));
    render(<AccessControlPanel />);
    const sales = await selectRole("Sales");
    expand(sales, "Customer Portal");
    fireEvent.click(box(sales, "Create", "Customer Portal", "New Booking"));
    fireEvent.click(box(sales, "Edit", "FMS", "Order Tracker"));
    expect(within(sales).getByText(/Unsaved changes: 1 in ERP · 1 in Customer Portal/)).toBeTruthy();
    expect(box(sales, "Edit", "FMS", "Order Tracker").dataset.changed).toBe("true");

    fireEvent.click(within(sales).getByRole("button", { name: "Save role" }));
    await waitFor(() => expect(adminApi.updateRole).toHaveBeenCalled());
    const [id, body] = adminApi.updateRole.mock.calls[0];
    expect(id).toBe("r-sales");
    expect(body.scope).toBe("all");
    const cell = (sub) => body.grants.find((g) => g.submodule === sub)?.actions.sort();
    expect(cell("orders")).toEqual(["edit", "view"]);
    expect(cell("create_booking")).toEqual(["create"]);
    expect(cell("bookings")).toEqual(["approve", "view"]);
    expect(cell("customers")).toEqual(["create", "edit", "view"]);
  });

  test("Cancel restores the saved ticks; Save is off until something changes", async () => {
    render(<AccessControlPanel />);
    const sales = await selectRole("Sales");
    const save = within(sales).getByRole("button", { name: "Save role" });
    expect(save.disabled).toBe(true);
    fireEvent.click(box(sales, "Create", "Sales Desk", "Booking Desk"));
    expect(save.disabled).toBe(false);
    fireEvent.click(within(sales).getByRole("button", { name: "Cancel" }));
    expect(box(sales, "Create", "Sales Desk", "Booking Desk").checked).toBe(false);
  });

  test("full-access is all ticked and locked; customer-only cannot get staff modules", async () => {
    render(<AccessControlPanel />);
    const sup = await selectRole("Super Admin");
    expand(sup, "FMS");
    expect(box(sup, "Delete", "FMS", "Order Tracker")).toMatchObject({ checked: true, disabled: true });

    const cust = await selectRole("Customer");
    expand(cust, "FMS");
    expand(cust, "Customer Portal");
    expect(box(cust, "View", "FMS", "Order Tracker").disabled).toBe(true);
    expect(box(cust, "Create", "Customer Portal", "New Booking").disabled).toBe(false);
  });

  test("Copy from role fills the draft only", async () => {
    render(<AccessControlPanel />);
    const sales = await selectRole("Sales");
    fireEvent.change(within(sales).getByRole("combobox", { name: "Copy permissions from another role" }), { target: { value: "r-super" } });
    expect(box(sales, "Delete", "FMS", "Order Tracker").checked).toBe(true);
    expect(adminApi.updateRole).not.toHaveBeenCalled();
  });
});

describe("a user: role ticks plus extra access", () => {
  const openUser = async (roleName, userName) => {
    const list = await showUsers(roleName);
    fireEvent.click(within(list).getByText(userName));
    return screen.getByRole("region", { name: `${userName} access` });
  };

  test("role ticks are shown fixed; extra ticks are marked as the user's own", async () => {
    render(<AccessControlPanel />);
    const s2 = await openUser("Sales", "Sales2");
    const fromRole = box(s2, "View", "FMS", "Order Tracker");
    expect(fromRole).toMatchObject({ checked: true, disabled: true });
    expect(fromRole.dataset.source).toBe("role");
    const extra = box(s2, "Edit", "FMS", "Order Tracker");
    expect(extra).toMatchObject({ checked: true, disabled: false });
    expect(extra.dataset.source).toBe("extra");
    expect(within(s2).getByText("From role")).toBeTruthy();
    expect(within(s2).getByText("Extra for this user")).toBeTruthy();
  });

  test("Save sends only the extra cells, with scope 'all'", async () => {
    adminApi.updateUserAccessAllPanels.mockImplementation(async (id, extraGrants) => ({ ...USERS[0], extraGrants }));
    render(<AccessControlPanel />);
    const nidhi = await openUser("Sales", "Nidhi");
    fireEvent.click(box(nidhi, "Delete", "Sales Desk", "Booking Desk"));
    fireEvent.click(box(nidhi, "Create", "FMS", "Order Tracker"));
    fireEvent.click(within(nidhi).getByRole("button", { name: "Save user access" }));

    await waitFor(() => expect(adminApi.updateUserAccessAllPanels).toHaveBeenCalled());
    const [id, grants] = adminApi.updateUserAccessAllPanels.mock.calls[0];
    expect(id).toBe("u-nidhi");
    expect(grants).toEqual([
      { module: "sales", submodule: "bookings", actions: ["delete"] },
      { module: "o2d", submodule: "orders", actions: ["create"] },
    ]);
    expect(adminApi.updateRole).not.toHaveBeenCalled();
  });

  test("the header links back to the user's role", async () => {
    render(<AccessControlPanel />);
    const nidhi = await openUser("Sales", "Nidhi");
    fireEvent.click(within(nidhi).getByRole("button", { name: /Role: Sales/ }));
    expect(screen.getByRole("region", { name: "Sales permissions" })).toBeTruthy();
  });

  test("leaving with unsaved ticks asks first, and stays on No", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<AccessControlPanel />);
    const nidhi = await openUser("Sales", "Nidhi");
    fireEvent.click(box(nidhi, "Create", "FMS", "Order Tracker"));
    fireEvent.click(within(roleList()).getByText("Sales2"));
    expect(confirm).toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Nidhi access" })).toBeTruthy();
    confirm.mockRestore();
  });

  test("a user's access is read-only without user-edit rights", async () => {
    signIn({ role: "Role Admin", permissions: ["manage_roles", "edit_roles"], grants: [
      { module: "administration", submodule: "roles", actions: ["view", "edit"] },
    ] });
    render(<AccessControlPanel />);
    const nidhi = await openUser("Sales", "Nidhi");
    expect(box(nidhi, "Create", "FMS", "Order Tracker").disabled).toBe(true);
  });
});
