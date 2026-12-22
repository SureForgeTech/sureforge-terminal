import { describe, expect, it, vi } from "vitest";
import { installCommandMarks } from "./command-mark-tracker";

const ESC = "\u001b";
const BEL = "\u0007";
const mark = (directive: string) => `${ESC}]133;${directive}${BEL}`;

interface Marker {
  line: number;
  isDisposed: boolean;
  onDispose: (listener: () => void) => { dispose: () => void };
  dispose: () => void;
}

function createFakeTerminal() {
  const markers: Marker[] = [];
  const decorations: Array<{ marker: Marker; render: (element: HTMLElement) => void }> = [];
  const scrolledTo: number[] = [];
  let cursorLine = 0;
  let fakeViewportY = 0;
  return {
    setViewport: (line: number) => {
      fakeViewportY = line;
    },
    markers,
    decorations,
    scrolledTo,
    advance: (lines: number) => {
      cursorLine += lines;
    },
    terminal: {
      buffer: {
        get active() {
          return { viewportY: fakeViewportY };
        },
      },
      registerMarker: vi.fn(() => {
        const marker: Marker = {
          line: cursorLine,
          isDisposed: false,
          onDispose: vi.fn(),
          dispose: () => {
            marker.isDisposed = true;
          },
        };
        markers.push(marker);
        return marker;
      }),
      registerDecoration: vi.fn((options: { marker: Marker }) => {
        const decoration = {
          marker: options.marker,
          onRender: (render: (element: HTMLElement) => void) => {
            decorations.push({ marker: options.marker, render });
          },
          dispose: vi.fn(),
        };
        return decoration;
      }),
      scrollToBottom: vi.fn(),
      scrollToLine: vi.fn((line: number) => {
        scrolledTo.push(line);
        fakeViewportY = line;
      }),
      write: vi.fn((_data: string, callback?: () => void) => callback?.()),
    },
  };
}

describe("installCommandMarks", () => {
  it("records a command's start, output start, end and exit status", () => {
    const fake = createFakeTerminal();
    const jumps = installCommandMarks(fake.terminal as never);

    fake.terminal.write(`${mark("A")}prompt$ ${mark("B")}ls\r\n`);
    fake.advance(1);
    fake.terminal.write(`${mark("C")}file.txt\r\n`);
    fake.advance(1);
    fake.terminal.write(mark("D;0"));

    const [record] = jumps.records();
    expect(record).toBeDefined();
    expect(record?.exitCode).toBe(0);
    expect(record?.failed).toBe(false);
    expect(record?.startMarker.line).toBe(0);
    expect(record?.outputMarker?.line).toBe(1);
    expect(record?.endMarker?.line).toBe(2);
    expect(fake.decorations).toHaveLength(0);
  });

  it("marks a failed command in the margin with a labelled glyph", () => {
    const fake = createFakeTerminal();
    installCommandMarks(fake.terminal as never);

    fake.terminal.write(`${mark("B")}false\r\n${mark("C")}${mark("D;1")}`);

    expect(fake.decorations).toHaveLength(1);
    const element = {
      classList: { add: vi.fn() },
      setAttribute: vi.fn(),
      textContent: "",
    } as unknown as HTMLElement;
    fake.decorations[0]?.render(element);
    expect(element.textContent).toBe("✗");
    expect(element.setAttribute).toHaveBeenCalledWith(
      "aria-label",
      "Command failed with exit code 1"
    );
  });

  it("records a command ended by a new prompt without a D mark", () => {
    const fake = createFakeTerminal();
    const jumps = installCommandMarks(fake.terminal as never);

    fake.terminal.write(`${mark("B")}sleep 100${mark("A")}prompt$ `);

    expect(jumps.records()).toHaveLength(1);
    expect(jumps.records()[0]?.exitCode).toBeUndefined();
  });

  it("drops a record when its marker leaves the scrollback", () => {
    const fake = createFakeTerminal();
    const onRecordsChanged = vi.fn();
    const jumps = installCommandMarks(fake.terminal as never, { onRecordsChanged });

    fake.terminal.write(`${mark("B")}ls${mark("D;0")}`);
    const listener = fake.markers[0]?.onDispose as unknown as { mock: { calls: Array<[() => void]> } };
    const drop = listener.mock.calls[0]![0];
    fake.markers[0]!.isDisposed = true;
    drop();

    expect(jumps.records()).toHaveLength(0);
    expect(onRecordsChanged).toHaveBeenCalled();
  });

  it("jumps to the next and previous command from the viewport", () => {
    const fake = createFakeTerminal();
    const jumps = installCommandMarks(fake.terminal as never);

    fake.terminal.write(`${mark("B")}one${mark("D;0")}`);
    fake.advance(10);
    fake.terminal.write(`${mark("B")}two${mark("D;0")}`);
    fake.advance(10);
    fake.terminal.write(`${mark("B")}three${mark("D;0")}`);

    jumps.next();
    expect(fake.scrolledTo).toEqual([10]);
    jumps.next();
    expect(fake.scrolledTo).toEqual([10, 20]);
    jumps.next();
    expect(fake.terminal.scrollToBottom).toHaveBeenCalled();

    fake.setViewport(20);
    jumps.previous();
    expect(fake.scrolledTo).toEqual([10, 20, 10]);
    jumps.previous();
    expect(fake.scrolledTo).toEqual([10, 20, 10, 0]);
  });

  it("keeps every byte going to the terminal", () => {
    const fake = createFakeTerminal();
    const originalWrite = fake.terminal.write;
    installCommandMarks(fake.terminal as never);
    const data = `${mark("A")}plain output\r\n${mark("B")}ls${mark("D;0")}tail`;
    fake.terminal.write(data);
    expect(originalWrite).toHaveBeenCalledWith(data, undefined);
  });
});
