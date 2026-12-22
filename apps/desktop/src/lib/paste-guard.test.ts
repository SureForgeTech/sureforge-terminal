import { describe, expect, it } from "vitest";
import {
  countPasteCharacters,
  countPasteLines,
  decidePaste,
  findRiskyControlCharacter,
  PASTE_PREVIEW_LIMIT,
  renderPastePreview,
} from "./paste-guard";

const base = {
  bracketedPasteActive: true,
  broadcastEnabled: false,
  askEnabled: true,
};

describe("decidePaste", () => {
  it("lets ordinary text and bracketed multi-line text through", () => {
    expect(decidePaste({ ...base, text: "git status" })).toEqual({
      needsConfirmation: false,
      reasons: [],
    });
    expect(
      decidePaste({ ...base, text: "line one\nline two\n", bracketedPasteActive: true })
    ).toEqual({ needsConfirmation: false, reasons: [] });
  });

  it("asks for control characters other than tab and line breaks", () => {
    for (const text of ["\u001b[2J", "echo hi\r\u0007", "rm -rf /\u0000", "x\u007f"]) {
      expect(decidePaste({ ...base, text }).reasons, JSON.stringify(text)).toContain(
        "control-characters"
      );
    }
    expect(decidePaste({ ...base, text: "a\tb\nc" }).needsConfirmation).toBe(false);
  });

  it("asks for a line break when bracketed paste is off", () => {
    expect(
      decidePaste({ ...base, text: "echo one\necho two", bracketedPasteActive: false })
    ).toEqual({
      needsConfirmation: true,
      reasons: ["line-break-without-bracketed-paste"],
    });
    // A single line still goes straight through.
    expect(
      decidePaste({ ...base, text: "echo one", bracketedPasteActive: false }).needsConfirmation
    ).toBe(false);
  });

  it("asks for a multi-line paste while broadcast is on, even with bracketed paste", () => {
    expect(
      decidePaste({ ...base, text: "uptime\nwhoami", broadcastEnabled: true })
    ).toEqual({
      needsConfirmation: true,
      reasons: ["line-break-broadcast"],
    });
    // Broadcast alone is not a reason: a single line is still one line.
    expect(
      decidePaste({ ...base, text: "uptime", broadcastEnabled: true }).needsConfirmation
    ).toBe(false);
  });

  it("reports every reason that applies, once", () => {
    expect(
      decidePaste({
        ...base,
        text: "\u001b[31mred\u001b[0m\nnext",
        bracketedPasteActive: false,
        broadcastEnabled: true,
      }).reasons
    ).toEqual([
      "control-characters",
      "line-break-without-bracketed-paste",
      "line-break-broadcast",
    ]);
  });

  it("never asks when the setting is off or there is nothing to paste", () => {
    expect(
      decidePaste({ ...base, askEnabled: false, text: "\u001b[2J\nrm -rf /" })
    ).toEqual({ needsConfirmation: false, reasons: [] });
    expect(decidePaste({ ...base, text: "" })).toEqual({
      needsConfirmation: false,
      reasons: [],
    });
  });
});

describe("paste preview helpers", () => {
  it("finds the first risky control character", () => {
    expect(findRiskyControlCharacter("a\tb\nc")).toBeUndefined();
    expect(findRiskyControlCharacter("ab\u001bc")).toBe("\u001b");
  });

  it("counts lines the way a person reads them", () => {
    expect(countPasteLines("")).toBe(0);
    expect(countPasteLines("one")).toBe(1);
    expect(countPasteLines("one\ntwo")).toBe(2);
    expect(countPasteLines("one\r\ntwo\n")).toBe(3);
  });

  it("counts characters, not UTF-16 code units", () => {
    expect(countPasteCharacters("abc")).toBe(3);
    expect(countPasteCharacters("a😀b")).toBe(3);
  });

  it("shows control characters but keeps tabs and line breaks", () => {
    expect(renderPastePreview("a\u001b[2J\tb\nc\u0007").preview).toBe("a␛[2J\tb\nc␇");
  });

  it("caps a very long paste and says it was truncated", () => {
    const long = "x".repeat(PASTE_PREVIEW_LIMIT + 10);
    const { preview, truncated } = renderPastePreview(long);
    expect(preview).toHaveLength(PASTE_PREVIEW_LIMIT);
    expect(truncated).toBe(true);
    expect(renderPastePreview("short")).toEqual({ preview: "short", truncated: false });
  });
});
