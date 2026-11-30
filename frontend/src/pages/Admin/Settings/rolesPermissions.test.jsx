import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";

/**
 * Roles & Permissions (Customer Portal page), and the access rules around it.
 *
 * The page frames the unified screen - roles with their users, both panels on
 * one matrix - which is identical in the ERP and tested on its own in
 * ./access/AccessControlPanel.test.jsx and ./access/accessMatrix.test.js.
 * Only the admin API is mocked.
 */

vi.mock("../../../services/admin", () => ({
  adminApi: {
    getRoles: vi.fn(),
    getUsers: vi.fn(),
    getUnifiedRegistry: vi.fn(),
    getModuleRegistry: vi.fn(),
    updateRole: vi.fn(),
    createRole: vi.fn(),
    deleteRole: vi.fn(),
    updateUserAccessAllPanels: vi.fn(),
  },
}));
vi.mock("react-hot-toast", () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import { adminApi } from "../../../services/admin";
import { useAdminStore } from "../../../store/adminStore";
import { useUserStore } from "../../../store/userStore";
import { RolesPermissions } from "./RolesPermissions";
import { ModuleRoute } from "../../../components/layout/ModuleRoute";
import { buildNavigation } from "../../../utils/navigation";

const REGISTRY = {
  actions: ["view", "create", "edit", "delete", "approve"],
  rules: { narrowed: {}, derived: {} },
  modules: [
    { key: "o2d", label: "FMS", portals: ["employee"], submodules: [
      { key: "orders", label: "Order Tracker", path: "/fms/o2d/orders", portals: ["employee"], actions: ["view", "edit"] },
    ] },
    { key: "sales", label: "Sales Desk", portals: ["customer"], submodules: [
      { key: "bookings", label: "Booking Desk", path: "/sales", portals: ["customer"], actions: ["view"] },
    ] },
  ],
};
const SALES = { _id: "r-sales", name: "Sales", isSystem: true, grants: [], permissions: [], legacyGrants: [], userCount: 0, updatedAt: "1" };

const signIn = (over = {}) => useUserStore.setState({
  user: { _id: "u1", role: "Super Admin", permissions: ["*"], grants: [], ...over }, loading: false,
});

beforeEach(() => {
  vi.clearAllMocks();
  useAdminStore.setState({ roles: [], users: [], registry: null, accessRegistry: null, accessError: null, accessUsersError: null });
  adminApi.getRoles.mockResolvedValue([SALES]);
  adminApi.getUnifiedRegistry.mockResolvedValue(REGISTRY);
  adminApi.getUsers.mockResolvedValue([{ _id: "u-n", user: "Nidhi", email: "n@example.com", role: "Sales", status: "Active", extraGrants: [] }]);
  signIn();
});

describe("the User Permissions page", () => {
  test("is refused without manage_roles", () => {
    signIn({ role: "Sales", permissions: ["view_all_bookings"] });
    render(<RolesPermissions />);
    expect(screen.getByText(/do not have permission to manage permissions/)).toBeTruthy();
    expect(adminApi.getRoles).not.toHaveBeenCalled();
  });

  test("shows both panels - Employee Portal and Customer Portal - on the same screen", async () => {
    render(<RolesPermissions />);
    expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "User Permissions" })).toBeTruthy();
    expect(await screen.findByRole("region", { name: "Nidhi access" })).toBeTruthy();
    expect(screen.getAllByText("Employee Portal").length).toBeGreaterThan(0);
    expect(screen.getByText("FMS")).toBeTruthy();
    expect(screen.getByText("Sales Desk")).toBeTruthy();
    expect(adminApi.getUnifiedRegistry).toHaveBeenCalledTimes(1);
    expect(adminApi.getModuleRegistry).not.toHaveBeenCalled();
  });
});

describe("screens are opened by their matrix cell", () => {
  const at = (user) => {
    useUserStore.setState({ user, loading: false });
    render(
      <MemoryRouter initialEntries={["/sales"]}>
        <Routes>
          <Route path="/sales" element={<ModuleRoute module="sales" submodule="bookings"><p>Booking desk</p></ModuleRoute>} />
        </Routes>
      </MemoryRouter>,
    );
  };

  test("opens for a role whose grants include the View cell", () => {
    at({ role: "Sales", permissions: [], grants: [{ module: "sales", submodule: "bookings", actions: ["view"] }] });
    expect(screen.getByText("Booking desk")).toBeTruthy();
  });

  test("is refused, with a panel rather than a redirect, without it", () => {
    at({ role: "Customer", permissions: [], grants: [{ module: "customer_portal", submodule: "dashboard", actions: ["view"] }] });
    expect(screen.queryByText("Booking desk")).toBeNull();
    expect(screen.getByText(/don.t have access to this screen/)).toBeTruthy();
  });

  test("steps aside when the server sent no grants at all", () => {
    at({ role: "Sales", permissions: ["view_all_bookings"] });
    expect(screen.getByText("Booking desk")).toBeTruthy();
  });
});

describe("the menu entry", () => {
  const MENU = [{ key: "sales", label: "Sales Desk", icon: "FileCheck2", items: [{ key: "bookings", label: "Booking Desk", path: "/sales" }] }];

  test("is added under Administration for someone who may manage roles", () => {
    const groups = buildNavigation({ role: "Super Admin", permissions: ["*"], menu: MENU });
    const admin = groups.find((g) => g.key === "administration");
    expect(admin.items.map((i) => i.path)).toContain("/admin/permissions");
  });

  test("is absent for everyone else", () => {
    const groups = buildNavigation({ role: "Sales", permissions: ["view_all_bookings"], menu: MENU });
    expect(groups.flatMap((g) => g.items).some((i) => i.path === "/admin/permissions")).toBe(false);
  });
});
