import { describe, expect, it } from "vitest";
import { cleanName } from "../src/channel/name.js";

describe("cleanName", () => {
  it("trims, collapses whitespace and strips control and direction override characters", () => {
    expect(cleanName("  A\u0000da\r\n\t  Love‮lace\u0007 ")).toBe("Ada Lovelace");
  });

  it("cuts to 80 characters", () => {
    expect(cleanName("x".repeat(200))).toBe("x".repeat(80));
  });

  it("does not split a surrogate pair", () => {
    expect(cleanName(`${"x".repeat(79)}😀tail`)).toBe("x".repeat(79));
    expect(cleanName(`${"x".repeat(78)}😀tail`)).toBe(`${"x".repeat(78)}😀`);
    expect(cleanName("😀".repeat(100))).toBe("😀".repeat(40));
  });

  it("keeps joined emoji", () => {
    expect(cleanName("👩‍💻 Ada")).toBe("👩‍💻 Ada");
  });

  it("is undefined when nothing visible is left", () => {
    for (const value of ["", "   ", "\u0001\u0002", "​‍", undefined, null, 5]) expect(cleanName(value)).toBeUndefined();
  });
});
