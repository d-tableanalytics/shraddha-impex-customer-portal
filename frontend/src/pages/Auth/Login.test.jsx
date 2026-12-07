import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";

/**
 * The password reveal on the sign-in page.
 *
 * Three things are worth pinning, because each fails silently:
 *   - the field starts MASKED, so a reveal is always a deliberate act;
 *   - the toggle is `type="button"`. Inside a <form> the default is submit, so
 *     without it the eye would attempt a login instead of showing the password;
 *   - it flips back, so the password cannot be left on screen by one click.
 */

vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));

const navigate = vi.fn();
vi.mock("react-router-dom", async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => navigate,
}));

import { Login } from "./Login";
import { useUserStore } from "../../store/userStore";

const login = vi.fn(async () => false);
const loginWithOtp = vi.fn(async () => false);
const codeSent = () => ({
  success: true,
  email: "someone@shraddhaimpex.net",
  length: 6,
  expiresInMs: 10 * 60 * 1000,
  resendInMs: 30 * 1000,
});
const requestLoginOtp = vi.fn(async () => codeSent());

const open = () => {
  useUserStore.setState({ login, loginWithOtp, requestLoginOtp, loading: false, error: null });
  return render(
    <MemoryRouter>
      <Login />
    </MemoryRouter>,
  );
};

const passwordField = () => document.querySelector('input[autocomplete="current-password"]');

beforeEach(() => {
  vi.clearAllMocks();
  /*
   * `clearAllMocks` forgets the CALLS but keeps a queued `...Once` value, so a
   * test that fails before consuming its own would hand it to the next one —
   * which then fails somewhere unrelated, for a reason that is not in its own
   * body. Reset the implementations outright instead.
   */
  requestLoginOtp.mockReset();
  requestLoginOtp.mockImplementation(async () => codeSent());
  loginWithOtp.mockReset();
  loginWithOtp.mockImplementation(async () => false);
});

afterEach(() => {
  // Only one test swaps them in, but a leaked fake clock breaks every test
  // that runs after it rather than the one that caused it.
  vi.useRealTimers();
});

describe("the password reveal", () => {
  test("the password starts masked", () => {
    open();
    expect(passwordField().type).toBe("password");
    expect(screen.getByRole("button", { name: /show password/i })).toBeTruthy();
  });

  test("clicking the eye reveals it, and clicking again hides it", async () => {
    const user = userEvent.setup();
    open();

    await user.click(screen.getByRole("button", { name: /show password/i }));
    expect(passwordField().type).toBe("text");

    await user.click(screen.getByRole("button", { name: /hide password/i }));
    expect(passwordField().type).toBe("password");
  });

  test("the eye does NOT submit the form", async () => {
    // It lives inside the <form>, where a button's default type is submit.
    const user = userEvent.setup();
    open();

    await user.type(passwordField(), "hunter2000");
    await user.click(screen.getByRole("button", { name: /show password/i }));

    expect(login).not.toHaveBeenCalled();
    expect(passwordField().value).toBe("hunter2000");
  });

  test("signing in still works with the password revealed", async () => {
    const user = userEvent.setup();
    open();

    await user.type(screen.getByPlaceholderText(/example.com/i), "someone@shraddhaimpex.net");
    await user.type(passwordField(), "hunter2000");
    await user.click(screen.getByRole("button", { name: /show password/i }));
    await user.click(screen.getByRole("button", { name: /sign in/i }));

    expect(login).toHaveBeenCalledTimes(1);
    expect(login.mock.calls[0][0]).toMatchObject({
      email: "someone@shraddhaimpex.net",
      password: "hunter2000",
    });
  });
});


/**
 * Signing in with an emailed code.
 *
 * The password form is the one that has always worked, so the tests above stay
 * exactly as they were: if adding a second way in had disturbed the first, they
 * are what says so.
 *
 * What is pinned here is the part a person feels when it is wrong — the step
 * they are on, the address the code went to, and whether Resend is allowed
 * yet. The code itself is checked on the server; this screen's job is to ask
 * once, carry the address across, and never invent its own timings.
 */

const otpEmailField = () => screen.getByLabelText(/email address/i);
const otpCodeField = () => screen.getByLabelText(/verification code/i);

const reachCodeStep = async (user, email = "someone@shraddhaimpex.net") => {
  await user.click(screen.getByRole("button", { name: /login with otp/i }));
  await user.clear(otpEmailField());
  await user.type(otpEmailField(), email);
  await user.click(screen.getByRole("button", { name: /send code/i }));
};

describe("signing in with a code", () => {
  test("the password form is what loads, and the OTP option is offered", () => {
    open();
    expect(passwordField()).toBeTruthy();
    expect(screen.getByRole("button", { name: /login with otp/i })).toBeTruthy();
    expect(screen.queryByLabelText(/verification code/i)).toBeNull();
  });

  test("choosing OTP carries across the email already typed", async () => {
    const user = userEvent.setup();
    open();

    await user.type(screen.getByPlaceholderText(/example.com/i), "typed@shraddhaimpex.net");
    await user.click(screen.getByRole("button", { name: /login with otp/i }));

    // Switching ways in must not cost the person what they have already given.
    expect(otpEmailField().value).toBe("typed@shraddhaimpex.net");
    expect(passwordField()).toBeNull();
  });

  test("a malformed address is refused here, without troubling the server", async () => {
    const user = userEvent.setup();
    open();

    await user.click(screen.getByRole("button", { name: /login with otp/i }));
    await user.type(otpEmailField(), "not-an-address");
    await user.click(screen.getByRole("button", { name: /send code/i }));

    expect(requestLoginOtp).not.toHaveBeenCalled();
    expect(screen.getByText(/valid email address/i)).toBeTruthy();
  });

  test("sending a code moves to the code step and reports where it went", async () => {
    const user = userEvent.setup();
    open();

    await reachCodeStep(user);

    expect(requestLoginOtp).toHaveBeenCalledWith("someone@shraddhaimpex.net");
    expect(otpCodeField()).toBeTruthy();
    // The minutes and the address come from the RESPONSE, not from a constant
    // in this file — the server owns how long a code lasts.
    expect(screen.getByText(/someone@shraddhaimpex.net/)).toBeTruthy();
    expect(screen.getByText(/expires in 10 minutes/i)).toBeTruthy();
  });

  test("the code box takes digits only, and refuses to send a short one", async () => {
    const user = userEvent.setup();
    open();

    await reachCodeStep(user);
    await user.type(otpCodeField(), "12ab34");
    expect(otpCodeField().value).toBe("1234");

    await user.click(screen.getByRole("button", { name: /verify & sign in/i }));
    expect(loginWithOtp).not.toHaveBeenCalled();
    expect(screen.getByText(/enter the 6-digit code/i)).toBeTruthy();
  });

  test("a full code signs in with the address the code was sent to", async () => {
    const user = userEvent.setup();
    loginWithOtp.mockResolvedValueOnce(true);
    open();

    await reachCodeStep(user);
    await user.type(otpCodeField(), "123456");
    await user.click(screen.getByRole("button", { name: /verify & sign in/i }));

    expect(loginWithOtp).toHaveBeenCalledWith({
      email: "someone@shraddhaimpex.net",
      code: "123456",
    });
    expect(navigate).toHaveBeenCalledWith("/");
  });

  test("the resend countdown runs down and then re-enables", async () => {
    vi.useFakeTimers();
    requestLoginOtp.mockResolvedValueOnce({
      success: true,
      email: "someone@shraddhaimpex.net",
      length: 6,
      expiresInMs: 10 * 60 * 1000,
      resendInMs: 3000,
    });
    open();

    /*
     * fireEvent rather than userEvent here, and only here.
     *
     * user-event waits on a real timer between its synthetic events; under a
     * fake clock those waits never return and the test simply hangs. Every
     * other test in this file uses userEvent, which is the closer model of a
     * person — this one is about the clock, so it drives the clock.
     */
    fireEvent.click(screen.getByRole("button", { name: /login with otp/i }));
    fireEvent.change(otpEmailField(), { target: { value: "someone@shraddhaimpex.net" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /send code/i }));
    });

    expect(screen.getByRole("button", { name: /resend code in 3s/i }).disabled).toBe(true);

    /*
     * One second per flush, not three at once. The next timeout is scheduled by
     * an effect, and that effect does not run until React commits the state
     * change the previous one made — so a single 3000ms advance fires exactly
     * one tick and then finds an empty queue.
     */
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(screen.getByRole("button", { name: /resend code in 2s/i })).toBeTruthy();

    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(screen.getByRole("button", { name: /resend code in 1s/i })).toBeTruthy();

    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(screen.getByRole("button", { name: /^resend code$/i }).disabled).toBe(false);
  });

  test("a refused resend shows the reason and re-syncs the countdown", async () => {
    const user = userEvent.setup();
    // No cooldown on the first code, so Resend is live and the refusal — not
    // this screen's own countdown — is what the test exercises.
    requestLoginOtp.mockResolvedValueOnce({
      success: true,
      email: "someone@shraddhaimpex.net",
      length: 6,
      expiresInMs: 10 * 60 * 1000,
      resendInMs: 0,
    });
    open();

    await reachCodeStep(user);

    requestLoginOtp.mockResolvedValueOnce({
      success: false,
      error: "Please wait 18 seconds before asking for another code.",
      retryInMs: 18000,
    });
    await user.click(screen.getByRole("button", { name: /^resend code$/i }));

    expect(screen.getByText(/wait 18 seconds/i)).toBeTruthy();
    // The server said 18s; the button believes the server, not its own guess.
    expect(screen.getByRole("button", { name: /resend code in 18s/i }).disabled).toBe(true);
  });

  test("going back to the password form clears the code error", async () => {
    const user = userEvent.setup();
    open();

    await reachCodeStep(user);
    await user.click(screen.getByRole("button", { name: /verify & sign in/i }));
    expect(screen.getByText(/enter the 6-digit code/i)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /password instead/i }));

    expect(passwordField()).toBeTruthy();
    expect(screen.queryByText(/enter the 6-digit code/i)).toBeNull();
  });
});
