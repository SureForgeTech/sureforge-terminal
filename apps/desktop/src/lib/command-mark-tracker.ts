// #756: turn OSC 133 command marks from the output stream into terminal
// state: a record per command (where it began, where its output began, where
// it ended, its exit status), a failure mark in the margin, and previous /
// next jumps.
//
// The marks are observed by wrapping terminal.write: every byte still goes to
// the terminal exactly as before, so a shell that sends no marks behaves
// exactly as today. Markers are xterm line markers, so they follow their line
// and are disposed when it leaves the scrollback; a record whose marker is
// gone is dropped with it, keeping memory bounded.

import { type IDecoration, type IMarker, type Terminal } from "xterm";
import { CommandMarkParser } from "./command-marks";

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
  previous: () => void;
  next: () => void;
  /** Live records, newest last. Exposed for the menu's disabled state and tests. */
  records: () => CommandMarkRecord[];
}

export interface InstallCommandMarksOptions {
  /** Called when the records change, so a menu can re-render. */
  onRecordsChanged?: () => void;
}

function writeText(terminal: Terminal, data: string | Uint8Array): string {
  return typeof data === "string" ? data : new TextDecoder().decode(data);
}

/**
 * Observe the terminal's output for command marks and return the jumps.
 * The write wrapper is installed once; calling this twice on one terminal
 * would nest the wrappers, so the lifecycle installs it once per terminal.
 */
export function installCommandMarks(
  terminal: Terminal,
  { onRecordsChanged }: InstallCommandMarksOptions = {}
): CommandMarkJumps {
  const parser = new CommandMarkParser();
  const records: CommandMarkRecord[] = [];
  let openCommand: Pick<CommandMarkRecord, "startMarker" | "outputMarker"> | null = null;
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
    const record: CommandMarkRecord = {
      id: nextId++,
      startMarker: openCommand.startMarker,
      outputMarker: openCommand.outputMarker,
      exitCode: event.exitCode,
      failed: event.exitCode !== undefined && event.exitCode !== 0,
    };
    openCommand = null;
    // The end marker sits at the cursor when the shell says the command is
    // over, which is where the next prompt starts.
    record.endMarker = terminal.registerMarker(0);
    records.push(record);
    record.startMarker.onDispose(() => dropRecord(record));

    if (record.failed) {
      const decoration = terminal.registerDecoration({
        marker: record.startMarker,
        x: 0,
        width: 1,
      });
      if (decoration) {
        record.decoration = decoration;
        decoration.onRender((element) => {
          element.textContent = "✗";
          element.setAttribute("role", "img");
          element.setAttribute(
            "aria-label",
            record.exitCode === undefined
              ? "Command failed"
              : `Command failed with exit code ${record.exitCode}`
          );
          element.classList.add("tw-command-failed-mark");
        });
      }
    }
    onRecordsChanged?.();
  };

  const originalWrite = terminal.write.bind(terminal);
  terminal.write = ((data: string | Uint8Array, callback?: () => void) => {
    for (const event of parser.feed(writeText(terminal, data))) {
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
    }
    return originalWrite(data, callback);
  }) as Terminal["write"];

  const liveRecords = () => records.filter((record) => !record.startMarker.isDisposed);

  const jump = (direction: 1 | -1) => {
    const live = liveRecords();
    if (live.length === 0) {
      return;
    }
    const viewportTop = terminal.buffer.active.viewportY;
    if (direction === 1) {
      const next = live.find((record) => record.startMarker.line > viewportTop);
      if (next) {
        terminal.scrollToLine(next.startMarker.line);
      } else {
        terminal.scrollToBottom();
      }
      return;
    }
    const previous = [...live]
      .reverse()
      .find((record) => record.startMarker.line < viewportTop);
    terminal.scrollToLine(previous ? previous.startMarker.line : 0);
  };

  return {
    previous: () => jump(-1),
    next: () => jump(1),
    records: liveRecords,
  };
}
