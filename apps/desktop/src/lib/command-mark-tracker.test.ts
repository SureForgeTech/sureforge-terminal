// @vitest-environment happy-dom
//
// Drives a REAL xterm parser: the marks are read through registerOscHandler,
// so these tests feed recorded byte streams and assert what the terminal
// actually recorded, including split chunks and trimmed scrollback.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import { applyFailureMark, installCommandMarks } from "./command-mark-tracker";

const ESC = "\u001b";
const BEL = "\u0007";
const ST = `${ESC}\\`;
const mark = (directive: string, terminator = BEL) => `${ESC}]133;${directive}${terminator}`;

const terminals: Terminal[] = [];

function createTerminal(options: { scrollback?: number } = {}) {
  const terminal = new Terminal({
    allowProposedApi: true,
    scrollback: options.scrollback ?? 100,
  });
  terminals.push(terminal);
  return terminal;
}

function write(terminal: Terminal, data: string) {
  return new Promise<void>((resolve) => terminal.write(data, resolve));
}

afterEach(() => {
  while (terminals.length) {
    terminals.pop()?.dispose();
  }
});

describe("installCommandMarks on a real terminal", () => {
  it("records a command's start, output start, end and exit status at the right lines", async () => {
    const terminal = createTerminal();
    const jumps = installCommandMarks(terminal);

    await write(terminal, "prompt$ ");
    await write(terminal, `${mark("B")}ls\r\n`);
    await write(terminal, `${mark("C")}file.txt\r\n`);
    await write(terminal, mark("D;0"));

    const [record] = jumps.records();
    expect(record).toBeDefined();
    expect(record?.exitCode).toBe(0);
    expect(record?.failed).toBe(false);
    expect(record?.startMarker.line).toBe(0);
    expect(record?.outputMarker?.line).toBe(1);
    expect(record?.endMarker?.line).toBe(2);
  });

  it("places a marker after the text that precedes it in the same chunk", async () => {
    // The regression this pins: registering markers from a write wrapper
    // put them at the cursor from BEFORE the chunk was parsed.
    const terminal = createTerminal();
    const jumps = installCommandMarks(terminal);

    await write(terminal, `one\r\ntwo\r\n${mark("B")}prompt$ ${mark("D;0")}`);

    expect(jumps.records()[0]?.startMarker.line).toBe(2);
  });

  it("flags a failed command and labels its mark", async () => {
    const terminal = createTerminal();
    const jumps = installCommandMarks(terminal);

    await write(terminal, `${mark("B")}false\r\n${mark("C")}${mark("D;1")}`);

    const [record] = jumps.records();
    expect(record?.failed).toBe(true);
    expect(record?.decoration).toBeDefined();

    const element = {
      classList: { add: vi.fn() },
      setAttribute: vi.fn(),
      textContent: "",
    } as unknown as HTMLElement;
    applyFailureMark(element, 1);
    expect(element.textContent).toBe("✗");
    expect(element.setAttribute).toHaveBeenCalledWith("role", "img");
    expect(element.setAttribute).toHaveBeenCalledWith(
      "aria-label",
      "Command failed with exit code 1"
    );
  });

  it("records a command ended by a new prompt without a D mark", async () => {
    const terminal = createTerminal();
    const jumps = installCommandMarks(terminal);

    await write(terminal, `${mark("B")}sleep 100${mark("A")}prompt$ `);

    expect(jumps.records()).toHaveLength(1);
    expect(jumps.records()[0]?.exitCode).toBeUndefined();
  });

  it("handles a mark split across chunks, with either terminator", async () => {
    const terminal = createTerminal();
    const jumps = installCommandMarks(terminal);

    const sequence = `${ESC}]133;D;42${ST}`;
    await write(terminal, mark("B"));
    for (const piece of [sequence.slice(0, 3), sequence.slice(3, 9), sequence.slice(9)]) {
      await write(terminal, piece);
    }

    expect(jumps.records()).toHaveLength(1);
    expect(jumps.records()[0]?.exitCode).toBe(42);
  });

  it("ignores out-of-order and malformed marks without losing output", async () => {
    const terminal = createTerminal();
    const jumps = installCommandMarks(terminal);

    await write(
      terminal,
      `${mark("C")}${mark("D;1")}${mark("Z;1")}${ESC}]0;title${BEL}${mark("A")}kept output\r\n`
    );

    expect(jumps.records()).toHaveLength(0);
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toContain(
      "kept output"
    );
  });

  it("drops a record whose start marker left the scrollback", async () => {
    const terminal = createTerminal({ scrollback: 5 });
    const onRecordsChanged = vi.fn();
    const jumps = installCommandMarks(terminal, { onRecordsChanged });

    await write(terminal, `${mark("B")}`);
    await write(terminal, Array.from({ length: 60 }, (_, index) => `line ${index}\r\n`).join(""));
    await write(terminal, mark("D;0"));

    expect(jumps.records()).toHaveLength(0);
  });

  it("jumps to the next and previous command, and says when there is none", async () => {
    const terminal = createTerminal();
    const jumps = installCommandMarks(terminal);
    const scrolledTo: number[] = [];
    terminal.scrollToLine = (line: number) => {
      scrolledTo.push(line);
    };

    expect(jumps.next()).toBe(false);

    await write(terminal, `${mark("B")}one${mark("D;0")}`);
    await write(terminal, "\r\n".repeat(10));
    await write(terminal, `${mark("B")}two${mark("D;0")}`);

    expect(jumps.next()).toBe(true);
    expect(jumps.previous()).toBe(true);
    expect(scrolledTo.length).toBe(2);
  });

  it("leaves a shell that sends no marks exactly as before", async () => {
    const terminal = createTerminal();
    const jumps = installCommandMarks(terminal);

    await write(terminal, "plain output\r\nno escapes at all\r\n");

    expect(jumps.records()).toHaveLength(0);
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("plain output");
  });
});
