import { describe, it, expect } from "vitest";
import { parsePrice } from "../src/lib/pricing";

describe("parsePrice", () => {
  it("keeps finite non-negative rates", () => {
    expect(parsePrice("2.5")).toBe(2.5);
    expect(parsePrice(0)).toBe(0);
    expect(parsePrice("0.0001")).toBe(0.0001);
  });
  it("clamps non-finite, negative and junk input to 0", () => {
    // "1e999" in a number input is Infinity; JSON.stringify would turn
    // it into null and the whole settings save would be rejected.
    expect(parsePrice("1e999")).toBe(0);
    expect(parsePrice(Infinity)).toBe(0);
    expect(parsePrice(-3)).toBe(0);
    expect(parsePrice("")).toBe(0);
    expect(parsePrice("abc")).toBe(0);
    expect(parsePrice(Number.NaN)).toBe(0);
  });
});
