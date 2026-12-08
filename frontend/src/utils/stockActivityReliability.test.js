import { describe, test, expect } from "vitest";
import { changeText, availabilityTone, reliabilityBadge } from "./stockActivity";

/**
 * The five classifications the server emits, and what each must look like.
 *
 * The rule these defend: "No change" is a POSITIVE CLAIM that nothing moved.
 * It may only appear when that is true. Everything else that cannot be shown
 * has to say which kind of cannot.
 */
describe("reliability on the quantity-change cell", () => {
  test("a genuine zero still reads No change", () => {
    expect(changeText(0, { known: true, reliability: "no_change" })).toBe("No change");
  });

  test("a missing movement reads Not recorded, never No change", () => {
    const a = { unrecorded: true, reliability: "not_recorded", availableChange: null };
    expect(changeText(null, a)).toBe("Not recorded");
    expect(changeText(0, a)).toBe("Not recorded");
  });

  test("an unprovable figure reads Unverified, not an em dash", () => {
    expect(changeText(null, { known: false, reliability: "unverified" })).toBe("Unverified");
  });

  test("a row too old to reconstruct still reads as an em dash", () => {
    expect(changeText(null, { known: false })).toBe("—");
  });

  test("a reconstructed movement prints its signed figure", () => {
    expect(changeText(-10, { known: true, reliability: "reconstructed" })).toBe("−10");
    expect(changeText(10, { known: true, reliability: "reconstructed" })).toBe("+10");
  });

  test("not_recorded and unverified do not share a tone", () => {
    const missing = availabilityTone(null, { unrecorded: true, reliability: "not_recorded" });
    const unprovable = availabilityTone(null, { reliability: "unverified" });
    expect(missing).not.toEqual(unprovable);
  });

  test("only the two that need explaining are badged", () => {
    expect(reliabilityBadge({ reliability: "not_recorded" })?.label).toBe("Not recorded");
    expect(reliabilityBadge({ reliability: "unverified" })?.label).toBe("Unverified");
    expect(reliabilityBadge({ reliability: "reconstructed" })).toBeNull();
    expect(reliabilityBadge({ reliability: "verified" })).toBeNull();
    expect(reliabilityBadge({ reliability: "no_change" })).toBeNull();
    expect(reliabilityBadge(null)).toBeNull();
  });
});
