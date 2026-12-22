import { describe, expect, it } from "vitest";
import {
  APP_CONTROL_MAX_ID_LENGTH,
  APP_CONTROL_MAX_NOTICE_LENGTH,
  APP_CONTROL_MAX_URL_LENGTH,
  parseAppControlUrl,
} from "./parser";

function expectRejected(raw: string, reason: string) {
  const result = parseAppControlUrl(raw);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.reason).toBe(reason);
  }
}

describe("parseAppControlUrl", () => {
  it("parses open, focus and notice requests", () => {
    expect(parseAppControlUrl("terminal-workspace://v1/open?target=sandbox-open")).toEqual({
      ok: true,
      request: { kind: "open", target: "sandbox-open" },
    });
    expect(parseAppControlUrl("terminal-workspace://v1/focus?tab=tab-1")).toEqual({
      ok: true,
      request: { kind: "focus", tab: "tab-1" },
    });
    expect(
      parseAppControlUrl("terminal-workspace://v1/notice?tab=tab-1&text=Build%20finished")
    ).toEqual({
      ok: true,
      request: { kind: "notice", tab: "tab-1", text: "Build finished" },
    });
  });

  it("accepts every id character in the documented set and nothing else", () => {
    expect(parseAppControlUrl("terminal-workspace://v1/open?target=A-b_c.d:e09")).toEqual({
      ok: true,
      request: { kind: "open", target: "A-b_c.d:e09" },
    });
    for (const bad of ["a/b", "a b", "a+b", "a%26b", "a%23b", "é", "a%00b", "%2e%2e%2f"]) {
      expectRejected(`terminal-workspace://v1/open?target=${bad}`, "invalid-id");
    }
  });

  it("rejects unsupported scheme and version without interpreting them", () => {
    expectRejected("http://v1/open?target=x", "unsupported-scheme");
    expectRejected("ssh://v1/open?target=x", "unsupported-scheme");
    expectRejected("terminal-workspace:/v1/open?target=x", "invalid-url");
    expectRejected("terminal-workspace:///v1/open?target=x", "invalid-url");
    expectRejected("terminal-workspace://v2/open?target=x", "unsupported-version");
    expectRejected("terminal-workspace://v1.0/open?target=x", "unsupported-version");
    expectRejected("terminal-workspace://V1/open?target=x", "unsupported-version");
    expectRejected("terminal-workspace://v1//open?target=x", "unknown-verb");
  });

  it("rejects unknown verbs and malformed paths", () => {
    expectRejected("terminal-workspace://v1/close?tab=x", "unknown-verb");
    expectRejected("terminal-workspace://v1/open/extra?target=x", "unknown-verb");
    expectRejected("terminal-workspace://v1/%6fpen?target=x", "unknown-verb");
    expectRejected("terminal-workspace://v1/open?target=x#fragment", "invalid-url");
    expectRejected("", "invalid-url");
    expectRejected("not a url", "invalid-url");
    expectRejected("terminal-workspace://v1/op%20en?target=x", "unknown-verb");
    const tooLong = `terminal-workspace://v1/open?target=${"a".repeat(
      APP_CONTROL_MAX_URL_LENGTH
    )}`;
    expectRejected(tooLong, "url-too-long");
  });

  it("rejects raw control, format and line-separator characters anywhere", () => {
    for (const char of ["\n", "\r", "\t", "\u0000", "\u007f", "\u202e", "\u200b", "\u2028"]) {
      expectRejected(`terminal-workspace://v1/open?target=x${char}`, "invalid-url");
    }
  });

  it("requires each parameter exactly once and rejects unknown parameters", () => {
    expectRejected("terminal-workspace://v1/open", "missing-parameter");
    expectRejected("terminal-workspace://v1/open?", "missing-parameter");
    expectRejected("terminal-workspace://v1/notice?tab=t", "missing-parameter");
    expectRejected("terminal-workspace://v1/notice?text=hi", "missing-parameter");
    expectRejected("terminal-workspace://v1/open?target=a&target=b", "duplicate-parameter");
    expectRejected("terminal-workspace://v1/notice?tab=t&tab=t&text=hi", "duplicate-parameter");
    expectRejected("terminal-workspace://v1/open?target=a&extra=b", "unknown-parameter");
    expectRejected("terminal-workspace://v1/notice?tab=t&text=hi&conversation=c", "unknown-parameter");
    expectRejected("terminal-workspace://v1/open?Target=a", "invalid-parameters");
    expectRejected("terminal-workspace://v1/open?target", "invalid-parameters");
    expectRejected("terminal-workspace://v1/open?=a", "invalid-parameters");
    expectRejected("terminal-workspace://v1/open?target=a&", "invalid-parameters");
    expectRejected("terminal-workspace://v1/open?target=a&&extra=b", "invalid-parameters");
  });

  it("rejects empty, oversized and command-like id values", () => {
    expectRejected("terminal-workspace://v1/open?target=", "empty-value");
    expectRejected("terminal-workspace://v1/focus?tab=", "empty-value");
    expectRejected("terminal-workspace://v1/notice?tab=t&text=", "empty-value");
    expectRejected("terminal-workspace://v1/notice?tab=t&text=%20%20", "empty-value");

    expectRejected(
      `terminal-workspace://v1/open?target=${"a".repeat(APP_CONTROL_MAX_ID_LENGTH + 1)}`,
      "value-too-long"
    );
    expect(
      parseAppControlUrl(
        `terminal-workspace://v1/open?target=${"a".repeat(APP_CONTROL_MAX_ID_LENGTH)}`
      ).ok
    ).toBe(true);

    expectRejected(
      "terminal-workspace://v1/open?target=%3B%20rm%20-rf%20~",
      "invalid-id"
    );
    expectRejected("terminal-workspace://v1/open?target=.;rm", "invalid-id");
  });

  it("rejects malformed percent-encoding and decodes once", () => {
    expectRejected("terminal-workspace://v1/open?target=%ZZ", "invalid-parameters");
    expectRejected("terminal-workspace://v1/open?target=%E0%A4%A", "invalid-parameters");
    expectRejected("terminal-workspace://v1/open?target=a%", "invalid-parameters");
    expect(
      parseAppControlUrl("terminal-workspace://v1/notice?tab=t&text=100%2520percent")
    ).toEqual({
      ok: true,
      request: { kind: "notice", tab: "t", text: "100%20percent" },
    });
  });

  it("normalises notice text to NFC and caps it by code point", () => {
    const decomposed = "terminal-workspace://v1/notice?tab=t&text=cafe%CC%81";
    expect(parseAppControlUrl(decomposed)).toEqual({
      ok: true,
      request: { kind: "notice", tab: "t", text: "café" },
    });

    const atCap = "é".repeat(APP_CONTROL_MAX_NOTICE_LENGTH);
    expect(
      parseAppControlUrl(`terminal-workspace://v1/notice?tab=t&text=${encodeURIComponent(atCap)}`).ok
    ).toBe(true);
    const overCap = "é".repeat(APP_CONTROL_MAX_NOTICE_LENGTH + 1);
    expectRejected(
      `terminal-workspace://v1/notice?tab=t&text=${encodeURIComponent(overCap)}`,
      "value-too-long"
    );
  });

  it("rejects decoded control, bidi and zero-width characters in notice text", () => {
    for (const value of [
      "a%0Ab",
      "a%09b",
      "a%00b",
      "a%7Fb",
      "a%E2%80%AEb",
      "a%E2%80%8Bb",
      "a%E2%80%8Db",
      "a%EF%BB%BFb",
      "a%E2%80%A8b",
    ]) {
      expectRejected(`terminal-workspace://v1/notice?tab=t&text=${value}`, "invalid-text");
    }
  });

  it("keeps HTML, quotes and encoded delimiters as plain notice text", () => {
    const text = `<img src=x onerror="alert(1)"> 'quoted' & "double" + plus = equals`;
    const raw = `terminal-workspace://v1/notice?tab=t&text=${encodeURIComponent(text)}`;
    const result = parseAppControlUrl(raw);
    expect(result).toEqual({ ok: true, request: { kind: "notice", tab: "t", text } });

    // A raw `+` stays a plus, and a raw `=` inside the value is still part of
    // the value because only the first `=` separates the pair.
    expect(parseAppControlUrl("terminal-workspace://v1/notice?tab=t&text=a+b=c")).toEqual({
      ok: true,
      request: { kind: "notice", tab: "t", text: "a+b=c" },
    });
  });

  it("rejects non-string input", () => {
    expect(parseAppControlUrl(undefined as unknown as string)).toEqual({
      ok: false,
      reason: "invalid-url",
    });
  });
});
