// #756: turn OSC 133 command marks into terminal state: a record per command
// (where it began, where its output began, where it ended, its exit status), a
// failure mark, and previous / next jumps.
//
// The marks are read through the terminal's own parser (registerOscHandler),
// so they are applied in the order the bytes are parsed. Registering markers
// from a write wrapper instead would place them at the cursor from before the
// chunk was parsed. Markers are xterm line markers: they follow their line and
// are disposed when it leaves the scrollback; a record whose marker is gone is
// dropped with it, keeping memory bounded.

import { type IDecoration, type IMarker, type Terminal } from "xterm";
import { interpretCommandMark } from "./command-marks";

export interface CommandMarkRecord {
  id: number;
  /** Line where the command was entered (the B mark). */
  startMarker: IMarker;
  /** Line where the command's output began (the C mark), when reported. */
  outputMarker?: IMarker;
  /** Line after the command's output (the D mark), when reported. */
  endMarker?: IMarker;
  exitCode?: number;
  failed: boolean;
  decoration?: IDecoration;
}

export interface CommandMarkJumps {
  /** Jump to the previous command; false when there is none. */
  previous: () => boolean;
  /** Jump to the next command; false when there is none. */
  next: () => boolean;
  /** Live records, oldest first. Exposed for the menu's disabled state and tests. */
  records: () => CommandMarkRecord[];
  /** Stop observing the terminal's output. */
  dispose: () => void;
}

export interface InstallCommandMarksOptions {
  /** Called when the records change, so a menu can re-render. */
  onRecordsChanged?: () => void;
}

/** The margin glyph and its screen-reader label for a failed command. */
export function applyFailureMark(element: HTMLElement, exitCode: number | undefined) {
  element.textContent = "✗";
  element.setAttribute("role", "img");
  element.setAttribute(
    "aria-label",
    exitCode === undefined ? "Command failed" : `Command failed with exit code ${exitCode}`
  );
  element.classList.add("tw-command-failed-mark");
}

export function installCommandMarks(
  terminal: Terminal,
  { onRecordsChanged }: InstallCommandMarksOptions = {}
): CommandMarkJumps {
  const records: CommandMarkRecord[] = [];
  let openCommand: { startMarker: IMarker; outputMarker?: IMarker } | null = null;
  let nextId = 1;

  const dropRecord = (record: CommandMarkRecord) => {
    const index = records.indexOf(record);
    if (index >= 0) {
      records.splice(index, 1);
      onRecordsChanged?.();
    }
  };

  const addRecord = (event: { exitCode?: number }) => {
    if (!openCommand) {
      return;
    }
    const { startMarker, outputMarker } = openCommand;
    openCommand = null;
    if (startMarker.isDisposed) {
      // The command's first line already left the scrollback: there is no
      // line to mark or jump to, and a record would only leak.
      return;
    }
    const record: CommandMarkRecord = {
      id: nextId++,
      startMarker,
      outputMarker,
      exitCode: event.exitCode,
      failed: event.exitCode !== undefined && event.exitCode !== 0,
      endMarker: terminal.registerMarker(0),
    };
    records.push(record);
    startMarker.onDispose(() => dropRecord(record));

    if (record.failed) {
      const decoration = terminal.registerDecoration({
        marker: startMarker,
        anchor: "right",
        x: 0,
        width: 1,
      });
      if (decoration) {
        record.decoration = decoration;
        decoration.onRender((element) => applyFailureMark(element, record.exitCode));
      }
    }
    onRecordsChanged?.();
  };

  const oscDisposable = terminal.parser.registerOscHandler(133, (payload) => {
    console.warn("DBG OSC", payload);
    const event = interpretCommandMark(payload);
    if (!event) {
      return true;
    }
    switch (event.kind) {
      case "command-start":
        openCommand = { startMarker: terminal.registerMarker(0) };
        break;
      case "output-start":
        if (openCommand && !openCommand.outputMarker) {
          openCommand.outputMarker = terminal.registerMarker(0);
        }
        break;
      case "command-end":
        addRecord(event);
        break;
      case "prompt-start":
        // A prompt without a D mark still ends the open command; it is
        // recorded without an exit status.
        addRecord({});
        break;
    }
    return true;
  });

  const liveRecords = () => records.filter((record) => !record.startMarker.isDisposed);

  const jump = (direction: 1 | -1): boolean => {
    const live = liveRecords();
    console.warn("DBG JUMP", direction, terminal.buffer.active.viewportY, live.map((r) => r.startMarker.line).join(","));
    if (live.length === 0) {
      return false;
    }
    const viewportTop = terminal.buffer.active.viewportY;
    if (direction === 1) {
      const next = live.find((record) => record.startMarker.line > viewportTop);
      if (next) {
        terminal.scrollToLine(next.startMarker.line);
      } else {
        terminal.scrollToBottom();
      }
      return true;
    }
    const previous = [...live]
      .reverse()
      .find((record) => record.startMarker.line < viewportTop);
    terminal.scrollToLine(previous ? previous.startMarker.line : 0);
    return true;
  };

  return {
    previous: () => jump(-1),
    next: () => jump(1),
    records: liveRecords,
    dispose: () => oscDisposable.dispose(),
  };
}
