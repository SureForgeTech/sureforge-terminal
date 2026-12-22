import { beforeEach, describe, expect, it, vi } from "vitest";
import { sandboxTargets } from "../lib/sandbox-targets";
import { sampleHosts } from "../types/host";
import { formatSessionConnectionState, type SessionPane, type SessionWorkspaceState } from "../types/session";

// The backend runtime is only partly mocked: the app store asks it whether
// the Tauri runtime is present.
vi.mock("../lib/backend-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/backend-runtime")>()),
  closeSession: vi.fn(() => Promise.resolve({ ok: true })),
}));
import { closeSession } from "../lib/backend-runtime";

import {
  setPaneCommandHistoryOutput,
  closeBackendSessionsForPanes,
  cycleSessionTab,
  closeSessionTab,
  consumePaneCommand,
  duplicateSessionWorkspace,
  openSessionWorkspace,
  queuePaneCommand,
  recordPaneCommandHistory,
  removeSessionPane,
  reorderSessionTabs,
  sanitizePersistedCommandHistory,
  setTabSplitDirection,
  setTabSplitRatio,
  splitSessionPane,
  updatePaneConnectionState,
  updatePanePreviewPersistence,
  updatePaneReconnectPreference,
} from "./sessions-store";

describe("sessions store helpers", () => {
  it("opens a session and focuses an existing tab for the same host", () => {
    const initial = {
      tabs: [],
      panes: {},
      activeTabId: undefined,
      lastRestoredAt: undefined,
    };

    const opened = openSessionWorkspace(initial, sampleHosts[0]);
    expect(opened.tabs).toHaveLength(1);
    expect(opened.activeTabId).toBe(opened.tabs[0]?.id);

    const openedAgain = openSessionWorkspace(opened, sampleHosts[0]);
    expect(openedAgain.tabs).toHaveLength(1);
    expect(openedAgain.activeTabId).toBe(opened.tabs[0]?.id);
  });

  it("keeps Sandbox panes out of saved history, queued commands and automatic restore", () => {
    const host = sandboxTargets[0]!.host;
    const opened = {
      ...openSessionWorkspace({ tabs: [], panes: {} }, host),
      commandHistory: [],
    };
    const paneId = opened.tabs[0]!.activePaneId;
    const connected = updatePaneConnectionState(opened, paneId, "connected");
    expect(connected.panes[paneId]?.reconnectOnRestore).toBe(false);
    expect(updatePaneReconnectPreference(connected, paneId, true).panes[paneId]?.reconnectOnRestore)
      .toBe(false);
    expect(updatePanePreviewPersistence(opened, paneId, true)).toBe(opened);
    expect(queuePaneCommand(opened, paneId, "a runbook step")).toBe(opened);
    expect(recordPaneCommandHistory(opened, paneId, "a runbook step", "queued")).toBe(opened);
  });

  it("duplicates a session into a new tab with a distinct title", () => {
    const initial = {
      tabs: [],
      panes: {},
      activeTabId: undefined,
      lastRestoredAt: undefined,
    };

    const opened = openSessionWorkspace(initial, sampleHosts[0]);
    const duplicated = duplicateSessionWorkspace(opened, sampleHosts[0]);

    expect(duplicated.tabs).toHaveLength(2);
    expect(duplicated.activeTabId).toBe(duplicated.tabs[1]?.id);
    expect(duplicated.tabs[1]?.title).toBe(`${sampleHosts[0].label} (2)`);
  });

  it("splits and removes panes inside a tab", () => {
    const opened = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      sampleHosts[0]
    );
    const tabId = opened.tabs[0]!.id;

    const split = splitSessionPane(opened, tabId, sampleHosts[0]);
    expect(split.tabs[0]?.paneIds).toHaveLength(2);

    const secondPaneId = split.tabs[0]!.paneIds[1]!;
    const afterRemoval = removeSessionPane(split, tabId, secondPaneId);
    expect(afterRemoval.tabs[0]?.paneIds).toHaveLength(1);
  });

  it("updates connection state and closes tabs", () => {
    const opened = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      sampleHosts[1]
    );
    const paneId = opened.tabs[0]!.paneIds[0]!;

    const connected = updatePaneConnectionState(opened, paneId, "connected");
    expect(connected.panes[paneId]?.connectionState).toBe("connected");
    expect(connected.panes[paneId]?.reconnectOnRestore).toBe(true);

    const horizontal = setTabSplitDirection(connected, connected.tabs[0]!.id, "horizontal");
    expect(horizontal.tabs[0]?.splitDirection).toBe("horizontal");

    const closed = closeSessionTab(horizontal, horizontal.tabs[0]!.id);
    expect(closed.tabs).toHaveLength(0);
    expect(Object.keys(closed.panes)).toHaveLength(0);
  });

  it("cycles through open tabs in both directions", () => {
    const initial = {
      tabs: [],
      panes: {},
      activeTabId: undefined,
      lastRestoredAt: undefined,
    };

    const first = openSessionWorkspace(initial, sampleHosts[0]);
    const second = duplicateSessionWorkspace(first, sampleHosts[1]);
    const third = duplicateSessionWorkspace(second, sampleHosts[2]);

    expect(third.activeTabId).toBe(third.tabs[2]?.id);

    const wrappedForward = cycleSessionTab(third, 1);
    expect(wrappedForward.activeTabId).toBe(third.tabs[0]?.id);

    const backward = cycleSessionTab(wrappedForward, -1);
    expect(backward.activeTabId).toBe(third.tabs[2]?.id);
  });

  it("preserves reconnect intent until the user explicitly clears it", () => {
    const opened = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      sampleHosts[1]
    );
    const paneId = opened.tabs[0]!.paneIds[0]!;

    const connected = updatePaneConnectionState(opened, paneId, "connected");
    const errored = updatePaneConnectionState(connected, paneId, "error");
    expect(errored.panes[paneId]?.reconnectOnRestore).toBe(true);

    const cleared = updatePaneReconnectPreference(errored, paneId, false);
    const disconnected = updatePaneConnectionState(cleared, paneId, "disconnected");
    expect(disconnected.panes[paneId]?.reconnectOnRestore).toBe(false);
  });

  it("stores and clears connection error when updating pane connection state (#501)", () => {
    const opened = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      sampleHosts[0]
    );
    const paneId = opened.tabs[0]!.paneIds[0]!;

    const errored = updatePaneConnectionState(opened, paneId, "error", "Connection timed out after 10000ms");
    expect(errored.panes[paneId]?.connectionState).toBe("error");
    expect(errored.panes[paneId]?.connectionError).toBe("Connection timed out after 10000ms");

    const reconnecting = updatePaneConnectionState(errored, paneId, "connecting");
    expect(reconnecting.panes[paneId]?.connectionState).toBe("connecting");
    expect(reconnecting.panes[paneId]?.connectionError).toBeUndefined();
  });

  it("#510: a disconnect keeps only the reason given with it", () => {
    const opened = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      sampleHosts[0]
    );
    const paneId = opened.tabs[0]!.paneIds[0]!;

    const errored = updatePaneConnectionState(opened, paneId, "error", "Connection timed out");
    const plainDisconnect = updatePaneConnectionState(errored, paneId, "disconnected");
    expect(plainDisconnect.panes[paneId]?.connectionError).toBeUndefined();

    const retrying = updatePaneConnectionState(
      opened,
      paneId,
      "disconnected",
      "SSH connection interrupted. Reconnecting in 2s."
    );
    expect(retrying.panes[paneId]?.connectionError).toBe(
      "SSH connection interrupted. Reconnecting in 2s."
    );
  });

  it("keeps reconnect intent when a restored pane is waiting on runtime secrets", () => {
    const opened = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      sampleHosts[1]
    );
    const paneId = opened.tabs[0]!.paneIds[0]!;

    const connected = updatePaneConnectionState(opened, paneId, "connected");
    const waiting = updatePaneConnectionState(connected, paneId, "pendingSecrets");

    expect(waiting.panes[paneId]?.connectionState).toBe("pendingSecrets");
    expect(waiting.panes[paneId]?.reconnectOnRestore).toBe(true);
    expect(formatSessionConnectionState("pendingSecrets")).toBe("needs secrets");
  });

  it("queues and consumes pane commands", () => {
    const opened = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      sampleHosts[0]
    );
    const paneId = opened.tabs[0]!.paneIds[0]!;

    const queued = queuePaneCommand(opened, paneId, "uptime", "Check uptime");
    expect(queued.panes[paneId]?.queuedCommands).toHaveLength(1);
    expect(queued.panes[paneId]?.queuedCommands[0]?.command).toBe("uptime");

    const consumed = consumePaneCommand(queued, paneId, queued.panes[paneId]!.queuedCommands[0]!.id);
    expect(consumed.panes[paneId]?.queuedCommands).toHaveLength(0);
  });

  it("records executed pane commands in persisted history", () => {
    const opened = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      sampleHosts[0]
    );
    const paneId = opened.tabs[0]!.paneIds[0]!;

    const recorded = recordPaneCommandHistory(
      {
        ...opened,
        commandHistory: [],
      },
      paneId,
      "uptime",
      "queued"
    );

    expect(recorded.commandHistory).toHaveLength(1);
    expect(recorded.commandHistory[0]).toMatchObject({
      paneId,
      hostId: sampleHosts[0].id,
      transport: "ssh",
      command: "uptime",
      source: "queued",
    });
  });

  it("appends sanitized output previews to recorded history entries", () => {
    const opened = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      sampleHosts[0]
    );
    const paneId = opened.tabs[0]!.paneIds[0]!;
    const recorded = recordPaneCommandHistory(
      {
        ...opened,
        commandHistory: [],
      },
      paneId,
      "uptime",
      "queued"
    );
    const entryId = recorded.commandHistory[0]!.id;

    const updated = setPaneCommandHistoryOutput(
      recorded,
      entryId,
      "\u001b[32mload average: 1.00\r\nusers: 2\u001b[0m"
    );
    const persisted = sanitizePersistedCommandHistory(updated.commandHistory, updated.panes);

    expect(updated.commandHistory[0]?.outputPreview).toBe("load average: 1.00\nusers: 2");
    expect(updated.commandHistory[0]?.outputUpdatedAt).toBeDefined();
    expect(persisted[0]?.outputPreview).toBe("load average: 1.00\nusers: 2");
  });

  it("redacts persisted output previews when a pane opts out", () => {
    const opened = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      sampleHosts[0]
    );
    const paneId = opened.tabs[0]!.paneIds[0]!;
    const recorded = recordPaneCommandHistory(
      {
        ...opened,
        commandHistory: [],
      },
      paneId,
      "uptime",
      "queued"
    );
    const entryId = recorded.commandHistory[0]!.id;
    const updated = setPaneCommandHistoryOutput(recorded, entryId, "load average: 1.00");
    const optedOut = updatePanePreviewPersistence(updated, paneId, false);
    const persisted = sanitizePersistedCommandHistory(optedOut.commandHistory, optedOut.panes);

    expect(persisted[0]).toMatchObject({
      paneId,
      hostId: sampleHosts[0].id,
      transport: "ssh",
      command: "uptime",
      source: "queued",
    });
    expect(persisted[0]?.outputPreview).toBeUndefined();
    expect(persisted[0]?.outputUpdatedAt).toBeUndefined();
  });

  it("keeps opted-out command history redacted after the pane is removed", () => {
    const opened = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      sampleHosts[0]
    );
    const tabId = opened.tabs[0]!.id;
    const paneId = opened.tabs[0]!.paneIds[0]!;
    const recorded = recordPaneCommandHistory(
      {
        ...opened,
        commandHistory: [],
      },
      paneId,
      "uptime",
      "queued"
    );
    const entryId = recorded.commandHistory[0]!.id;
    const updated = setPaneCommandHistoryOutput(recorded, entryId, "load average: 1.00");
    const optedOut = updatePanePreviewPersistence(updated, paneId, false);
    const closed = closeSessionTab(optedOut, tabId);
    const persisted = sanitizePersistedCommandHistory(
      optedOut.commandHistory,
      closed.panes
    );

    expect(closed.panes[paneId]).toBeUndefined();
    expect(persisted[0]).toMatchObject({
      paneId,
      persistOutputPreview: false,
    });
    expect(persisted[0]?.outputPreview).toBeUndefined();
    expect(persisted[0]?.outputUpdatedAt).toBeUndefined();
  });

  it("keeps opted-in command history previews after the pane is removed", () => {
    const opened = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      sampleHosts[0]
    );
    const tabId = opened.tabs[0]!.id;
    const paneId = opened.tabs[0]!.paneIds[0]!;
    const recorded = recordPaneCommandHistory(
      {
        ...opened,
        commandHistory: [],
      },
      paneId,
      "uptime",
      "queued"
    );
    const entryId = recorded.commandHistory[0]!.id;
    const updated = setPaneCommandHistoryOutput(recorded, entryId, "load average: 1.00");
    const closed = closeSessionTab(updated, tabId);
    const persisted = sanitizePersistedCommandHistory(updated.commandHistory, closed.panes);

    expect(closed.panes[paneId]).toBeUndefined();
    expect(persisted[0]).toMatchObject({
      paneId,
      persistOutputPreview: true,
      outputPreview: "load average: 1.00",
    });
    expect(persisted[0]?.outputUpdatedAt).toBeDefined();
  });

  it("maps protocol-aware panes to their executable transports", () => {
    const telnetHost = {
      ...sampleHosts[0],
      id: "telnet-host",
      label: "Legacy Telnet",
      protocol: "telnet" as const,
      username: "",
      port: 23,
      authMethod: "none" as const,
    };
    const serialHost = {
      ...sampleHosts[0],
      id: "serial-host",
      label: "Serial Console",
      protocol: "serial" as const,
      hostname: "/dev/cu.usbserial-1410",
      username: "",
      port: 115200,
      authMethod: "none" as const,
    };
    const moshHost = {
      ...sampleHosts[0],
      id: "mosh-host",
      label: "Ops Mosh",
      protocol: "mosh" as const,
      authMethod: "none" as const,
    };
    const sshHost = {
      ...sampleHosts[0],
      id: "ssh-host",
      label: "SSH without sign-in",
      protocol: "ssh" as const,
      authMethod: "none" as const,
    };

    const sshWorkspace = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      sshHost
    );
    const telnetWorkspace = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      telnetHost
    );
    const serialWorkspace = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      serialHost
    );
    const moshWorkspace = openSessionWorkspace(
      { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
      moshHost
    );

    expect(sshWorkspace.panes[sshWorkspace.tabs[0]!.paneIds[0]!]!.transport).toBe("ssh");
    expect(telnetWorkspace.panes[telnetWorkspace.tabs[0]!.paneIds[0]!]!.transport).toBe("telnet");
    expect(serialWorkspace.panes[serialWorkspace.tabs[0]!.paneIds[0]!]!.transport).toBe("serial");
    expect(moshWorkspace.panes[moshWorkspace.tabs[0]!.paneIds[0]!]!.transport).toBe("mosh");
  });

  describe("setTabSplitRatio (bonus parity)", () => {
    it("clamps the persisted ratio into [0.1, 0.9]", () => {
      const initial = openSessionWorkspace(
        { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
        sampleHosts[0]
      );
      const tabId = initial.tabs[0]!.id;

      const tooSmall = setTabSplitRatio(initial, tabId, -1);
      expect(tooSmall.tabs[0]!.splitRatio).toBe(0.1);

      const tooLarge = setTabSplitRatio(initial, tabId, 99);
      expect(tooLarge.tabs[0]!.splitRatio).toBe(0.9);

      const justRight = setTabSplitRatio(initial, tabId, 0.625);
      expect(justRight.tabs[0]!.splitRatio).toBe(0.625);
    });

    it("ignores non-finite inputs", () => {
      const initial = openSessionWorkspace(
        { tabs: [], panes: {}, activeTabId: undefined, lastRestoredAt: undefined },
        sampleHosts[0]
      );
      const tabId = initial.tabs[0]!.id;
      const next = setTabSplitRatio(initial, tabId, Number.NaN);
      // No-op — same reference back, splitRatio still undefined.
      expect(next).toBe(initial);
      expect(next.tabs[0]!.splitRatio).toBeUndefined();
    });
  });

  describe("reorderSessionTabs (bonus parity)", () => {
    function buildWorkspace() {
      let workspace: SessionWorkspaceState = {
        tabs: [],
        panes: {},
        activeTabId: undefined,
        lastRestoredAt: undefined,
      };
      for (const host of sampleHosts.slice(0, 3)) {
        workspace = openSessionWorkspace(workspace, host);
      }
      return workspace;
    }

    it("moves a tab from one index to another", () => {
      const workspace = buildWorkspace();
      const originalOrder = workspace.tabs.map((tab) => tab.id);
      const moved = reorderSessionTabs(workspace, 0, 2);
      const newOrder = moved.tabs.map((tab) => tab.id);
      expect(newOrder).toEqual([originalOrder[1]!, originalOrder[2]!, originalOrder[0]!]);
    });

    it("is a no-op when the indices are equal", () => {
      const workspace = buildWorkspace();
      expect(reorderSessionTabs(workspace, 1, 1)).toBe(workspace);
    });

    it("is a no-op when an index is out of range", () => {
      const workspace = buildWorkspace();
      expect(reorderSessionTabs(workspace, -1, 0)).toBe(workspace);
      expect(reorderSessionTabs(workspace, 0, workspace.tabs.length)).toBe(workspace);
    });
  });
});

describe("closeBackendSessionsForPanes", () => {
  beforeEach(() => {
    vi.mocked(closeSession).mockClear();
  });

  it("closes the backend session for each pane that has one, skipping those without", () => {
    const panes: Record<string, SessionPane> = {
      p1: { backendSessionId: "sess-1" } as SessionPane,
      p2: { backendSessionId: undefined } as SessionPane,
      p3: { backendSessionId: "sess-3" } as SessionPane,
    };
    closeBackendSessionsForPanes(panes, ["p1", "p2", "p3"]);
    expect(closeSession).toHaveBeenCalledWith("sess-1");
    expect(closeSession).toHaveBeenCalledWith("sess-3");
    expect(closeSession).toHaveBeenCalledTimes(2);
  });

  it("does not throw when a pane is missing or the backend close rejects", () => {
    vi.mocked(closeSession).mockRejectedValueOnce(new Error("already gone"));
    const panes: Record<string, SessionPane> = {
      p1: { backendSessionId: "sess-1" } as SessionPane,
    };
    expect(() => closeBackendSessionsForPanes(panes, ["p1", "missing"])).not.toThrow();
    expect(closeSession).toHaveBeenCalledTimes(1);
  });
});
