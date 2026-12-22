import { describe, expect, it } from "vitest";
import { escapeForDisplay } from "./display";

describe("escapeForDisplay", () => {
  it("leaves printable ASCII alone except a doubled backslash", () => {
    expect(escapeForDisplay("terminal-workspace://v1/open?target=a-b_c.d:e")).toBe(
      "terminal-workspace://v1/open?target=a-b_c.d:e"
    );
    expect(escapeForDisplay("a\\b")).toBe("a\\\\b");
  });

  it("escapes every character outside printable ASCII as \\u{XXXX}", () => {
    expect(escapeForDisplay("café")).toBe("caf\\u{00E9}");
    expect(escapeForDisplay("😀")).toBe("\\u{1F600}");
    expect(escapeForDisplay("\u202e")).toBe("\\u{202E}");
    expect(escapeForDisplay("\n\t")).toBe("\\u{000A}\\u{0009}");
    expect(escapeForDisplay("\u007f")).toBe("\\u{007F}");
  });

  it("is injective: a literal escape cannot collide with the escaped character", () => {
    const actualNonAscii = escapeForDisplay("é");
    const literalEscapeText = escapeForDisplay("\\u{00E9}");
    expect(actualNonAscii).not.toBe(literalEscapeText);
    expect(literalEscapeText).toBe("\\\\u{00E9}");

    // RTL override disguised next to printable text still reads differently.
    expect(escapeForDisplay("ab\u202ecd")).not.toBe(escapeForDisplay("abcdef"));
    expect(escapeForDisplay("ab\u202ecd")).toBe("ab\\u{202E}cd");
  });

  it("escapes lone surrogates instead of dropping them", () => {
    const lone = String.fromCharCode(0xd800);
    expect(escapeForDisplay(lone)).toBe("\\u{D800}");
  });
});
