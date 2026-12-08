/**
 * The Raise PO gate, at the only place the UI asks the question.
 *
 * These are not permission tests — those live in permissions.test.js. They are
 * about the seven-day deadline: a booking past it must lose the action, and a
 * booking inside it must keep it, whatever the rest of the payload says.
 *
 * The server refuses an expired PO either way (sales.controller.js raisePo), so
 * nothing here is a security boundary. It is about not offering somebody a
 * button that can only fail, and about saying why in its place.
 */

import { describe, test, expect } from "vitest";
import { canRaisePo, poBlockedReason } from "./permissions";

const user = { role: "Admin", permissions: ["raise_po"] };

const booking = (over = {}) => ({
  orderId: "BO-2026-000213",
  locked: false,
  canRaisePo: true,
  expiry: { expired: false, overdue: false, autoCancelled: false, overdueDays: 0 },
  ...over,
});

const EXPECTED =
  "This booking has expired. The reserved stock has been released. Please create a new booking.";

describe("raising a PO against an expired booking", () => {
  test("a live booking inside the window keeps the action", () => {
    expect(canRaisePo(user, booking())).toBe(true);
    expect(poBlockedReason(booking())).toBe(null);
  });

  test("a booking the job has already expired loses it", () => {
    const b = booking({
      canRaisePo: false,
      expiry: { expired: true, overdue: false, autoCancelled: true, overdueDays: 2 },
    });
    expect(canRaisePo(user, b)).toBe(false);
    expect(poBlockedReason(b)).toBe(EXPECTED);
  });

  test("a booking past the deadline the job has NOT reached yet also loses it", () => {
    // The window the defect lived in: deadline passed, stock still reserved,
    // settlement run not due for hours.
    const b = booking({
      canRaisePo: false,
      expiry: { expired: true, overdue: true, autoCancelled: false, overdueDays: 1 },
    });
    expect(canRaisePo(user, b)).toBe(false);
    expect(poBlockedReason(b)).toBe(EXPECTED);
  });

  test("a payload cached from before this shipped cannot re-enable the button", () => {
    // No `canRaisePo` key at all — an old response. The expiry block still
    // decides, so a stale cache cannot hand back an action the server refuses.
    const b = { orderId: "BO-1", locked: false, expiry: { expired: true } };
    expect(canRaisePo(user, b)).toBe(false);
  });

  test("the server's own answer wins even when the expiry block is absent", () => {
    const b = { orderId: "BO-1", locked: false, canRaisePo: false };
    expect(canRaisePo(user, b)).toBe(false);
  });

  test("a locked booking is still locked, and says nothing about expiry", () => {
    const b = booking({ locked: true });
    expect(canRaisePo(user, b)).toBe(false);
    // Null, not the expiry sentence: the PO exists, the booking did not expire.
    expect(poBlockedReason(b)).toBe(null);
  });

  test("the permission is still required", () => {
    expect(canRaisePo({ role: "Warehouse User", permissions: [] }, booking())).toBe(false);
  });
});
