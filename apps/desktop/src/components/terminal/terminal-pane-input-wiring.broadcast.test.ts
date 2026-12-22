import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerBroadcastSender, useBroadcastStore } from "../../store/broadcast-store";
import { useSessionsStore } from "../../store/sessions-store";
import type { SessionTab } from "../../types/session";
import { attachTerminalPaneInputWiring } from "./terminal-pane-input-wiring";

// Broadcast input across several live sessions.
//
// The competitor's daily-use list has it and this app could only broadcast a
// SNIPPET across hosts: there was no way to type into several live sessions
// at once. These tests pin the behaviour that matters: what is typed goes to
// every pane taking part, the pane being typed in is always part of it, and
// with the broadcast off nothing changes.

function ref<T>(current: T) {
  return { current };
}

function createTerminal() {
  const listeners: Array<(data: string) => void> = [];
  const terminal = {
    onData: (listener: (data: string) => void) => {
      listeners.push(listener);
      return { dispose: vi.fn() };
    },
    onSelectionChange: () => ({ dispose: vi.fn() }),
    attachCustomKeyEventHandler: () => true,
    paste: vi.fn(),
    getSelection: () => "",
  };
  return {
    terminal,
    emitData: (data: string) => listeners.forEach((listener) => listener(data)),
  };
}

describe("broadcasting input to several sessions", () => {
  const container = { addEventListener: vi.fn() } as unknown as HTMLDivElement;
  const currentTab: SessionTab = {
    id: "current-tab",
    title: "Current tab",
    hostId: "fixture-host",
    paneIds: ["pane-1", "pane-2", "pane-3"],
    activePaneId: "pane-1",
    splitDirection: "vertical",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };

  beforeEach(() => {
    useBroadcastStore.setState({ enabled: false, paneIds: [] });
    useSessionsStore.setState({ activeTabId: currentTab.id, tabs: [currentTab] });
  });

  afterEach(() => {
    useBroadcastStore.setState({ enabled: false, paneIds: [] });
    useSessionsStore.setState({ activeTabId: undefined, tabs: [] });
  });

  function wire(paneId: string, socketSend: (payload: string) => void, allowBroadcast = true) {
    const { terminal, emitData } = createTerminal();
    const socketRef = ref({
      addEventListener: vi.fn(),
      close: vi.fn(),
      readyState: 1,
      sendInput: socketSend,
    });
    const transportRef = ref<"ssh" | "mock">("ssh");

    attachTerminalPaneInputWiring({
      paneId,
      allowBroadcast,
      commandBufferRef: ref(""),
      connectionStateRef: ref<"connected" | "disconnected">("connected"),
      container,
      notifyClipboard: vi.fn(),
    onPasteRequest: vi.fn(),
      requestContextMenu: vi.fn(),
      runMockCommand: vi.fn(),
      setSearchOpen: vi.fn(),
      socketRef,
      terminal: terminal as never,
      transportRef,
    });

    return { emitData };
  }

  it("sends what is typed to every pane taking part", () => {
    const otherPane = vi.fn();
    const unregister = registerBroadcastSender("pane-2", otherPane);
    useBroadcastStore.setState({ enabled: true, paneIds: ["pane-2"] });

    const ownSocket = vi.fn();
    const { emitData } = wire("pane-1", ownSocket);
    emitData("uptime\r");

    // The other pane gets it...
    expect(otherPane).toHaveBeenCalledWith("uptime\r");
    // ...and so does the pane it was typed in, even though that pane was not
    // in the set: a broadcast that left out the pane under the cursor would
    // swallow what was typed.
    expect(ownSocket).toHaveBeenCalledWith("uptime\r");

    unregister();
  });

  it("keeps input from a private Sandbox pane on its own stream", () => {
    const otherPane = vi.fn();
    const unregister = registerBroadcastSender("pane-2", otherPane);
    useBroadcastStore.setState({ enabled: true, paneIds: ["pane-2"] });

    const ownSocket = vi.fn();
    wire("pane-1", ownSocket, false).emitData("fixture-sign-in-response");
    expect(ownSocket).toHaveBeenCalledExactlyOnceWith("fixture-sign-in-response");
    expect(otherPane).not.toHaveBeenCalled();
    unregister();
  });

  it("does not send to a pane that is not taking part", () => {
    const otherPane = vi.fn();
    const unregister = registerBroadcastSender("pane-2", otherPane);
    useBroadcastStore.setState({ enabled: true, paneIds: ["pane-3"] });

    const ownSocket = vi.fn();
    const { emitData } = wire("pane-1", ownSocket);
    emitData("ls\r");

    expect(otherPane).not.toHaveBeenCalled();
    expect(ownSocket).toHaveBeenCalledWith("ls\r");

    unregister();
  });

  it("changes nothing while the broadcast is off", () => {
    const otherPane = vi.fn();
    const unregister = registerBroadcastSender("pane-2", otherPane);
    useBroadcastStore.setState({ enabled: false, paneIds: ["pane-2"] });

    const ownSocket = vi.fn();
    const { emitData } = wire("pane-1", ownSocket);
    emitData("ls\r");

    expect(otherPane).not.toHaveBeenCalled();
    expect(ownSocket).toHaveBeenCalledWith("ls\r");

    unregister();
  });

  it("keeps hidden-pane replies and stale broadcast destinations on their own streams", () => {
    const hiddenTab = { ...currentTab, id: "old-tab", activePaneId: "old-pane", paneIds: ["old-pane"] };
    useSessionsStore.setState({ tabs: [hiddenTab, currentTab] });
    useBroadcastStore.setState({ enabled: true, paneIds: ["old-pane", "pane-2"] });
    const hiddenSocket = vi.fn();
    const activeRecipient = vi.fn();
    const activeSocket = vi.fn();
    const unregisterHidden = registerBroadcastSender("old-pane", hiddenSocket);
    const unregisterActive = registerBroadcastSender("pane-2", activeRecipient);

    wire("old-pane", hiddenSocket).emitData("\x1b[3;8R");
    expect(hiddenSocket).toHaveBeenCalledExactlyOnceWith("\x1b[3;8R");
    expect(activeRecipient).not.toHaveBeenCalled();

    wire("pane-1", activeSocket).emitData("pwd\r");
    expect(activeSocket).toHaveBeenCalledExactlyOnceWith("pwd\r");
    expect(activeRecipient).toHaveBeenCalledExactlyOnceWith("pwd\r");
    expect(hiddenSocket).toHaveBeenCalledTimes(1);

    unregisterActive();
    unregisterHidden();
  });
});
