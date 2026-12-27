import { describe, it, expect } from "vitest";
import { createOwnerAuth, verifyPassword } from "../src/auth";

describe("owner auth", () => {
  it("creates and verifies a password", () => {
    const auth = createOwnerAuth("super-secret-pass");
    expect(verifyPassword("super-secret-pass", auth)).toBe(true);
    expect(verifyPassword("wrong", auth)).toBe(false);
  });
});
