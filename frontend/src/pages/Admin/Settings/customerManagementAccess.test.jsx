import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

/**
 * Customer Management opens on its own View cell.
 *
 * An account on per-user permissions (the User Permissions screen) holds only
 * the cell's keys - view_customer_users, create_customer_users - and not the
 * older manage_customer_users. The route admitted it on the cell and the page
 * then refused it on the old key, showing "You don't have access to this screen"
 * to someone who had been given Customer Management.
 */

vi.mock("../../../services/admin", () => ({
  adminApi: {
    getUsers: vi.fn(),
    getRoles: vi.fn(),
  },
}));
vi.mock("react-hot-toast", () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import { adminApi } from "../../../services/admin";
import { useAdminStore } from "../../../store/adminStore";
import { useUserStore } from "../../../store/userStore";
import { UserManagement } from "./UserManagement";

const signIn = (user) => useUserStore.setState({ user: { _id: "u-mansi", role: "Sales", ...user }, loading: false });

const open = (audience) => render(
  <MemoryRouter initialEntries={["/admin/customers"]}>
    <UserManagement audience={audience} />
  </MemoryRouter>,
);

const NO_ACCESS = /don.t have access to this screen/;

beforeEach(() => {
  vi.clearAllMocks();
  useAdminStore.setState({ users: [], roles: [], loading: false, error: null });
  adminApi.getUsers.mockResolvedValue([]);
  adminApi.getRoles.mockResolvedValue([]);
});

describe("Customer Management with per-user permissions", () => {
  test("opens, lists customers and offers Add for View + Create on the cell", async () => {
    signIn({
      permissions: ["view_customer_users", "create_customer_users", "edit_customer_users"],
      grants: [{ module: "administration", submodule: "customers", actions: ["view", "create", "edit"] }],
    });
    open("customers");
    expect(screen.queryByText(NO_ACCESS)).toBeNull();
    await waitFor(() => expect(adminApi.getUsers).toHaveBeenCalled());
    expect(screen.getAllByRole("button", { name: /add/i }).length).toBeGreaterThan(0);
  });

  test("is still refused without the View cell", () => {
    signIn({ permissions: ["view_all_bookings"], grants: [{ module: "sales", submodule: "bookings", actions: ["view"] }] });
    open("customers");
    expect(screen.getByText(NO_ACCESS)).toBeTruthy();
    expect(adminApi.getUsers).not.toHaveBeenCalled();
  });

  test("still opens for the Sales role's older manage_customer_users key", () => {
    signIn({ permissions: ["manage_customer_users"], grants: [{ module: "administration", submodule: "customers", actions: ["view", "create", "edit"] }] });
    open("customers");
    expect(screen.queryByText(NO_ACCESS)).toBeNull();
  });

  test("does not open Internal User Management on the customers cell", () => {
    signIn({
      permissions: ["view_customer_users", "create_customer_users"],
      grants: [{ module: "administration", submodule: "customers", actions: ["view", "create"] }],
    });
    open("internal");
    expect(screen.getByText(NO_ACCESS)).toBeTruthy();
  });
});
