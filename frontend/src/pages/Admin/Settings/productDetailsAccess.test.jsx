import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

/**
 * Product Details opens for View-only access (Product Details → View in User
 * Permissions = view_product_content) and lists the products, but every write
 * — Add/Edit details, Bulk images, Bulk import — stays with Manage
 * (manage_inventory_master), exactly as the server's routes require.
 */

vi.mock("react-hot-toast", () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
vi.mock("../../../services/productDetails", () => ({
  productDetailsApi: {
    list: vi.fn(async () => ({
      items: [{ skuCode: "100333A", brand: "BIX", hasDescription: true, imageCount: 2, videoCount: 0 }],
      pagination: { total: 1, page: 1, pages: 1 },
    })),
    limits: vi.fn(async () => ({})),
  },
}));

import { ProductDetailsAdmin } from "./ProductDetails";
import { useUserStore } from "../../../store/userStore";

const asUser = (permissions) => useUserStore.setState({
  user: { _id: "u1", role: "Sales", permissions, brandScoped: false },
  loading: false,
});

const renderPage = () => render(<MemoryRouter><ProductDetailsAdmin /></MemoryRouter>);

describe("Product Details access", () => {
  beforeEach(() => vi.clearAllMocks());

  test("View-only: the list is shown, with no way to change anything", async () => {
    asUser(["view_product_content", "view_inventory"]);
    renderPage();
    expect(await screen.findByText("100333A")).toBeTruthy();
    expect(screen.queryByText(/don't have access/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /details/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /bulk images/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /bulk import/i })).toBeNull();
    expect(screen.queryByRole("columnheader", { name: /manage/i })).toBeNull();
  });

  test("Manage: the edit and bulk buttons are there as before", async () => {
    asUser(["view_product_content", "view_inventory", "manage_inventory_master"]);
    renderPage();
    expect(await screen.findByRole("button", { name: /edit details/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /bulk images/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /bulk import/i })).toBeTruthy();
  });

  test("neither permission: still refused", async () => {
    asUser(["view_inventory"]);
    renderPage();
    expect(await screen.findByText(/don't have access/i)).toBeTruthy();
  });
});
