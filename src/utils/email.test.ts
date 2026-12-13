import { describe, expect, it } from "vitest";
import { cleanReceiptEmail } from "./email.js";

describe("cleanReceiptEmail", () => {
  it("keeps a valid address, trimmed", () => {
    expect(cleanReceiptEmail("  ada@example.com ")).toBe("ada@example.com");
    expect(cleanReceiptEmail("x.y+z@sub.example.co.uk")).toBe("x.y+z@sub.example.co.uk");
  });

  it("drops anything that isn't an address", () => {
    for (const bad of ["", "   ", "ada", "ada@", "@example.com", "ada@example", "a b@example.com", 42, null, undefined]) {
      expect(cleanReceiptEmail(bad)).toBeUndefined();
    }
  });

  it("drops absurdly long input", () => {
    expect(cleanReceiptEmail(`${"a".repeat(250)}@example.com`)).toBeUndefined();
  });
});
