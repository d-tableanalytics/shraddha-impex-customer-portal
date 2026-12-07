import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

/**
 * CHANGE PASSWORD IN THE CUSTOMER PORTAL.
 *
 * The Security tab was rendered only for a Super Admin, so a customer signing
 * in to the Customer Portal had no way to change the password their
 * administrator had issued them — the only route was asking the desk to reset
 * it, which means somebody else choosing and knowing it.
 *
 * The route behind it (`PUT /auth/me/password`) has always been behind
 * `protect` alone and has always acted on the CALLER, so nothing on the server
 * had to be opened up. What is pinned here is the form itself: that a customer
 * can reach it, that every validation fires before a request is made, that the
 * show/hide toggle works per field, and that the server's own refusal is what
 * the person is shown.
 */

vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("../../services/api", () => ({
  api,
  describeRequestFailure: (_e, f) => f,
  refreshAccessToken: vi.fn(),
}));

import toast from "react-hot-toast";
import { Settings } from "./Settings";
import { useUserStore } from "../../store/userStore";
import { resetSessionStores } from "../../store/sessionReset";

const CUSTOMER = {
  _id: "c1", role: "Customer", email: "buyer@example.com",
  user: "Asha", company: "ABC Industries", customerName: "Customer ABC",
  permissions: ["create_order", "view_orders", "view_profile"],
};
const ADMIN = {
  _id: "a1", role: "Super Admin", email: "admin@shraddhaimpex.net", user: "Admin One",
  permissions: ["*"],
};

const renderAs = (user) => {
  useUserStore.setState({ user, loading: false });
  return render(<MemoryRouter><Settings /></MemoryRouter>);
};

const openSecurity = async (user) => {
  renderAs(user);
  fireEvent.click(await screen.findByRole("button", { name: /Security/ }));
  return {
    current: await screen.findByLabelText("Current Password"),
    next: screen.getByLabelText("New Password"),
    confirm: screen.getByLabelText("Confirm New Password"),
    submit: screen.getByRole("button", { name: /Update Password/ }),
  };
};

const fill = (f, { current = "", next = "", confirm = "" }) => {
  fireEvent.change(f.current, { target: { value: current } });
  fireEvent.change(f.next, { target: { value: next } });
  fireEvent.change(f.confirm, { target: { value: confirm } });
};

const passwordCalls = () => api.put.mock.calls.filter(([u]) => u === "/auth/me/password");

beforeEach(() => {
  resetSessionStores();
  api.put.mockResolvedValue({ data: { success: true, message: "Password updated successfully." } });
});
afterEach(() => vi.clearAllMocks());

/* ────────────────────────────────────────────────────────────────────────── */

describe("who can reach the form", () => {
  test("a CUSTOMER can — this is the whole defect", async () => {
    renderAs(CUSTOMER);
    expect(await screen.findByRole("button", { name: /Security/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Security/ }));
    expect(await screen.findByText("Change Password")).toBeTruthy();
  });

  test("an admin still can, as before", async () => {
    const f = await openSecurity(ADMIN);
    expect(f.submit).toBeTruthy();
  });
});

describe("a valid change", () => {
  test("sends exactly the two passwords, and nothing else", async () => {
    const f = await openSecurity(CUSTOMER);
    fill(f, { current: "oldpassword1", next: "newpassword2", confirm: "newpassword2" });
    fireEvent.click(f.submit);

    await waitFor(() => expect(passwordCalls()).toHaveLength(1));
    expect(passwordCalls()[0][1]).toEqual({
      currentPassword: "oldpassword1",
      newPassword: "newpassword2",
    });
    // No id, no email: the server acts on the caller, and sending one would
    // invite the idea that it could act on somebody else.
    expect(Object.keys(passwordCalls()[0][1])).toEqual(["currentPassword", "newPassword"]);
  });

  test("the boxes are cleared afterwards, so the password is not left on screen", async () => {
    const f = await openSecurity(CUSTOMER);
    fill(f, { current: "oldpassword1", next: "newpassword2", confirm: "newpassword2" });
    fireEvent.click(f.submit);

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(f.current.value).toBe("");
    expect(f.next.value).toBe("");
    expect(f.confirm.value).toBe("");
  });

  test("the person is told their other sessions were signed out", async () => {
    const f = await openSecurity(CUSTOMER);
    fill(f, { current: "oldpassword1", next: "newpassword2", confirm: "newpassword2" });
    fireEvent.click(f.submit);

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(toast.success.mock.calls.at(-1)[0]).toMatch(/other sessions/i);
  });
});

describe("validation, before anything is sent", () => {
  const expectRefused = async (values, pattern) => {
    const f = await openSecurity(CUSTOMER);
    fill(f, values);
    fireEvent.click(f.submit);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.error.mock.calls.at(-1)[0]).toMatch(pattern);
    expect(passwordCalls()).toHaveLength(0);
    // And it is on the page, not only in a toast that disappears.
    expect((await screen.findByRole("alert")).textContent).toMatch(pattern);
  };

  test("a blank field is refused", async () => {
    await expectRefused({ current: "oldpassword1", next: "", confirm: "" }, /all three/i);
  });

  test("mismatched new passwords are refused", async () => {
    await expectRefused(
      { current: "oldpassword1", next: "newpassword2", confirm: "newpassword3" },
      /do not match/i,
    );
  });

  test("a password under the policy minimum is refused", async () => {
    await expectRefused({ current: "oldpassword1", next: "abc", confirm: "abc" }, /at least 5/i);
  });

  test("a new password identical to the current one is refused", async () => {
    // The server accepts this, and the change would then be a no-op the person
    // believes worked.
    await expectRefused(
      { current: "oldpassword1", next: "oldpassword1", confirm: "oldpassword1" },
      /different from your current/i,
    );
  });
});

describe("what the server says is what the person is shown", () => {
  test("a wrong current password shows the server's own message", async () => {
    api.put.mockRejectedValue({
      response: { status: 401, data: { success: false, message: "Current password is incorrect." } },
    });

    const f = await openSecurity(CUSTOMER);
    fill(f, { current: "wrongpassword", next: "newpassword2", confirm: "newpassword2" });
    fireEvent.click(f.submit);

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.error.mock.calls.at(-1)[0]).toBe("Current password is incorrect.");
    expect((await screen.findByRole("alert")).textContent).toBe("Current password is incorrect.");
    // The typed values stay, so the person corrects rather than retypes.
    expect(f.next.value).toBe("newpassword2");
  });

  test("the rate limiter's refusal is passed through, not replaced by a generic line", async () => {
    api.put.mockRejectedValue({
      response: {
        status: 429,
        data: { success: false, message: "Too many password attempts. Please try again in a few minutes." },
      },
    });

    const f = await openSecurity(CUSTOMER);
    fill(f, { current: "oldpassword1", next: "newpassword2", confirm: "newpassword2" });
    fireEvent.click(f.submit);

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.error.mock.calls.at(-1)[0]).toMatch(/Too many password attempts/);
  });

  test("the error clears as soon as the person starts correcting it", async () => {
    api.put.mockRejectedValue({
      response: { status: 401, data: { message: "Current password is incorrect." } },
    });

    const f = await openSecurity(CUSTOMER);
    fill(f, { current: "wrongpassword", next: "newpassword2", confirm: "newpassword2" });
    fireEvent.click(f.submit);
    await screen.findByRole("alert");

    fireEvent.change(f.current, { target: { value: "oldpassword1" } });
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});

describe("show / hide", () => {
  test("every field starts masked", async () => {
    const f = await openSecurity(CUSTOMER);
    expect(f.current.type).toBe("password");
    expect(f.next.type).toBe("password");
    expect(f.confirm.type).toBe("password");
  });

  test("revealing one field does not reveal the others", async () => {
    // Wanting to check what you just typed into New Password is not a reason to
    // put your CURRENT password on the screen beside it.
    const f = await openSecurity(CUSTOMER);
    fireEvent.click(screen.getByRole("button", { name: /Show new password/i }));

    expect(f.next.type).toBe("text");
    expect(f.current.type).toBe("password");
    expect(f.confirm.type).toBe("password");
  });

  test("it toggles back, and the label follows the state", async () => {
    const f = await openSecurity(CUSTOMER);
    fireEvent.click(screen.getByRole("button", { name: /Show current password/i }));
    expect(f.current.type).toBe("text");

    fireEvent.click(screen.getByRole("button", { name: /Hide current password/i }));
    expect(f.current.type).toBe("password");
  });

  test("a successful change re-masks everything", async () => {
    const f = await openSecurity(CUSTOMER);
    fireEvent.click(screen.getByRole("button", { name: /Show new password/i }));
    fill(f, { current: "oldpassword1", next: "newpassword2", confirm: "newpassword2" });
    fireEvent.click(f.submit);

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(f.next.type).toBe("password");
  });
});
