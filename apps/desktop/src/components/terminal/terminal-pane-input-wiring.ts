import { type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { type IDisposable, type Terminal } from "xterm";
import { type SessionSocketLike } from "../../lib/api";
import { isPrimaryShortcut } from "../../lib/shortcuts";
import { broadcastInput, useBroadcastStore } from "../../store/broadcast-store";
import { useSessionsStore } from "../../store/sessions-store";
import { type SessionConnectionState, type SessionTransport } from "../../types/session";

export interface TerminalContextMenuPosition {
  x: number;
  y: number;
}

type ClipboardTerminal = Pick<Terminal, "getSelection" | "paste">;

/**
 * #507: copy the terminal's selection, telling the user what happened. Every
 * failure is reported rather than swallowed, including a webview with no
 * clipboard API at all.
 */
export function copyTerminalSelection(terminal: ClipboardTerminal, notify: (message: string) => void) {
  const selection = terminal.getSelection();
  if (!selection) {
    return;
  }
  if (typeof navigator === "undefined" || !navigator.clipboard) {
    notify("Clipboard isn't available in this window.");
    return;
  }
  navigator.clipboard.writeText(selection).then(
    () => notify("Copied"),
    () => notify("Couldn't copy: clipboard access was refused.")
  );
}

/** #507: paste the clipboard into the session, only when the user asked. */
export function pasteIntoTerminal(terminal: ClipboardTerminal, notify: (message: string) => void) {
  if (typeof navigator === "undefined" || !navigator.clipboard) {
    notify("Clipboard isn't available in this window.");
    return;
  }
  navigator.clipboard.readText().then(
    (text) => {
      if (text) {
        terminal.paste(text);
      }
    },
    () => notify("Couldn't paste: clipboard access was refused.")
  );
}

interface TerminalPaneInputWiringOptions {
  /** This pane's id, so a broadcast always includes the pane being typed in. */
  paneId: string;
  allowBroadcast?: boolean;
  commandBufferRef: MutableRefObject<string>;
  connectionStateRef: MutableRefObject<SessionConnectionState>;
  container: HTMLDivElement;
  /** Show a short clipboard message to the user (#507). */
  notifyClipboard: (message: string) => void;
  /** Open the terminal's context menu at this position (#507). */
  requestContextMenu: (position: TerminalContextMenuPosition) => void;
  runMockCommand: (command: string) => void;
  setSearchOpen: Dispatch<SetStateAction<boolean>>;
  socketRef: MutableRefObject<SessionSocketLike | null>;
  terminal: Terminal;
  transportRef: MutableRefObject<SessionTransport>;
}

interface TerminalPaneInputWiring {
  dataDisposable: IDisposable;
  selectionDisposable: IDisposable;
  contextMenuHandler: (event: MouseEvent) => void;
}

export function attachTerminalPaneInputWiring({
  paneId,
  allowBroadcast = true,
  commandBufferRef,
  connectionStateRef,
  container,
  notifyClipboard,
  requestContextMenu,
  runMockCommand,
  setSearchOpen,
  socketRef,
  terminal,
  transportRef,
}: TerminalPaneInputWiringOptions): TerminalPaneInputWiring {
  const selectionDisposable = terminal.onSelectionChange(() => {
    copyTerminalSelection(terminal, notifyClipboard);
  });

  // #507: right-click used to paste the clipboard straight into the live
  // shell. It now only opens a menu; nothing reaches the session unless the
  // user picks Paste.
  const contextMenuHandler = (event: MouseEvent) => {
    event.preventDefault();
    requestContextMenu({ x: event.clientX, y: event.clientY });
  };
  container.addEventListener("contextmenu", contextMenuHandler);

  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") {
      return true;
    }
    if (isPrimaryShortcut(event, "f") && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      setSearchOpen(true);
      return false;
    }
    return true;
  });

  const dataDisposable = terminal.onData((data) => {
    if (transportRef.current !== "mock" && transportRef.current !== "unsupported") {
      // A broadcast sends what was typed to every pane taking part, so the
      // same command can be run on several hosts at once. It is off by
      // default and says so on screen while it is on.
      const broadcast = useBroadcastStore.getState();
      if (allowBroadcast && broadcast.enabled) {
        // Hidden terminals can still generate protocol replies. Keep those on
        // their own stream, and check tab membership before sending so a
        // stale broadcast list cannot send input to the previous tab.
        const { activeTabId, tabs } = useSessionsStore.getState();
        const activePaneIds = (tabs.find((tab) => tab.id === activeTabId) ?? tabs[0])?.paneIds;
        if (activePaneIds?.includes(paneId)) {
          broadcastInput(
            broadcast.paneIds.filter((candidate) => candidate !== paneId && activePaneIds.includes(candidate)),
            data
          );
        }
      }
      if (socketRef.current?.readyState === WebSocket.OPEN) {
        socketRef.current.sendInput(data);
        return;
      }
    }

    if (connectionStateRef.current !== "connected") {
      return;
    }

    if (data === "\r") {
      runMockCommand(commandBufferRef.current);
      return;
    }

    if (data === "\u007f") {
      if (commandBufferRef.current.length > 0) {
        commandBufferRef.current = commandBufferRef.current.slice(0, -1);
        terminal.write("\b \b");
      }
      return;
    }

    if (data >= " ") {
      commandBufferRef.current += data;
      terminal.write(data);
    }
  });

  return { contextMenuHandler, dataDisposable, selectionDisposable };
}
