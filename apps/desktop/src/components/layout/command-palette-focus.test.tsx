// @vitest-environment happy-dom
//
// #726: the command palette takes the keyboard for its search field. Closing
// it without a choice — Escape, or a click outside — has to give the keyboard
// back to the terminal that had it, so the keys typed next reach the shell
// instead of vanishing.
//
// The panes below are real terminal panes. xterm gives every pane its own
// focusable textarea, so "the pane that had the keyboard" is a concrete
// element: the split pane that is not the active one must get it back, and a
// pane that closed while the palette was open must not make anything fail.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { useEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useCommandPalette } from "../../hooks/useCommandPalette";
import { useCommandPaletteFocus } from "../../hooks/useCommandPaletteFocus";
import { useAppStore } from "../../store/app-store";
import { type HostRecord } from "../../types/host";
import { type SessionPane } from "../../types/session";
import { TerminalPane } from "../terminal/TerminalPane";
import { CommandPaletteDialog } from "./CommandPaletteDialog";
import { useCommandPaletteRows } from "./use-command-palette-rows";

const host: HostRecord = {
  id: "host-1",
  label: "Production Server",
  protocol: "ssh",
  hostname: "prod.internal",
  username: "root",
  port: 22,
  authMethod: "password",
  privateKeyPath: "",
  group: "Production",
  tags: [],
  note: "",
  favorite: false,
  keyLabel: "",
  hostKeyPolicy: "allowUnknown",
  agentForwarding: false,
  environment: {},
  sftpRoot: "",
  snippetCount: 0,
  forwardingCount: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function makePane(id: string): SessionPane {
  return {
    id,
    hostId: host.id,
    title: id,
    connectionState: "disconnected",
    transport: "ssh",
    queuedCommands: [],
    reconnectOnRestore: false,
    persistOutputPreview: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * The palette as the shell wires it: the rows, the dialog, the keyboard
 * shortcut, and the focus the palette takes for its search field.
 */
function PaletteWorkspace({ children }: { children: ReactNode }) {
  useCommandPalette();
  useCommandPaletteFocus();
  const palette = useCommandPaletteRows();
  const paletteOpen = useAppStore((state) => state.commandPaletteOpen);

  // The shell hands the keyboard to the palette's search field when it opens.
  useEffect(() => {
    if (paletteOpen) {
      palette.inputRef.current?.focus();
    }
  });

  return (
    <>
      {children}
      {paletteOpen ? <CommandPaletteDialog {...palette} /> : null}
    </>
  );
}

function TerminalPaneFixture({ paneId, active }: { paneId: string; active: boolean }) {
  return (
    <TerminalPane
      host={host}
      pane={makePane(paneId)}
      active={active}
      onActivate={vi.fn()}
      onSplit={vi.fn()}
      onClose={vi.fn()}
    />
  );
}

/** The palette shortcut, with whichever modifier this platform calls primary. */
function openPalette() {
  fireEvent.keyDown(window, { key: "k", metaKey: true, ctrlKey: true });
}

/** The element that has the keyboard in a pane: xterm's own textarea. */
function paneKeyboard(paneId: string): HTMLElement {
  const textarea = document.querySelector<HTMLElement>(
    `[data-terminal-pane="${paneId}"] .xterm-helper-textarea`,
  );
  if (!textarea) {
    throw new Error(`no terminal keyboard in pane ${paneId}`);
  }
  return textarea;
}

describe("command palette keyboard focus (#726)", () => {
  beforeEach(() => {
    useAppStore.setState({ commandPaletteOpen: false });
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({ commandPaletteOpen: false });
  });

  it("gives the keyboard back to the pane that had it when the palette closes with Escape", () => {
    render(
      <MemoryRouter>
        <PaletteWorkspace>
          <div data-terminal-pane="pane-a">
            <TerminalPaneFixture paneId="pane-a" active={false} />
          </div>
          <div data-terminal-pane="pane-b">
            <TerminalPaneFixture paneId="pane-b" active />
          </div>
        </PaletteWorkspace>
      </MemoryRouter>,
    );

    const keyboard = paneKeyboard("pane-b");
    keyboard.focus();
    expect(document.activeElement).toBe(keyboard);

    openPalette();
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
    // The palette has the keyboard while it is open.
    expect(document.activeElement).toBe(screen.getByLabelText("Command palette query"));

    fireEvent.keyDown(window, { key: "Escape" });
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    // The pane that had the keyboard gets it back.
    expect(document.activeElement).toBe(keyboard);
    expect(document.activeElement).not.toBe(paneKeyboard("pane-a"));
  });

  it("gives the keyboard back to the pane that had it when the palette is closed from outside", () => {
    render(
      <MemoryRouter>
        <PaletteWorkspace>
          <div data-terminal-pane="pane-a">
            <TerminalPaneFixture paneId="pane-a" active={false} />
          </div>
          <div data-terminal-pane="pane-b">
            <TerminalPaneFixture paneId="pane-b" active />
          </div>
        </PaletteWorkspace>
      </MemoryRouter>,
    );

    const keyboard = paneKeyboard("pane-b");
    keyboard.focus();

    openPalette();
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Close command palette" }));
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    expect(document.activeElement).toBe(keyboard);
  });

  it("does not fail when the pane that had the keyboard closed while the palette was open", () => {
    const panes = (paneIds: string[]) => (
      <MemoryRouter>
        <PaletteWorkspace>
          {paneIds.map((paneId) => (
            <div key={paneId} data-terminal-pane={paneId}>
              <TerminalPaneFixture paneId={paneId} active={paneId === "pane-b"} />
            </div>
          ))}
        </PaletteWorkspace>
      </MemoryRouter>
    );

    const { rerender } = render(panes(["pane-a", "pane-b"]));
    const keyboard = paneKeyboard("pane-b");
    keyboard.focus();

    openPalette();
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);

    // The pane closes behind the palette.
    rerender(panes(["pane-a"]));
    expect(keyboard.isConnected).toBe(false);

    expect(() => fireEvent.keyDown(window, { key: "Escape" })).not.toThrow();
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    expect(document.activeElement).not.toBe(keyboard);
  });

  it("gives the keyboard back to the element the palette was opened from when it is not a terminal", () => {
    render(
      <MemoryRouter>
        <PaletteWorkspace>
          <button type="button">Somewhere else</button>
        </PaletteWorkspace>
      </MemoryRouter>,
    );

    const button = screen.getByRole("button", { name: "Somewhere else" });
    button.focus();

    openPalette();
    expect(document.activeElement).toBe(screen.getByLabelText("Command palette query"));

    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(button);
  });

  it("leaves the keyboard where a choice put it", () => {
    render(
      <MemoryRouter>
        <PaletteWorkspace>
          <div data-terminal-pane="pane-b">
            <TerminalPaneFixture paneId="pane-b" active />
          </div>
        </PaletteWorkspace>
      </MemoryRouter>,
    );

    const keyboard = paneKeyboard("pane-b");
    keyboard.focus();

    openPalette();
    // A row that opens another place keeps today's behaviour: the keyboard
    // follows the choice, it does not go back to the terminal.
    fireEvent.click(screen.getByRole("button", { name: /^Hosts/ }));
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    expect(document.activeElement).not.toBe(keyboard);
  });
});
