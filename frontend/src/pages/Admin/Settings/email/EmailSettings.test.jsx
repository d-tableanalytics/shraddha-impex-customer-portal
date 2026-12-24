import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

/**
 * Admin → Email Settings: RBAC gating and the controls that talk to the API.
 * The server enforces the same cells (backend/tests/email-settings.test.js);
 * these tests pin what the screen offers to whom.
 */

vi.mock("../../../../services/emailSettings", () => ({
  emailSettingsApi: {
    overview: vi.fn(),
    saveSettings: vi.fn(),
    saveReports: vi.fn(),
    getTemplate: vi.fn(),
    saveTemplate: vi.fn(),
    resetTemplate: vi.fn(),
    preview: vi.fn(),
    sendTest: vi.fn(),
    history: vi.fn(),
  },
  errorMessage: (err, fallback) => err?.response?.data?.message || fallback,
}));
vi.mock("react-hot-toast", () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import { emailSettingsApi } from "../../../../services/emailSettings";
import { useUserStore } from "../../../../store/userStore";
import { ModuleRoute } from "../../../../components/layout/ModuleRoute";
import { Admin } from "../../Admin";
import { EmailSettings } from "./EmailSettings";

const email = (over) => ({
  label: "Booking confirmed",
  group: "Bookings",
  audience: "customer",
  trigger: "A booking is placed",
  recipients: "The customer",
  locked: false,
  controlledBy: null,
  placeholders: ["bookingNumber"],
  enabled: true,
  customized: false,
  includeCompanyCc: true,
  extraCc: [],
  version: 0,
  updatedAt: null,
  ...over,
});

const OVERVIEW = {
  portal: "customer",
  groups: ["Bookings", "Security", "Alerts & reports"],
  emails: [
    email({ key: "booking.confirmed" }),
    email({ key: "auth.otp", label: "Sign-in code", group: "Security", locked: true }),
    email({ key: "report.inventoryWeekly", label: "Weekly inventory report", group: "Alerts & reports", controlledBy: "reports" }),
  ],
  settings: {
    masterEnabled: null, senderName: null, companyCc: null, alwaysCc: null, supportTeam: null, blocked: [],
    shell: { headerTitle: null, footerText: null, brandColor: null }, version: 0, updatedAt: null,
  },
  defaults: {
    companyCc: ["cc@example.com"], alwaysCc: [], supportTeam: ["support@example.com"], blockedFloor: ["blocked@example.com"],
    shell: { headerTitle: "Shraddha Impex Portal Notification", footerText: "Footer", brandColor: "#1a5b9e" }, senderName: "Portal",
  },
  reports: {
    inventory: {
      effective: { enabled: true, cron: "0 8 * * 1", timezone: "Asia/Kolkata", to: "r@example.com", cc: [], alertTo: null, format: "xlsx", usable: true, problems: [] },
      stored: { enabled: null, cron: null, timezone: null, to: null, cc: null, alertTo: null, format: null },
    },
    history: {
      effective: { enabled: false, cron: "0 9 * * 1", timezone: "Asia/Kolkata", to: null, cc: [], alertTo: null, format: "xlsx", usable: false, problems: [] },
      stored: { enabled: null, cron: null, timezone: null, to: null, cc: null, alertTo: null, format: null },
    },
  },
  smtp: { configured: true, host: "smtp.example.com", port: 587, fromAddress: "noreply@example.com", fromName: "Portal", note: "From .env" },
};

const signIn = (user) => useUserStore.setState({ user: { _id: "u1", role: "Sales", ...user }, loading: false });
const SUPER = { role: "Super Admin", permissions: ["*"], grants: [] };
const VIEWER = {
  permissions: ["view_email_settings"],
  grants: [{ module: "administration", submodule: "email_settings", actions: ["view"] }],
};

const openPage = () => render(<MemoryRouter><EmailSettings /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  emailSettingsApi.overview.mockResolvedValue(structuredClone(OVERVIEW));
  emailSettingsApi.saveTemplate.mockResolvedValue({});
  emailSettingsApi.history.mockResolvedValue([]);
});

describe("Email Settings access", () => {
  test("the route refuses a user without the View cell", () => {
    signIn({ permissions: ["view_all_bookings"], grants: [{ module: "sales", submodule: "bookings", actions: ["view"] }] });
    render(
      <MemoryRouter>
        <ModuleRoute module="administration" submodule="email_settings"><EmailSettings /></ModuleRoute>
      </MemoryRouter>,
    );
    expect(emailSettingsApi.overview).not.toHaveBeenCalled();
    expect(screen.queryByText("Email Settings")).toBeNull();
  });

  test("the Admin panel shows the tile only to holders of the View cell", () => {
    signIn(VIEWER);
    const { unmount } = render(<MemoryRouter><Admin /></MemoryRouter>);
    expect(screen.getByText("Email Settings")).toBeTruthy();
    unmount();

    signIn({ permissions: ["view_customer_users"], grants: [{ module: "administration", submodule: "customers", actions: ["view"] }] });
    render(<MemoryRouter><Admin /></MemoryRouter>);
    expect(screen.queryByText("Email Settings")).toBeNull();
  });

  test("View only: everything shows, no switch or save works", async () => {
    signIn(VIEWER);
    openPage();
    const row = await screen.findByTestId("email-row-booking.confirmed");
    expect(within(row).getByRole("switch").disabled).toBe(true);
    expect(within(row).getByRole("button", { name: /view booking confirmed/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "General" }));
    expect(screen.queryByRole("button", { name: "Save settings" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Reports" }));
    expect(screen.queryByRole("button", { name: "Save reports" })).toBeNull();
  });
});

describe("Email Settings for an editor (Super Admin)", () => {
  test("switching an email off saves it with the version it was read at", async () => {
    signIn(SUPER);
    openPage();
    const row = await screen.findByTestId("email-row-booking.confirmed");
    fireEvent.click(within(row).getByRole("switch"));
    await waitFor(() => expect(emailSettingsApi.saveTemplate).toHaveBeenCalledWith(
      "booking.confirmed", { enabled: false, expectedVersion: 0 },
    ));
    expect(emailSettingsApi.overview).toHaveBeenCalledTimes(2);
  });

  test("the sign-in code and the report emails cannot be switched off here", async () => {
    signIn(SUPER);
    openPage();
    const otp = await screen.findByTestId("email-row-auth.otp");
    expect(within(otp).getByRole("switch").disabled).toBe(true);
    expect(within(otp).getByText("Mandatory")).toBeTruthy();
    const report = screen.getByTestId("email-row-report.inventoryWeekly");
    expect(within(report).getByRole("switch").disabled).toBe(true);
  });

  test("General: a recipient list left on default is sent as null", async () => {
    signIn(SUPER);
    emailSettingsApi.saveSettings.mockResolvedValue({});
    openPage();
    await screen.findByTestId("email-row-booking.confirmed");
    fireEvent.click(screen.getByRole("tab", { name: "General" }));
    fireEvent.change(screen.getByLabelText("Sender name"), { target: { value: "Shraddha Portal" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(emailSettingsApi.saveSettings).toHaveBeenCalled());
    const body = emailSettingsApi.saveSettings.mock.calls[0][0];
    expect(body).toMatchObject({ expectedVersion: 0, senderName: "Shraddha Portal", companyCc: null, supportTeam: null, blocked: [] });
  });

  test("Reports: blank fields stay on the server default", async () => {
    signIn(SUPER);
    emailSettingsApi.saveReports.mockResolvedValue({});
    openPage();
    await screen.findByTestId("email-row-booking.confirmed");
    fireEvent.click(screen.getByRole("tab", { name: "Reports" }));
    fireEvent.change(document.getElementById("inventory-cron"), { target: { value: "0 7 * * 1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save reports" }));
    await waitFor(() => expect(emailSettingsApi.saveReports).toHaveBeenCalled());
    const body = emailSettingsApi.saveReports.mock.calls[0][0];
    expect(body.inventory).toMatchObject({ enabled: null, cron: "0 7 * * 1", to: null, cc: null });
    expect(body.history).toMatchObject({ enabled: null, cron: null });
  });

  const TEMPLATE = {
    ...OVERVIEW.emails[0], key: "booking.confirmed", subject: null, bodyText: null, bodyHtml: null,
    placeholders: ["customerName", "orderId"],
    defaults: {
      subject: "{{defaultSubject}}",
      bodyText: "Hi {{customerName}},\n\nYour booking is **confirmed**.\n\n{{details}}\n\nThank you.",
      bodyHtml: "{{content}}",
    },
    labels: { customerName: "Customer name", orderId: "Booking ID", details: "Details", defaultSubject: "Standard subject" },
    sample: { subject: "Booking BK-1" },
  };

  const openEditor = async () => {
    openPage();
    const row = await screen.findByTestId("email-row-booking.confirmed");
    fireEvent.click(within(row).getByRole("button", { name: /edit booking confirmed/i }));
    return screen.findByLabelText("Message");
  };

  test("the editor shows the standard wording in plain words, not code", async () => {
    signIn(SUPER);
    emailSettingsApi.getTemplate.mockResolvedValue(TEMPLATE);
    emailSettingsApi.preview.mockResolvedValue({ subject: "Booking BK-1", from: "Portal <noreply@example.com>", html: "<p>x</p>" });

    const message = await openEditor();
    expect(message.value).toBe("Hi [Customer name],\n\nYour booking is **confirmed**.\n\n[Details]\n\nThank you.");
    expect(message.value).not.toMatch(/\{\{|<p>/);
    expect(screen.getByLabelText("Subject").value).toBe("");
    expect(screen.getByText("Using the standard email")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("preview-subject").textContent).toBe("Booking BK-1"), { timeout: 2000 });
    // Unchanged: the preview asks for the standard email, not a message.
    expect(emailSettingsApi.preview).toHaveBeenLastCalledWith("booking.confirmed", { subject: null });
  });

  test("editing the message and adding a field saves plain text with the fields", async () => {
    signIn(SUPER);
    emailSettingsApi.getTemplate.mockResolvedValue(TEMPLATE);
    emailSettingsApi.preview.mockResolvedValue({ subject: "Booking BK-1", from: "Portal <noreply@example.com>", html: "<p>x</p>" });
    emailSettingsApi.saveTemplate.mockImplementation(async (k, body) => ({
      ...TEMPLATE, subject: body.subject, bodyText: body.bodyText, version: 1, customized: true,
    }));

    const message = await openEditor();
    fireEvent.change(message, { target: { value: "Dear [customer NAME],\n\nAll set for " } });
    fireEvent.click(screen.getByRole("button", { name: "+ Booking ID" }));
    expect(screen.getByText(/so the email will not show the booking details/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "+ Details" }));

    fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "Booking [Booking ID] is ready" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(emailSettingsApi.saveTemplate).toHaveBeenCalledWith("booking.confirmed", {
      subject: "Booking {{orderId}} is ready",
      bodyText: "Dear {{customerName}},\n\nAll set for {{orderId}}{{details}}",
      recipients: { includeCompanyCc: true, extraCc: [] },
      expectedVersion: 0,
    }));
    await waitFor(() => expect(screen.getByText("Using your edited message")).toBeTruthy());
  });

  test("clicking anywhere on the email row opens the editor", async () => {
    signIn(SUPER);
    emailSettingsApi.getTemplate.mockResolvedValue(TEMPLATE);
    emailSettingsApi.preview.mockResolvedValue({ subject: "Booking BK-1", from: "Portal <noreply@example.com>", html: "<p>x</p>" });
    openPage();
    fireEvent.click(await screen.findByTestId("email-row-open-booking.confirmed"));
    expect(await screen.findByLabelText("Message")).toBeTruthy();
    expect(emailSettingsApi.getTemplate).toHaveBeenCalledWith("booking.confirmed");
  });

  test("change history is hidden until the user asks to see it", async () => {
    signIn(SUPER);
    emailSettingsApi.getTemplate.mockResolvedValue(TEMPLATE);
    emailSettingsApi.preview.mockResolvedValue({ subject: "Booking BK-1", from: "Portal <noreply@example.com>", html: "<p>x</p>" });
    emailSettingsApi.history.mockResolvedValue([
      { id: "h1", at: "2026-12-23T06:13:00Z", actorName: "Sumedh", summary: "\"Booking confirmed\" email switched on." },
    ]);
    await openEditor();
    const toggle = await screen.findByTestId("toggle-history");
    await waitFor(() => expect(toggle.textContent).toContain("(1)"));
    expect(screen.queryByText(/email switched on/)).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText(/email switched on/)).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.queryByText(/email switched on/)).toBeNull();
  });
});
