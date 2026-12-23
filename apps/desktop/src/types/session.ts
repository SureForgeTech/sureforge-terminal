import { sandboxProtocol } from "../lib/sandbox-targets";
import type { SandboxConversation } from "../lib/sandbox-conversations";
import type { HostRecord } from "./host";

export type SessionConnectionState =
  | "connecting"
  | "connected"
  | "disconnected"
  | "pendingSecrets"
  | "error";
export type SplitDirection = "vertical" | "horizontal";
export type SessionTransport = "localShell" | "mock" | "mosh" | "serial" | "ssh" | "telnet" | "unsupported";

export interface QueuedPaneCommand {
  id: string;
  command: string;
  label?: string;
  createdAt: string;
}

export type SessionCommandHistorySource = "queued";

export interface SessionCommandHistoryEntry {
  id: string;
  paneId: string;
  hostId: string;
  transport: SessionTransport;
  command: string;
  source: SessionCommandHistorySource;
  persistOutputPreview?: boolean;
  outputPreview?: string;
  outputUpdatedAt?: string;
  createdAt: string;
}

export interface SessionPane {
  id: string;
  hostId: string;
  title: string;
  connectionState: SessionConnectionState;
  connectionError?: string;
  transport: SessionTransport;
  backendSessionId?: string;
  queuedCommands: QueuedPaneCommand[];
  reconnectOnRestore: boolean;
  persistOutputPreview: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SessionTab {
  id: string;
  title: string;
  hostId: string;
  paneIds: string[];
  activePaneId: string;
  splitDirection: SplitDirection;
  /**
   * For 2-pane splits, the fraction (0..1) of the container occupied by the
   * first pane along the split axis. Default 0.5. Persisted per tab so a
   * relaunch preserves the user's drag. Bonus parity round.
   */
  splitRatio?: number;
  /** The exact Sandbox conversation this tab opens and resumes. */
  sandboxConversation?: SandboxConversation;
  createdAt: string;
  updatedAt: string;
}

export interface SessionWorkspaceState {
  tabs: SessionTab[];
  panes: Record<string, SessionPane>;
  activeTabId?: string;
  lastRestoredAt?: string;
}

export function createSessionPane(host: HostRecord, title = host.label): SessionPane {
  const now = new Date().toISOString();
  // The initial transport is the protocol's live transport. Demo mode and
  // incomplete saved records no longer turn an SSH pane into a mock session;
  // the runtime switches to mock only in an explicit demo workspace, and an
  // SSH host without a sign-in method reports a real configuration error.
  const transport =
    host.protocol === "localShell"
      ? "localShell"
      : host.protocol === "ssh"
        ? "ssh"
        : host.protocol === "telnet"
          ? "telnet"
          : host.protocol === "serial"
            ? "serial"
            : host.protocol === "mosh"
              ? "mosh"
              : "unsupported";

  return {
    id: crypto.randomUUID(),
    hostId: host.id,
    title,
    connectionState: "connecting",
    transport,
    queuedCommands: [],
    reconnectOnRestore: false,
    persistOutputPreview: !sandboxProtocol(host.id),
    createdAt: now,
    updatedAt: now,
  };
}

export function createSessionTab(
  host: HostRecord,
  pane = createSessionPane(host),
  title = pane.title
): SessionTab {
  const now = new Date().toISOString();

  return {
    id: crypto.randomUUID(),
    title,
    hostId: host.id,
    paneIds: [pane.id],
    activePaneId: pane.id,
    splitDirection: "vertical",
    ...(host.sandboxConversation ? { sandboxConversation: host.sandboxConversation } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export function formatSessionConnectionState(state: SessionConnectionState) {
  switch (state) {
    case "pendingSecrets":
      return "needs secrets";
    default:
      return state;
  }
}
