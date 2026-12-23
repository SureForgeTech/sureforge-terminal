import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import { createMigratingLocalStorage } from "../lib/persistence";
import { conversationHostId, parseSandboxConversation } from "../lib/sandbox-conversations";
import { sandboxProtocol } from "../lib/sandbox-targets";
import type { HostRecord } from "../types/host";
import {
  createSessionPane,
  createSessionTab,
  type SessionCommandHistoryEntry,
  type SessionCommandHistorySource,
  type QueuedPaneCommand,
  type SessionConnectionState,
  type SessionPane,
  type SessionTransport,
  type SessionTab,
  type SessionWorkspaceState,
  type SplitDirection,
} from "../types/session";
import { closeSession } from "../lib/backend-runtime";
import { OutputRedactor } from "../lib/redact-secrets";
import { useAppStore } from "./app-store";

/**
 * Tear down the live backend session behind every pane in `paneIds` (best
 * effort — a failure must not block the store update). Closing a tab or pane
 * used to only drop store state, leaving the SSH session, remote login, and any
 * local ssh/mosh child running until app quit; this reaps them. See #142.
 */
export function closeBackendSessionsForPanes(
  panes: Record<string, SessionPane>,
  paneIds: readonly string[]
): void {
  for (const paneId of paneIds) {
    const backendSessionId = panes[paneId]?.backendSessionId;
    if (backendSessionId) {
      void closeSession(backendSessionId).catch(() => {
        // The session may already be gone; the store update proceeds regardless.
      });
    }
  }
}

const fallbackStorage: StateStorage = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
};

const SESSION_HISTORY_LIMIT = 200;
const SESSION_HISTORY_OUTPUT_LIMIT = 600;
const ANSI_ESCAPE_CHARACTER = String.fromCharCode(27);
const TERMINAL_BELL_CHARACTER = String.fromCharCode(7);
const ANSI_ESCAPE_SEQUENCE_REGEX = new RegExp(
  `${ANSI_ESCAPE_CHARACTER}\\[[0-9;?]*[ -/]*[@-~]`,
  "g"
);
const TERMINAL_BELL_REGEX = new RegExp(TERMINAL_BELL_CHARACTER, "g");

function limitCommandHistory(commandHistory: SessionCommandHistoryEntry[]) {
  return commandHistory.slice(0, SESSION_HISTORY_LIMIT);
}

// The redactor of each history entry, kept in memory only.
//
// The redaction has to see a command's output as a WHOLE: the terminal
// streams it in pieces, and a secret split across two pieces — "password="
// in one, the value in the next — is only a secret once the pieces are
// joined. The redactor holds the pieces until it can recognise the secret,
// and hands back the redacted preview of everything so far.
//
// The redactor never enters the store state, so what it holds cannot be
// persisted.
const outputRedactors = new Map<string, OutputRedactor>();

// How long the output of a command has to be quiet before it is treated as
// finished. A command that prints nothing more is over, and a value that
// was still open is masked the way the whole-text redaction masks it.
const OUTPUT_QUIET_MS = 1_500;

const outputFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Forget the timer that finishes the output of an entry. */
function cancelOutputFlush(entryId: string) {
  const timer = outputFlushTimers.get(entryId);
  if (timer !== undefined) {
    clearTimeout(timer);
    outputFlushTimers.delete(entryId);
  }
}

/**
 * Schedule the end of the output of an entry.
 *
 * The output of a command stops when the command is over, so a quiet period
 * is the signal that what was written is all there will be.
 */
function scheduleOutputFlush(entryId: string, flush: () => void) {
  cancelOutputFlush(entryId);
  const timer = setTimeout(() => {
    outputFlushTimers.delete(entryId);
    flush();
  }, OUTPUT_QUIET_MS);
  // The timer must not keep the process alive.
  const unref = (timer as unknown as { unref?: () => void }).unref;
  if (typeof unref === "function") {
    unref.call(timer);
  }
  outputFlushTimers.set(entryId, timer);
}

/**
 * Finish the output of the commands of a pane.
 *
 * A value that was still open when the command's output ended is masked the
 * way the whole-text redaction masks it, so that what is kept is the same
 * as if the output had arrived in one piece.
 */
function finishPaneOutput(
  state: SessionWorkspaceState & { commandHistory: SessionCommandHistoryEntry[] },
  paneIds: string[]
): SessionWorkspaceState & { commandHistory: SessionCommandHistoryEntry[] } {
  let finished = state;
  for (const entry of finished.commandHistory) {
    if (!paneIds.includes(entry.paneId)) {
      continue;
    }
    const redactor = outputRedactors.get(entry.id);
    if (!redactor) {
      continue;
    }
    finished = setPaneCommandHistoryOutput(finished, entry.id, redactor.flush());
  }
  return finished;
}

/**
 * Forget the redactor of entries the history no longer holds.
 *
 * The redactors are keyed by history entry, so an entry the history drops
 * would otherwise leave its output behind for the rest of the session.
 */
function forgetDroppedCommandOutput(commandHistory: SessionCommandHistoryEntry[]) {
  const held = new Set(commandHistory.map((entry) => entry.id));
  for (const entryId of outputRedactors.keys()) {
    if (!held.has(entryId)) {
      outputRedactors.delete(entryId);
      cancelOutputFlush(entryId);
    }
  }
}

function normalizePersistedPane(pane: SessionPane): SessionPane {
  return {
    ...pane,
    persistOutputPreview: !sandboxProtocol(pane.hostId) && (pane.persistOutputPreview ?? true),
  };
}

function resolvePersistOutputPreview(
  entry: SessionCommandHistoryEntry,
  panes: Record<string, SessionPane>
) {
  const pane = panes[entry.paneId];
  return pane
    ? normalizePersistedPane(pane).persistOutputPreview
    : entry.persistOutputPreview ?? false;
}

function sanitizePersistedWorkspace(
  workspace: Pick<SessionWorkspaceState, "tabs" | "panes" | "activeTabId" | "lastRestoredAt">
) {
  return {
    ...workspace,
    tabs: workspace.tabs.map((tab) => {
      if (!tab.sandboxConversation) return tab;
      const sandboxConversation = parseSandboxConversation(tab.sandboxConversation);
      // A tab may only resume the conversation its own ID names.
      return sandboxConversation && conversationHostId(sandboxConversation.sessionId) === tab.hostId
        ? { ...tab, sandboxConversation }
        : { ...tab, sandboxConversation: undefined };
    }),
    panes: Object.fromEntries(
      Object.entries(workspace.panes).map(([paneId, pane]) => {
        const normalizedPane = normalizePersistedPane(pane);

        return [
          paneId,
          {
            ...normalizedPane,
            backendSessionId: undefined,
            connectionState: "disconnected" as const,
            // #510: a reason belongs to the live state it came with; a pane
            // reset to disconnected must not carry an old one.
            connectionError: undefined,
            queuedCommands: [],
            reconnectOnRestore:
              !sandboxProtocol(pane.hostId) &&
              (normalizedPane.connectionState === "connected" || normalizedPane.reconnectOnRestore),
          },
        ];
      })
    ),
  };
}

export function sanitizePersistedCommandHistory(
  commandHistory: SessionCommandHistoryEntry[],
  panes: Record<string, SessionPane>
) {
  return limitCommandHistory(commandHistory.filter((entry) => !sandboxProtocol(entry.hostId))).map<SessionCommandHistoryEntry>((entry) => {
    const persistOutputPreview = resolvePersistOutputPreview(entry, panes);
    if (persistOutputPreview) {
      return {
        ...entry,
        persistOutputPreview: true,
      };
    }

    return {
      ...entry,
      persistOutputPreview: false,
      outputPreview: undefined,
      outputUpdatedAt: undefined,
    };
  });
}

function normalizeCommandHistoryOutput(output: string) {
  return output
    .replace(ANSI_ESCAPE_SEQUENCE_REGEX, "")
    .replace(/\r/g, "")
    .replace(TERMINAL_BELL_REGEX, "")
    .trim();
}

function touchTab(tab: SessionTab, update?: Partial<SessionTab>): SessionTab {
  return {
    ...tab,
    ...update,
    updatedAt: new Date().toISOString(),
  };
}

function touchPane(pane: SessionPane, update?: Partial<SessionPane>): SessionPane {
  return {
    ...pane,
    ...update,
    updatedAt: new Date().toISOString(),
  };
}

function queueCommand(
  pane: SessionPane,
  command: string,
  label?: string
): SessionPane {
  const queuedCommand: QueuedPaneCommand = {
    id: crypto.randomUUID(),
    command,
    label,
    createdAt: new Date().toISOString(),
  };

  return touchPane(pane, {
    queuedCommands: [...pane.queuedCommands, queuedCommand],
  });
}

function buildDuplicateSessionTitle(tabs: SessionTab[], baseTitle: string) {
  const titleIndexes = tabs
    .map((tab) => getDuplicateTitleIndex(tab.title, baseTitle))
    .filter((index) => index !== undefined);

  if (!titleIndexes.length) {
    return baseTitle;
  }

  const nextIndex = Math.max(...titleIndexes) + 1;

  return `${baseTitle} (${nextIndex})`;
}

function getDuplicateTitleIndex(title: string, baseTitle: string): number | undefined {
  if (title === baseTitle) {
    return 1;
  }

  const suffixPrefix = `${baseTitle} (`;
  if (!title.startsWith(suffixPrefix) || !title.endsWith(")")) {
    return undefined;
  }

  const suffix = title.slice(suffixPrefix.length, -1);
  if (!/^\d+$/.test(suffix)) {
    return undefined;
  }

  const index = Number.parseInt(suffix, 10);
  return Number.isSafeInteger(index) && index > 0 ? index : undefined;
}

export function openSessionWorkspace(
  state: SessionWorkspaceState,
  host: HostRecord
): SessionWorkspaceState {
  const existingTab = state.tabs.find((tab) => tab.hostId === host.id);

  if (existingTab) {
    return {
      ...state,
      activeTabId: existingTab.id,
      tabs: state.tabs.map((tab) =>
        tab.id === existingTab.id ? touchTab(tab, { activePaneId: tab.activePaneId }) : tab
      ),
    };
  }

  const pane = createSessionPane(host);
  const tab = createSessionTab(host, pane);

  return {
    tabs: [...state.tabs, tab],
    panes: {
      ...state.panes,
      [pane.id]: pane,
    },
    activeTabId: tab.id,
    lastRestoredAt: new Date().toISOString(),
  };
}

export function duplicateSessionWorkspace(
  state: SessionWorkspaceState,
  host: HostRecord,
  baseTitle = host.label
): SessionWorkspaceState {
  const title = buildDuplicateSessionTitle(state.tabs, baseTitle);
  const pane = createSessionPane(host, title);
  const tab = createSessionTab(host, pane, title);

  return {
    tabs: [...state.tabs, tab],
    panes: {
      ...state.panes,
      [pane.id]: pane,
    },
    activeTabId: tab.id,
    lastRestoredAt: new Date().toISOString(),
  };
}

export function closeSessionTab(state: SessionWorkspaceState, tabId: string): SessionWorkspaceState {
  const tab = state.tabs.find((entry) => entry.id === tabId);
  if (!tab) {
    return state;
  }

  const nextTabs = state.tabs.filter((entry) => entry.id !== tabId);
  const nextPanes = { ...state.panes };

  tab.paneIds.forEach((paneId) => {
    delete nextPanes[paneId];
  });

  return {
    ...state,
    tabs: nextTabs,
    panes: nextPanes,
    activeTabId:
      state.activeTabId === tabId ? nextTabs[nextTabs.length - 1]?.id : state.activeTabId,
  };
}

export function splitSessionPane(
  state: SessionWorkspaceState,
  tabId: string,
  host: HostRecord
): SessionWorkspaceState {
  const tab = state.tabs.find((entry) => entry.id === tabId);
  if (!tab) {
    return state;
  }

  const pane = createSessionPane(host);
  const nextTab = touchTab(tab, {
    paneIds: [...tab.paneIds, pane.id],
    activePaneId: pane.id,
  });

  return {
    ...state,
    tabs: state.tabs.map((entry) => (entry.id === tabId ? nextTab : entry)),
    panes: {
      ...state.panes,
      [pane.id]: pane,
    },
    activeTabId: tabId,
  };
}

export function removeSessionPane(
  state: SessionWorkspaceState,
  tabId: string,
  paneId: string
): SessionWorkspaceState {
  const tab = state.tabs.find((entry) => entry.id === tabId);
  if (!tab) {
    return state;
  }

  if (tab.paneIds.length <= 1) {
    return closeSessionTab(state, tabId);
  }

  const nextPaneIds = tab.paneIds.filter((entry) => entry !== paneId);
  const nextTab = touchTab(tab, {
    paneIds: nextPaneIds,
    activePaneId: tab.activePaneId === paneId ? nextPaneIds[0] : tab.activePaneId,
  });
  const nextPanes = { ...state.panes };
  delete nextPanes[paneId];

  return {
    ...state,
    tabs: state.tabs.map((entry) => (entry.id === tabId ? nextTab : entry)),
    panes: nextPanes,
  };
}

export function updatePaneConnectionState(
  state: SessionWorkspaceState,
  paneId: string,
  connectionState: SessionConnectionState,
  connectionError?: string
): SessionWorkspaceState {
  const pane = state.panes[paneId];
  if (!pane) {
    return state;
  }

  return {
    ...state,
    panes: {
      ...state.panes,
      [paneId]: touchPane(pane, {
        connectionState,
        // #510: an error keeps its reason until the state changes. A
        // disconnect keeps only a reason given with it (an automatic
        // reconnect's notice), so the pane can announce it.
        connectionError:
          connectionState === "error"
            ? (connectionError ?? pane.connectionError)
            : connectionState === "disconnected"
              ? connectionError
              : undefined,
        reconnectOnRestore: !sandboxProtocol(pane.hostId) &&
          (connectionState === "connected" || pane.reconnectOnRestore),
      }),
    },
  };
}

export function updatePaneReconnectPreference(
  state: SessionWorkspaceState,
  paneId: string,
  reconnectOnRestore: boolean
): SessionWorkspaceState {
  const pane = state.panes[paneId];
  if (!pane) {
    return state;
  }

  return {
    ...state,
    panes: {
      ...state.panes,
      [paneId]: touchPane(pane, { reconnectOnRestore: !sandboxProtocol(pane.hostId) && reconnectOnRestore }),
    },
  };
}

export function updatePanePreviewPersistence<
  T extends SessionWorkspaceState & { commandHistory?: SessionCommandHistoryEntry[] },
>(
  state: T,
  paneId: string,
  persistOutputPreview: boolean
): T;
export function updatePanePreviewPersistence<
  T extends SessionWorkspaceState & { commandHistory?: SessionCommandHistoryEntry[] },
>(
  state: T,
  paneId: string,
  persistOutputPreview: boolean
): T {
  const pane = state.panes[paneId];
  if (!pane || sandboxProtocol(pane.hostId)) {
    return state;
  }

  const nextCommandHistory = Array.isArray(state.commandHistory)
    ? state.commandHistory.map((entry) =>
        entry.paneId === paneId ? { ...entry, persistOutputPreview } : entry
      )
    : undefined;

  return {
    ...state,
    panes: {
      ...state.panes,
      [paneId]: touchPane(pane, { persistOutputPreview }),
    },
    ...(nextCommandHistory ? { commandHistory: nextCommandHistory } : {}),
  } as T;
}

export function updatePaneTransport(
  state: SessionWorkspaceState,
  paneId: string,
  transport: SessionTransport
): SessionWorkspaceState {
  const pane = state.panes[paneId];
  if (!pane) {
    return state;
  }

  return {
    ...state,
    panes: {
      ...state.panes,
      [paneId]: touchPane(pane, { transport }),
    },
  };
}

export function updatePaneBackendSession(
  state: SessionWorkspaceState,
  paneId: string,
  backendSessionId?: string
): SessionWorkspaceState {
  const pane = state.panes[paneId];
  if (!pane) {
    return state;
  }

  return {
    ...state,
    panes: {
      ...state.panes,
      [paneId]: touchPane(pane, { backendSessionId }),
    },
  };
}

export function queuePaneCommand(
  state: SessionWorkspaceState,
  paneId: string,
  command: string,
  label?: string
): SessionWorkspaceState {
  const pane = state.panes[paneId];
  if (!pane || sandboxProtocol(pane.hostId)) {
    return state;
  }

  return {
    ...state,
    panes: {
      ...state.panes,
      [paneId]: queueCommand(pane, command, label),
    },
  };
}

export function consumePaneCommand(
  state: SessionWorkspaceState,
  paneId: string,
  commandId: string
): SessionWorkspaceState {
  const pane = state.panes[paneId];
  if (!pane) {
    return state;
  }

  return {
    ...state,
    panes: {
      ...state.panes,
      [paneId]: touchPane(pane, {
        queuedCommands: pane.queuedCommands.filter((command) => command.id !== commandId),
      }),
    },
  };
}

export function setActiveSessionTab(state: SessionWorkspaceState, tabId: string): SessionWorkspaceState {
  if (!state.tabs.some((tab) => tab.id === tabId)) {
    return state;
  }

  return {
    ...state,
    activeTabId: tabId,
  };
}

export function cycleSessionTab(
  state: SessionWorkspaceState,
  direction: 1 | -1 = 1
): SessionWorkspaceState {
  if (state.tabs.length <= 1) {
    return state;
  }

  const currentIndex = state.tabs.findIndex((tab) => tab.id === state.activeTabId);
  const startIndex = currentIndex >= 0 ? currentIndex : 0;
  const nextIndex = (startIndex + direction + state.tabs.length) % state.tabs.length;

  return {
    ...state,
    activeTabId: state.tabs[nextIndex]?.id ?? state.activeTabId,
  };
}

export function setActiveSessionPane(
  state: SessionWorkspaceState,
  tabId: string,
  paneId: string
): SessionWorkspaceState {
  return {
    ...state,
    tabs: state.tabs.map((tab) =>
      tab.id === tabId && tab.paneIds.includes(paneId)
        ? touchTab(tab, { activePaneId: paneId })
        : tab
    ),
  };
}

export function setTabSplitDirection(
  state: SessionWorkspaceState,
  tabId: string,
  splitDirection: SplitDirection
): SessionWorkspaceState {
  return {
    ...state,
    tabs: state.tabs.map((tab) =>
      tab.id === tabId ? touchTab(tab, { splitDirection }) : tab
    ),
  };
}

const MIN_SPLIT_RATIO = 0.1;
const MAX_SPLIT_RATIO = 0.9;

export function setTabSplitRatio(
  state: SessionWorkspaceState,
  tabId: string,
  ratio: number
): SessionWorkspaceState {
  // Clamp so a runaway drag never collapses a pane completely. Reject
  // non-finite inputs (NaN can sneak in from cancelled mouse-event math).
  if (!Number.isFinite(ratio)) {
    return state;
  }
  const clamped = Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio));
  return {
    ...state,
    tabs: state.tabs.map((tab) =>
      tab.id === tabId ? touchTab(tab, { splitRatio: clamped }) : tab
    ),
  };
}

export function reorderSessionTabs(
  state: SessionWorkspaceState,
  fromIndex: number,
  toIndex: number
): SessionWorkspaceState {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= state.tabs.length ||
    toIndex >= state.tabs.length
  ) {
    return state;
  }
  const next = [...state.tabs];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return { ...state, tabs: next };
}

export function recordPaneCommandHistory(
  state: SessionWorkspaceState & { commandHistory: SessionCommandHistoryEntry[] },
  paneId: string,
  command: string,
  source: SessionCommandHistorySource
) {
  const pane = state.panes[paneId];
  const trimmedCommand = command.trim();
  if (!pane || !trimmedCommand || sandboxProtocol(pane.hostId)) {
    return state;
  }

  const entry: SessionCommandHistoryEntry = {
    id: crypto.randomUUID(),
    paneId,
    hostId: pane.hostId,
    transport: pane.transport,
    command: trimmedCommand,
    source,
    persistOutputPreview: normalizePersistedPane(pane).persistOutputPreview,
    createdAt: new Date().toISOString(),
  };

  return {
    ...state,
    commandHistory: limitCommandHistory([entry, ...state.commandHistory]),
  };
}

/**
 * Set the output preview of a history entry.
 *
 * The preview is SET, not appended: the caller hands over the whole output
 * of the command, because the redaction has to see the whole output before
 * any of it can be kept. Appending a redacted piece at a time would let a
 * secret that straddles two pieces through — "password=" in one piece and
 * the value in the next is not a secret to either piece on its own.
 */
export function setPaneCommandHistoryOutput(
  state: SessionWorkspaceState & { commandHistory: SessionCommandHistoryEntry[] },
  entryId: string,
  output: string
) {
  const normalizedOutput = normalizeCommandHistoryOutput(output);
  if (!normalizedOutput) {
    return state;
  }

  const nextCommandHistory = state.commandHistory.map((entry) => {
    if (entry.id !== entryId) {
      return entry;
    }

    const outputPreview = normalizedOutput.slice(-SESSION_HISTORY_OUTPUT_LIMIT).trim();
    return {
      ...entry,
      outputPreview,
      outputUpdatedAt: new Date().toISOString(),
    };
  });

  return {
    ...state,
    commandHistory: nextCommandHistory,
  };
}

interface SessionsState extends SessionWorkspaceState {
  commandHistory: SessionCommandHistoryEntry[];
  openSession: (host: HostRecord) => string;
  duplicateSession: (host: HostRecord, baseTitle?: string) => string;
  selectTab: (tabId: string) => void;
  cycleTab: (direction?: 1 | -1) => void;
  closeTab: (tabId: string) => void;
  splitTab: (tabId: string, host: HostRecord) => void;
  closePane: (tabId: string, paneId: string) => void;
  closePanesForHost: (hostId: string) => void;
  selectPane: (tabId: string, paneId: string) => void;
  setPaneState: (
    paneId: string,
    connectionState: SessionConnectionState,
    connectionError?: string
  ) => void;
  setPaneReconnectOnRestore: (paneId: string, reconnectOnRestore: boolean) => void;
  setPanePersistOutputPreview: (paneId: string, persistOutputPreview: boolean) => void;
  setPaneTransport: (paneId: string, transport: SessionTransport) => void;
  setPaneBackendSession: (paneId: string, backendSessionId?: string) => void;
  queuePaneCommand: (paneId: string, command: string, label?: string) => void;
  consumePaneCommand: (paneId: string, commandId: string) => void;
  recordPaneCommand: (
    paneId: string,
    command: string,
    source?: SessionCommandHistorySource
  ) => string | undefined;
  appendCommandOutput: (entryId: string, output: string) => void;
  clearCommandHistory: () => void;
  queueCommandForHosts: (hosts: HostRecord[], command: string, label?: string) => string[];
  togglePaneConnection: (paneId: string) => void;
  setSplitDirection: (tabId: string, splitDirection: SplitDirection) => void;
  /**
   * Bonus parity round: persist a 0..1 ratio for the resizable splitter so
   * the user's drag survives a reload. Clamped to [0.1, 0.9] inside
   * setTabSplitRatio so a runaway drag never makes one pane invisible.
   */
  setSplitRatio: (tabId: string, ratio: number) => void;
  /**
   * Bonus parity round: drag-and-drop reorder for the tab strip. No-op when
   * the indices are equal or out of range so callers don't need to bounds-
   * check.
   */
  reorderTab: (fromIndex: number, toIndex: number) => void;
}

export const useSessionsStore = create<SessionsState>()(
  persist(
    (set, get) => ({
      tabs: [],
      panes: {},
      commandHistory: [],
      activeTabId: undefined,
      lastRestoredAt: undefined,
      openSession: (host) => {
        set((state) => openSessionWorkspace(state, host));
        const nextState = get();
        return nextState.activeTabId ?? "";
      },
      duplicateSession: (host, baseTitle) => {
        set((state) => duplicateSessionWorkspace(state, host, baseTitle));
        const nextState = get();
        return nextState.activeTabId ?? "";
      },
      selectTab: (tabId) => set((state) => setActiveSessionTab(state, tabId)),
      cycleTab: (direction = 1) => set((state) => cycleSessionTab(state, direction)),
      closeTab: (tabId) => {
        const { tabs, panes } = get();
        const tab = tabs.find((entry) => entry.id === tabId);
        if (tab) {
          closeBackendSessionsForPanes(panes, tab.paneIds);
        }
        set((state) => {
          // The tab is closing, so the output of its commands is over.
          const finished = tab ? finishPaneOutput(state, tab.paneIds) : state;
          return closeSessionTab(finished, tabId);
        });
      },
      splitTab: (tabId, host) => set((state) => splitSessionPane(state, tabId, host)),
      closePanesForHost: (hostId) => {
        const panesToClose = Object.values(get().panes).filter((p) => p.hostId === hostId);
        if (panesToClose.length === 0) return;
        
        const paneIds = panesToClose.map(p => p.id);
        closeBackendSessionsForPanes(get().panes, paneIds);
        
        set((state) => {
          // The panes are closing, so the output of their commands is over.
          let nextState = finishPaneOutput(state, paneIds);
          // Find tabs that contain these panes and remove the panes
          for (const tab of nextState.tabs) {
            const overlap = tab.paneIds.filter(id => paneIds.includes(id));
            if (overlap.length > 0) {
              if (overlap.length === tab.paneIds.length) {
                // All panes in tab are closed, close the tab
                nextState = { ...nextState, ...closeSessionTab(nextState, tab.id) };
              } else {
                // Remove specific panes from tab
                // (Currently the app doesn't have split pane UI fully fleshed out to handle partial closes easily without a helper, but let's just filter paneIds)
                const newPaneIds = tab.paneIds.filter(id => !paneIds.includes(id));
                nextState.tabs = nextState.tabs.map(t => t.id === tab.id ? { ...t, paneIds: newPaneIds, activePaneId: newPaneIds.includes(t.activePaneId) ? t.activePaneId : newPaneIds[0] } : t);
              }
            }
          }
          
          const newPanes = { ...nextState.panes };
          for (const id of paneIds) delete newPanes[id];
          nextState.panes = newPanes;
          return nextState;
        });
      },
      closePane: (tabId, paneId) => {
        closeBackendSessionsForPanes(get().panes, [paneId]);
        set((state) => {
          // The pane is closing, so the output of its commands is over.
          const finished = finishPaneOutput(state, [paneId]);
          return removeSessionPane(finished, tabId, paneId);
        });
      },
      selectPane: (tabId, paneId) => set((state) => setActiveSessionPane(state, tabId, paneId)),
      setPaneState: (paneId, connectionState, connectionError) =>
        set((state) => updatePaneConnectionState(state, paneId, connectionState, connectionError)),
      setPaneReconnectOnRestore: (paneId, reconnectOnRestore) =>
        set((state) => updatePaneReconnectPreference(state, paneId, reconnectOnRestore)),
      setPanePersistOutputPreview: (paneId, persistOutputPreview) =>
        set((state) => updatePanePreviewPersistence(state, paneId, persistOutputPreview)),
      setPaneTransport: (paneId, transport) =>
        set((state) => updatePaneTransport(state, paneId, transport)),
      setPaneBackendSession: (paneId, backendSessionId) =>
        set((state) => updatePaneBackendSession(state, paneId, backendSessionId)),
      queuePaneCommand: (paneId, command, label) =>
        set((state) => queuePaneCommand(state, paneId, command, label)),
      consumePaneCommand: (paneId, commandId) =>
        set((state) => consumePaneCommand(state, paneId, commandId)),
      recordPaneCommand: (paneId, command, source = "queued") => {
        const previousState = get();
        const nextState = recordPaneCommandHistory(previousState, paneId, command, source);
        if (nextState === previousState) return undefined;
        forgetDroppedCommandOutput(nextState.commandHistory);
        // The output of the previous command in THIS pane is finished, so a
        // value that was still open is masked the way the whole-text
        // redaction masks it. The commands in the other panes are still
        // running, and their output must not be finished by this one.
        let finished = nextState;
        for (const entry of finished.commandHistory) {
          if (entry.paneId !== paneId || entry.id === nextState.commandHistory[0]?.id) {
            continue;
          }
          const redactor = outputRedactors.get(entry.id);
          if (!redactor) {
            continue;
          }
          finished = setPaneCommandHistoryOutput(finished, entry.id, redactor.flush());
        }
        set(finished);
        return finished.commandHistory[0]?.id;
      },
      appendCommandOutput: (entryId, output) => {
        // The preview is persisted with the history, so a secret printed by a
        // command would sit in local storage until the history was cleared.
        // The command itself is NOT redacted: the history replays it into a
        // session, and a redacted command would run as something else.
        const redact = useAppStore.getState().redactCommandOutput;
        set((state) => {
          // The output arrives in pieces. The pieces are held by the
          // redactor until it can recognise a secret that straddles them,
          // and the preview is always the redacted form of everything seen
          // so far.
          const redactor = outputRedactors.get(entryId) ?? new OutputRedactor(redact);
          redactor.setRedactionEnabled(redact);
          outputRedactors.set(entryId, redactor);

          const next = setPaneCommandHistoryOutput(state, entryId, redactor.append(output));
          // The output of a command is over when it goes quiet, so a value
          // that was still open is masked the way the whole-text redaction
          // masks it.
          scheduleOutputFlush(entryId, () => {
            const current = get();
            const entry = current.commandHistory.find((candidate) => candidate.id === entryId);
            if (!entry) {
              return;
            }
            set(setPaneCommandHistoryOutput(current, entryId, redactor.flush()));
          });
          return next;
        });
      },
      clearCommandHistory: () => {
        outputRedactors.clear();
        set(() => ({ commandHistory: [] }));
      },
      queueCommandForHosts: (hosts, command, label) => {
        const paneIds: string[] = [];

        set((state) => {
          let nextState: SessionWorkspaceState = state;

          hosts.forEach((host) => {
            nextState = openSessionWorkspace(nextState, host);
            const nextTab = nextState.tabs.find((tab) => tab.hostId === host.id);
            if (!nextTab) {
              return;
            }

            paneIds.push(nextTab.activePaneId);
            nextState = queuePaneCommand(nextState, nextTab.activePaneId, command, label);
          });

          return nextState;
        });

        return paneIds;
      },
      togglePaneConnection: (paneId) =>
        set((state) => {
          const current = state.panes[paneId];
          if (!current) {
            return state;
          }

          const nextState =
            current.connectionState === "connected" ? "disconnected" : "connecting";
          return updatePaneConnectionState(state, paneId, nextState);
        }),
      setSplitDirection: (tabId, splitDirection) =>
        set((state) => setTabSplitDirection(state, tabId, splitDirection)),
      setSplitRatio: (tabId, ratio) =>
        set((state) => setTabSplitRatio(state, tabId, ratio)),
      reorderTab: (fromIndex, toIndex) =>
        set((state) => reorderSessionTabs(state, fromIndex, toIndex)),
    }),
    {
      name: "terminal-workspace-sessions",
      storage: createJSONStorage(() =>
        typeof window === "undefined" ? fallbackStorage : createMigratingLocalStorage()
      ),
      partialize: (state) => {
        const persistedWorkspace = sanitizePersistedWorkspace({
          tabs: state.tabs,
          panes: state.panes,
          activeTabId: state.activeTabId,
          lastRestoredAt: new Date().toISOString(),
        });

        return {
          ...persistedWorkspace,
          commandHistory: sanitizePersistedCommandHistory(
            state.commandHistory,
            persistedWorkspace.panes
          ),
        };
      },
      merge: (persistedState, currentState) => {
        if (persistedState === undefined) return currentState;
        const persistedWorkspace = sanitizePersistedWorkspace(
          persistedState as Pick<
            SessionWorkspaceState,
            "tabs" | "panes" | "activeTabId" | "lastRestoredAt"
          >
        );

        return {
          ...currentState,
          ...persistedWorkspace,
          commandHistory: sanitizePersistedCommandHistory(
            ((persistedState as { commandHistory?: SessionCommandHistoryEntry[] }).commandHistory ??
              currentState.commandHistory) as SessionCommandHistoryEntry[],
            persistedWorkspace.panes
          ),
        };
      },
    }
  )
);
