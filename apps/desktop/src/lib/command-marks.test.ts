import { describe, expect, it } from "vitest";
import { CommandMarkParser, type CommandMarkEvent } from "./command-marks";

const BEL = "\u0007";
const ST = "\u001b\\";
const ESC = "\u001b";

function feedAll(chunks: string[]): CommandMarkEvent[] {
  const parser = new CommandMarkParser();
  return chunks.flatMap((chunk) => parser.feed(chunk));
}

function mark(directive: string, terminator = BEL) {
  return `${ESC}]133;${directive}${terminator}`;
}

describe("CommandMarkParser", () => {
  it("records a full command cycle with its exit status", () => {
    expect(feedAll([mark("A"), "deploy@host:~$ ", mark("B"), "ls\r\n", mark("C"), "file.txt\r\n", mark("D;0")])).toEqual([
      { kind: "prompt-start" },
      { kind: "command-start" },
      { kind: "output-start" },
      { kind: "command-end", exitCode: 0 },
    ]);
  });

  it("accepts ESC \\ as the terminator and extra parameters", () => {
    expect(feedAll([mark("A;cl=m", ST), mark("B", ST), mark("D;130", ST)])).toEqual([
      { kind: "prompt-start" },
      { kind: "command-start" },
      { kind: "command-end", exitCode: 130 },
    ]);
  });

  it("ends a command without a status when the status is missing or malformed", () => {
    expect(feedAll([mark("B"), mark("D")])).toEqual([
      { kind: "command-start" },
      { kind: "command-end", exitCode: undefined },
    ]);
    expect(feedAll([mark("B"), mark("D;not-a-number")])).toEqual([
      { kind: "command-start" },
      { kind: "command-end", exitCode: undefined },
    ]);
  });

  it("handles marks split across chunks, including the ESC and terminator", () => {
    const sequence = `${ESC}]133;D;42${ST}`;
    for (let cut = 1; cut < sequence.length; cut += 1) {
      const events = feedAll([mark("B"), sequence.slice(0, cut), sequence.slice(cut)]);
      expect(events, `cut at ${cut}`).toEqual([
        { kind: "command-start" },
        { kind: "command-end", exitCode: 42 },
      ]);
    }
    // A lone ESC at the end of one chunk starts the next one.
    expect(feedAll([mark("B"), ESC, "]133;D;7", BEL])).toEqual([
      { kind: "command-start" },
      { kind: "command-end", exitCode: 7 },
    ]);
  });

  it("ignores out-of-order marks instead of closing a command that never began", () => {
    expect(feedAll([mark("C"), mark("D;1"), mark("A"), mark("C")])).toEqual([
      { kind: "prompt-start" },
    ]);
    // A prompt while a command is open ends it silently; a late D is ignored.
    expect(feedAll([mark("B"), mark("A"), mark("D;0")])).toEqual([
      { kind: "command-start" },
      { kind: "prompt-start" },
    ]);
  });

  it("ignores unknown directives and other OSC sequences", () => {
    expect(feedAll([mark("Z;1"), `${ESC}]0;window title${BEL}`, `${ESC}]133;${BEL}`])).toEqual([]);
  });

  it("keeps no more than a bounded payload for an unterminated sequence", () => {
    const parser = new CommandMarkParser();
    const huge = `${ESC}]133;A${"x".repeat(10_000)}`;
    expect(parser.feed(huge)).toEqual([]);
    // The terminator still returns it to normal parsing, without a mark.
    expect(parser.feed(BEL)).toEqual([]);
    expect(parser.feed(mark("B"))).toEqual([{ kind: "command-start" }]);
  });

  it("behaves exactly as before for output with no marks", () => {
    expect(feedAll(["plain output\r\n", "no escapes at all", "a \u0007 bell"])).toEqual([]);
  });

  it("does not treat an unrelated escape as the start of a mark", () => {
    // CSI (ESC [) and a lone ESC followed by text are ordinary output.
    expect(feedAll([`${ESC}[31mred${ESC}[0m`, `${ESC}x`, "\u001b"])).toEqual([]);
  });
});
