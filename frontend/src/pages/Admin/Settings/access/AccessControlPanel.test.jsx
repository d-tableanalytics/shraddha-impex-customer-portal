import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";

/**
 * User Permissions (per-user) + the Internal User Management popups.
 * Identical in both repositories.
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
    createUser: vi.fn(),
    updateUserPermissions: vi.fn(),
    updateUserAccessAllPanels: vi.fn(),
    updateUserAccess: vi.fn(),
  },
}));
vi.mock("react-hot-toast", () => ({ default: { success: vi.fn(), error: vi.fn() }, Toaster: () => null }));

import toast from "react-hot-toast";
import { adminApi } from "../../../../services/admin";
import { useAdminStore } from "../../../../store/adminStore";
import { useUserStore } from "../../../../store/userStore";
import { AccessControlPanel } from "./AccessControlPanel";
import { UserAccessViewDialog, UserPermissionsEditorDialog } from "./UserAccessDialogs";
import { StaffUsersView } from "./StaffUsersView";
import { userAccessMap, userGrantsToSave } from "./accessMatrix";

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
  _id: "r-sales", name: "Sales", isSystem: true, updatedAt: "1",
  permissions: ["manage_customer_users"],
  legacyGrants: [],
  grants: [
    { module: "sales", submodule: "bookings", actions: ["view", "approve"] },
    { module: "o2d", submodule: "orders", actions: ["view"] },
  ],
};
const SUPER = { _id: "r-super", name: "Super Admin", isSuperAdmin: true, isSystem: true, grants: [], permissions: [], effectivePermissions: ["*"] };
const CUSTOMER = { _id: "r-cust", name: "Customer", portalOnly: true, isSystem: true, grants: [], permissions: [] };
const USERS = [
  { _id: "u-nidhi", user: "Nidhi", email: "sales.testing@example.com", role: "Sales", status: "Active", extraGrants: [] },
  { _id: "u-s2", user: "Sales2", email: "sales2@example.com", role: "Sales", status: "Active",
    extraGrants: [{ module: "o2d", submodule: "orders", actions: ["edit"] }] },
  { _id: "u-own", user: "Riya Own", email: "riya@example.com", role: "Sales", status: "Active", accessMode: "user",
    userGrants: [{ module: "o2d", submodule: "hold", actions: ["edit"] }], userPermissions: [], extraGrants: [] },
  { _id: "u-none", user: "Zed Empty", email: "zed@example.com", role: "Sales", status: "Active", accessMode: "user",
    userGrants: [], userPermissions: [], extraGrants: [] },
  { _id: "u-boss", user: "Boss", email: "boss@example.com", role: "Super Admin", status: "Active" },
  { _id: "u-shop", user: "A Shop", email: "shop@example.com", role: "Customer", status: "Active", company: "Shop Co",
    extraGrants: [] },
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

const userList = () => screen.getByRole("list", { name: "Users" });
const openUser = async (name) => {
  await screen.findByRole("list", { name: "Users" });
  fireEvent.click(within(userList()).getByText(name));
  return screen.getByRole("region", { name: `${name} access` });
};
const box = (scope, action, mod, sub) => within(scope).getByRole("checkbox", { name: `${action} — ${mod} / ${sub}` });
const checked = (el) => el.getAttribute("aria-checked") === "true";

describe("the rules", () => {
  test("an account on its role holds the role's boxes plus its older extras", () => {
    const map = userAccessMap(USERS[1], SALES, RULES, REGISTRY);
    expect([...map.get("o2d.orders")].sort()).toEqual(["edit", "view"]);
    expect([...map.get("sales.bookings")].sort()).toEqual(["approve", "view"]);
    // the narrowed flat key shows as its cell
    expect([...map.get("administration.customers")].sort()).toEqual(["create", "edit", "view"]);
  });

  test("a per-user account holds only its own boxes; the role gives nothing", () => {
    const map = userAccessMap(USERS[2], SALES, RULES, REGISTRY);
    expect([...map.keys()]).toEqual(["o2d.hold"]);
  });

  test("HRMS roles stored on an account on its role show as their HRMS box; a per-user account ignores them", () => {
    const rules = { ...RULES, hrmsRoleCells: { hrms_employee: "hrms.access" } };
    expect([...userAccessMap({ ...USERS[0], roles: ["hrms_employee"] }, SALES, rules, REGISTRY).get("hrms.access")]).toEqual(["view"]);
    expect(userAccessMap({ ...USERS[3], roles: ["hrms_employee"] }, SALES, rules, REGISTRY).has("hrms.access")).toBe(false);
  });

  test("a customer is held to the Customer Portal module", () => {
    const shop = { ...USERS[5], extraGrants: [{ module: "o2d", submodule: "orders", actions: ["view"] }, { module: "customer_portal", submodule: "create_booking", actions: ["create"] }] };
    expect([...userAccessMap(shop, CUSTOMER, RULES, REGISTRY).keys()]).toEqual(["customer_portal.create_booking"]);
  });

  test("a save sends every ticked cell minus derived actions", () => {
    const map = new Map([["customer_portal.create_booking", new Set(["view", "create"])], ["o2d.orders", new Set(["view"])]]);
    expect(userGrantsToSave(map, RULES)).toEqual([
      { module: "customer_portal", submodule: "create_booking", actions: ["create"] },
      { module: "o2d", submodule: "orders", actions: ["view"] },
    ]);
  });
});

describe("User Permissions page", () => {
  test("is refused without manage_roles, and loads nothing", () => {
    signIn({ role: "Sales", permissions: ["view_all_bookings"] });
    render(<AccessControlPanel />);
    expect(screen.getByText(/do not have permission to manage permissions/)).toBeTruthy();
    expect(adminApi.getRoles).not.toHaveBeenCalled();
  });

  test("lists staff first, customers on their own tab, and searches", async () => {
    render(<AccessControlPanel />);
    await screen.findByRole("list", { name: "Users" });
    expect(adminApi.getUnifiedRegistry).toHaveBeenCalledTimes(1);
    expect(within(userList()).getByText("Nidhi")).toBeTruthy();
    expect(within(userList()).queryByText("A Shop")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /Customers/ }));
    expect(within(userList()).getByText("A Shop")).toBeTruthy();
    expect(within(userList()).queryByText("Nidhi")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /Staff/ }));
    fireEvent.change(screen.getByLabelText("Search users"), { target: { value: "sales2" } });
    expect(within(userList()).getByText("Sales2")).toBeTruthy();
    expect(within(userList()).queryByText("Nidhi")).toBeNull();
  });

  test("flags an account with no access", async () => {
    render(<AccessControlPanel />);
    await screen.findByRole("list", { name: "Users" });
    const row = within(userList()).getByText("Zed Empty").closest("button");
    expect(within(row).getByText("No access")).toBeTruthy();
    const nidhi = within(userList()).getByText("Nidhi").closest("button");
    expect(within(nidhi).queryByText("No access")).toBeNull();
  });

  test("shows both panels and the user's current ticks, all editable", async () => {
    render(<AccessControlPanel />);
    const region = await openUser("Sales2");
    expect(screen.getAllByText("Employee Portal").length).toBeGreaterThan(0);
    const edit = box(region, "Edit", "FMS", "Order Tracker");
    expect(checked(edit)).toBe(true);
    expect(edit.disabled).toBe(false);
    const view = box(region, "View", "FMS", "Order Tracker");
    expect(checked(view)).toBe(true);
    expect(view.disabled).toBe(false); // role boxes are no longer locked
  });

  test("unticking a box the role gave and saving sends the user's own permissions", async () => {
    adminApi.updateUserPermissions.mockImplementation(async (id, grants) => ({ ...USERS[1], accessMode: "user", userGrants: grants, userPermissions: ["manage_customer_users"] }));
    render(<AccessControlPanel />);
    const region = await openUser("Sales2");
    fireEvent.click(box(region, "View", "FMS", "Order Tracker"));
    expect(screen.getByText(/unsaved changes/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
    await waitFor(() => expect(adminApi.updateUserPermissions).toHaveBeenCalledTimes(1));
    const [id, grants] = adminApi.updateUserPermissions.mock.calls[0];
    expect(id).toBe("u-s2");
    const orders = grants.find((g) => g.module === "o2d" && g.submodule === "orders");
    expect(orders.actions).toEqual(["edit"]);
    expect(grants.find((g) => g.module === "sales")?.actions.sort()).toEqual(["approve", "view"]);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Saved Sales2's access for both panels"));
    await waitFor(() => expect(screen.queryByText(/unsaved changes/)).toBeNull());
  });

  test("Clear all, Cancel and the module tick", async () => {
    render(<AccessControlPanel />);
    const region = await openUser("Nidhi");
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect(checked(box(region, "View", "Sales Desk", "Booking Desk"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(checked(box(region, "View", "Sales Desk", "Booking Desk"))).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Delete across all of Sales Desk" }));
    expect(checked(box(region, "Delete", "Sales Desk", "Booking Desk"))).toBe(true);
  });

  test("copies another user's access into the draft", async () => {
    render(<AccessControlPanel />);
    const region = await openUser("Zed Empty");
    expect(checked(box(region, "View", "FMS", "Order Tracker"))).toBe(false);
    fireEvent.change(screen.getByLabelText("Copy permissions from another user"), { target: { value: "u-nidhi" } });
    expect(checked(box(region, "View", "FMS", "Order Tracker"))).toBe(true);
    expect(adminApi.updateUserPermissions).not.toHaveBeenCalled();
  });

  test("a full-access role is shown locked", async () => {
    render(<AccessControlPanel />);
    const region = await openUser("Boss");
    expect(screen.getByText(/Full-access role/)).toBeTruthy();
    const b = box(region, "Delete", "FMS", "Order Tracker");
    expect(checked(b)).toBe(true);
    expect(b.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: /^Save$/ })).toBeNull();
  });

  test("a customer only gets the Customer Portal module", async () => {
    render(<AccessControlPanel />);
    await screen.findByRole("list", { name: "Users" });
    fireEvent.click(screen.getByRole("tab", { name: /Customers/ }));
    const region = await openUser("A Shop");
    expect(screen.getByText(/only Customer Portal access can be given/)).toBeTruthy();
    expect(within(region).queryByText("FMS")).toBeNull();
    expect(within(region).getByText("New Booking")).toBeTruthy();
  });

  test("asks before leaving unsaved ticks", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<AccessControlPanel />);
    const region = await openUser("Nidhi");
    fireEvent.click(box(region, "Edit", "FMS", "Order Tracker"));
    fireEvent.click(within(userList()).getByText("Sales2"));
    expect(confirm).toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Nidhi access" })).toBeTruthy();
    confirm.mockRestore();
  });

  test("Add User creates a staff account and opens its table", async () => {
    // The two portals' create APIs answer in different shapes; the store hides
    // that, so the store action is what is stubbed here.
    const created = { _id: "u-new", user: "New Person", email: "new@example.com", role: "Sales", status: "Active", extraGrants: [] };
    const createUser = vi.fn(async () => {
      useAdminStore.setState((st) => ({ users: [created, ...st.users] }));
      return { success: true, user: created };
    });
    useAdminStore.setState({ createUser });
    render(<AccessControlPanel />);
    await screen.findByRole("list", { name: "Users" });
    fireEvent.click(screen.getByRole("button", { name: /Add User/ }));
    const dialog = screen.getByRole("dialog", { name: "Add User" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "New Person" } });
    fireEvent.change(within(dialog).getByLabelText("Email *"), { target: { value: "new@example.com" } });
    fireEvent.change(within(dialog).getByLabelText("Password *"), { target: { value: "secret1" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create User" }));
    await waitFor(() => expect(createUser).toHaveBeenCalledTimes(1));
    expect(createUser.mock.calls[0][0]).toMatchObject({ user: "New Person", email: "new@example.com", password: "secret1", status: "Active" });
    expect(await screen.findByRole("region", { name: "New Person access" })).toBeTruthy();
  });

  test("the role picker can add a new role", async () => {
    adminApi.createRole.mockResolvedValue({ _id: "r-new", name: "Dispatch", grants: [], permissions: [] });
    render(<AccessControlPanel />);
    await screen.findByRole("list", { name: "Users" });
    fireEvent.click(screen.getByRole("button", { name: /Add User/ }));
    fireEvent.click(screen.getByRole("button", { name: "Role" }));
    fireEvent.click(screen.getByRole("button", { name: /Add new role/ }));
    fireEvent.change(screen.getByLabelText("New role name"), { target: { value: "Dispatch" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(adminApi.createRole).toHaveBeenCalledWith({ name: "Dispatch", description: "", grants: [], scope: "all" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Role" }).textContent).toContain("Dispatch"));
  });

  test("the role picker can delete a custom role, never a built-in one", async () => {
    const DISPATCH = { _id: "r-disp", name: "Dispatch", isSystem: false, grants: [], permissions: [] };
    adminApi.getRoles.mockResolvedValue([SUPER, SALES, CUSTOMER, DISPATCH]);
    adminApi.deleteRole.mockResolvedValue({ success: true });
    render(<AccessControlPanel />);
    await screen.findByRole("list", { name: "Users" });
    fireEvent.click(screen.getByRole("button", { name: /Add User/ }));
    fireEvent.click(screen.getByRole("button", { name: "Role" }));
    expect(screen.queryByRole("button", { name: "Delete role Sales" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Delete role Dispatch" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(adminApi.deleteRole).toHaveBeenCalledWith("r-disp"));
    await waitFor(() => expect(screen.queryByRole("option", { name: /Dispatch/ })).toBeNull());
  });

  test("Manage roles deletes an unused custom role and blocks one still in use", async () => {
    const DISPATCH = { _id: "r-disp", name: "Dispatch", isSystem: false, grants: [], permissions: [] };
    const PACKING = { _id: "r-pack", name: "Packing", isSystem: false, grants: [], permissions: [] };
    adminApi.getRoles.mockResolvedValue([SUPER, SALES, CUSTOMER, DISPATCH, PACKING]);
    adminApi.getUsers.mockResolvedValue([...USERS, { _id: "u-pk", user: "Packer", email: "p@example.com", role: "Packing", status: "Active" }]);
    adminApi.deleteRole.mockResolvedValue({ success: true });
    render(<AccessControlPanel />);
    await screen.findByRole("list", { name: "Users" });
    fireEvent.click(screen.getByRole("button", { name: "Manage roles" }));
    const dialog = screen.getByRole("dialog", { name: "Manage roles" });
    expect(within(dialog).getByRole("button", { name: "Delete role Packing" }).disabled).toBe(true);
    expect(within(dialog).queryByRole("button", { name: "Delete role Sales" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete role Dispatch" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(adminApi.deleteRole).toHaveBeenCalledWith("r-disp"));
    await waitFor(() => expect(within(dialog).queryByText("Dispatch")).toBeNull());
  });
});

describe("Internal User Management pieces", () => {
  const noop = () => {};
  const view = (over = {}) => render(
    <StaffUsersView
      search=""
      onSearch={noop}
      users={USERS.filter((u) => u.role !== "Customer")}
      loading={false}
      mayViewAccess
      actionsFor={() => ({ edit: true, password: true, access: true })}
      onView={noop}
      onEdit={noop}
      onPassword={noop}
      onAccess={noop}
      {...over}
    />,
  );

  test("the table has a Permissions column with a View button, and Edit / Password / Access", () => {
    const onView = vi.fn();
    const onAccess = vi.fn();
    view({ onView, onAccess });
    expect(screen.getByRole("columnheader", { name: /Permissions/ })).toBeTruthy();
    const row = screen.getByRole("table").querySelector("tbody tr");
    fireEvent.click(within(row).getByRole("button", { name: /View .*permissions/ }));
    expect(onView).toHaveBeenCalledTimes(1);
    fireEvent.click(within(row).getByRole("button", { name: /Access/ }));
    expect(onAccess).toHaveBeenCalledTimes(1);
    expect(within(row).getByRole("button", { name: /Edit/ })).toBeTruthy();
    expect(within(row).getByRole("button", { name: /Password/ })).toBeTruthy();
  });

  test("the role filter narrows the table and shows counts", () => {
    view();
    const table = screen.getByRole("table");
    expect(within(table).getByText("Boss")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Filter by role" }));
    const list = screen.getByRole("listbox", { name: "Filter by role" });
    const salesOpt = within(list).getByRole("option", { name: /Sales/ });
    expect(salesOpt.textContent).toContain("4");
    fireEvent.click(salesOpt);
    expect(within(table).queryByText("Boss")).toBeNull();
    expect(within(table).getByText("Nidhi")).toBeTruthy();
  });

  test("the read-only popup lists only what the account can do", async () => {
    useAdminStore.setState({ users: USERS });
    const onChangeAccess = vi.fn();
    render(<UserAccessViewDialog user={USERS[2]} onClose={noop} onChangeAccess={onChangeAccess} />);
    expect(await screen.findByText("Hold & Resume")).toBeTruthy();
    expect(screen.queryByText("Booking Desk")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Change access/ }));
    expect(onChangeAccess).toHaveBeenCalled();
  });

  test("the read-only popup switches to what the account does NOT have", async () => {
    useAdminStore.setState({ users: USERS });
    render(<UserAccessViewDialog user={USERS[2]} onClose={noop} onChangeAccess={noop} />);
    expect(await screen.findByText("Hold & Resume")).toBeTruthy();
    const hasTab = screen.getByRole("tab", { name: /Has access/ });
    expect(hasTab.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: /No access/ }));
    expect(screen.getByRole("tab", { name: /No access/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText(/cannot open or do/)).toBeTruthy();
    // Booking Desk is not given at all; Hold & Resume (Edit) is given, so it is not listed
    expect(screen.getByText("Booking Desk")).toBeTruthy();
    expect(screen.queryByText("Hold & Resume")).toBeNull();
    // Order Tracker is missing every action; FMS is only partly given
    const tracker = screen.getByText("Order Tracker").closest(".ua-mod-row");
    expect(within(tracker).getAllByText(/View|Create|Edit|Delete|Approve/).length).toBe(5);
    fireEvent.click(hasTab);
    expect(screen.getByText("Hold & Resume")).toBeTruthy();
  });

  test("a full-access account has nothing missing", async () => {
    useAdminStore.setState({ users: USERS });
    render(<UserAccessViewDialog user={USERS[4]} onClose={noop} onChangeAccess={noop} />);
    fireEvent.click(await screen.findByRole("tab", { name: /No access/ }));
    expect(screen.getByText("Nothing is missing")).toBeTruthy();
  });

  test("the read-only popup says when an account has no access", async () => {
    useAdminStore.setState({ users: USERS });
    render(<UserAccessViewDialog user={USERS[3]} onClose={noop} onChangeAccess={noop} />);
    expect(await screen.findByText("No access yet")).toBeTruthy();
  });

  test("the Access popup edits and saves, and closes", async () => {
    useAdminStore.setState({ users: USERS });
    adminApi.updateUserPermissions.mockImplementation(async (id, grants) => ({ ...USERS[3], userGrants: grants }));
    const onClose = vi.fn();
    render(<UserPermissionsEditorDialog user={USERS[3]} users={USERS} onClose={onClose} />);
    const region = await screen.findByRole("region", { name: "Zed Empty access" });
    fireEvent.click(box(region, "View", "FMS", "Order Tracker"));
    fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
    await waitFor(() => expect(adminApi.updateUserPermissions).toHaveBeenCalledWith("u-none", [{ module: "o2d", submodule: "orders", actions: ["view"] }]));
    await waitFor(() => expect(screen.queryByText(/unsaved changes/)).toBeNull());
    const closes = screen.getAllByRole("button", { name: "Close" });
    fireEvent.click(closes[closes.length - 1]);
    expect(onClose).toHaveBeenCalled();
  });
});
