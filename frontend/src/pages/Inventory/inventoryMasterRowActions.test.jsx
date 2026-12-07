import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";

/**
 * The Action column on Inventory Master.
 *
 * Stock and pricing are two separate writes behind two separate permissions,
 * so the row offers a button for each and each button is gated on its own key.
 * The single button that used to stand for both read "Update stock" to anyone
 * holding Adjust Stock, which meant a user holding BOTH had no way to reach
 * pricing without first landing on the stock panel.
 */

vi.mock("react-hot-toast", () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
vi.mock("../../services/socketService", () => ({ onStockUpdated: () => () => {} }));

const ITEM = {
  id: "p1",
  skuCode: "K-1",
  description: "Socket 10mm",
  msilCode: "M-1",
  boxNo: "B1",
  brand: "Koken",
  category: ["Tools"],
  balances: { onHand: 40, reserved: 5, available: 35 },
  hasPlanningInputs: true,
  status: "Active",
};

const inventoryApi = vi.hoisted(() => {
  const listItems = vi.fn(async () => ({
    items: [
      {
        id: "p1",
        skuCode: "K-1",
        description: "Socket 10mm",
        msilCode: "M-1",
        boxNo: "B1",
        brand: "Koken",
        category: ["Tools"],
        balances: { onHand: 40, reserved: 5, available: 35 },
        hasPlanningInputs: true,
        status: "Active",
      },
    ],
    total: 1,
    pages: 1,
    catalogueTotal: 1,
  }));
  const getAdjustmentPreview = vi.fn(async () => ({
    skuCode: "K-1", brand: "Koken", locationCode: "MAIN", balance: { onHand: 40, reserved: 5 },
  }));
  const getSkuPricing = vi.fn(async () => ({
    skuCode: "K-1", brand: "Koken", currency: "INR",
    priceTypes: [{ key: "trader", label: "Trader", description: "Trade rate" }],
    prices: { trader: 100 },
  }));
  return new Proxy(
    { listItems, getAdjustmentPreview, getSkuPricing },
    { get: (t, name) => t[name] || (t[name] = vi.fn(async () => ({}))) },
  );
});
vi.mock("../../services/inventory", () => ({ inventoryApi }));

import { InventoryMaster } from "./InventoryMaster";
import { useUserStore } from "../../store/userStore";
import { resetSessionStores } from "../../store/sessionReset";

const masterView = { module: "inventory", submodule: "master", actions: ["view"] };
const BASE = ["view_dashboard", "view_inventory"];

const userWith = (...extra) => ({
  _id: "u1",
  role: "Inventory Manager",
  brandAccess: { koken: true },
  permissions: [...BASE, ...extra],
  grants: [masterView],
});

const open = (user) => {
  useUserStore.setState({ user, loading: false });
  return render(
    <MemoryRouter initialEntries={["/inventory/master"]}>
      <Routes>
        <Route path="/inventory/master" element={<InventoryMaster />} />
        <Route path="/" element={<div>Home</div>} />
      </Routes>
    </MemoryRouter>,
  );
};

const row = async () => {
  await screen.findByRole("heading", { name: "Inventory Master" });
  return screen.findByText(ITEM.skuCode);
};

beforeEach(() => {
  resetSessionStores();
  vi.clearAllMocks();
});

describe("Inventory Master row actions", () => {
  test("a user holding both permissions gets both buttons, under an Action column", async () => {
    open(userWith("adjust_stock", "manage_pricing"));
    await row();
    expect(screen.getByRole("columnheader", { name: "Action" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Update Stock/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Update Pricing/ })).toBeTruthy();
  });

  test("the pair is stacked, not side by side — the column costs one label's width", async () => {
    open(userWith("adjust_stock", "manage_pricing"));
    await row();
    const stock = screen.getByRole("button", { name: /Update Stock/ });
    const pricing = screen.getByRole("button", { name: /Update Pricing/ });

    // Same parent, stacked down it. Side by side the two labels cost ~220px in
    // a table of ten columns; one above the other they cost ~110px, which is
    // what the single button they replaced already took.
    expect(stock.parentElement).toBe(pricing.parentElement);
    expect(stock.parentElement.className).toMatch(/flex-col/);
    // Equal width whatever the labels say.
    expect(stock.parentElement.className).toMatch(/items-stretch/);
  });

  test("Update Stock opens the dialog on the stock panel and reads the position", async () => {
    open(userWith("adjust_stock", "manage_pricing"));
    await row();
    fireEvent.click(screen.getByRole("button", { name: /Update Stock/ }));

    expect(await screen.findByDisplayValue("40")).toBeTruthy();
    await waitFor(() => expect(inventoryApi.getAdjustmentPreview).toHaveBeenCalledTimes(1));
    expect(inventoryApi.getSkuPricing).not.toHaveBeenCalled();
  });

  test("Update Pricing opens the SAME dialog on the pricing panel, never reading stock", async () => {
    open(userWith("adjust_stock", "manage_pricing"));
    await row();
    fireEvent.click(screen.getByRole("button", { name: /Update Pricing/ }));

    // The prices are read; the stock position is not touched at all, so the
    // pricing button can never post an adjustment preview for a row the user
    // only meant to re-price.
    expect(await screen.findByDisplayValue("100")).toBeTruthy();
    expect(inventoryApi.getAdjustmentPreview).not.toHaveBeenCalled();
    expect(screen.getByRole("tab", { name: "Pricing" }).getAttribute("aria-selected")).toBe("true");
  });

  test("the dialog still opens on the panel just asked for after being closed on the other", async () => {
    open(userWith("adjust_stock", "manage_pricing"));
    await row();

    fireEvent.click(screen.getByRole("button", { name: /Update Stock/ }));
    await screen.findByDisplayValue("40");
    fireEvent.click(screen.getAllByRole("button", { name: "Cancel" })[0]);

    fireEvent.click(screen.getByRole("button", { name: /Update Pricing/ }));
    expect(await screen.findByDisplayValue("100")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Pricing" }).getAttribute("aria-selected")).toBe("true");
  });

  test("Manage Pricing alone offers pricing only — no way to post a stock adjustment", async () => {
    open(userWith("manage_pricing"));
    await row();
    expect(screen.getByRole("columnheader", { name: "Action" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Update Pricing/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Update Stock/ })).toBeNull();
  });

  test("Adjust Stock alone offers stock only", async () => {
    open(userWith("adjust_stock"));
    await row();
    expect(screen.getByRole("button", { name: /Update Stock/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Update Pricing/ })).toBeNull();
  });

  test("neither permission: the Action column is not rendered at all", async () => {
    open(userWith());
    await row();
    expect(screen.queryByRole("columnheader", { name: "Action" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Update Stock/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Update Pricing/ })).toBeNull();
  });
});
