// @vitest-environment happy-dom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendHostConnection } from "../../lib/backend-contract";
import { useConnectionSecretsStore } from "../../store/connection-secrets-store";
import { useHostsStore } from "../../store/hosts-store";
import { useKnownHostsStore } from "../../store/known-hosts-store";
import { useSessionsStore } from "../../store/sessions-store";
import type { HostRecord } from "../../types/host";
import type { KnownHostRecord } from "../../types/known-host";
import type { SessionPane, SessionTab } from "../../types/session";

const createBackendSession = vi.fn<(host: BackendHostConnection) => Promise<{ sessionId: string }>>(
  async () => ({ sessionId: "s-1" })
);

const closeSessionMock = vi.hoisted(() => ({
  close: vi.fn(async (sessionId: string) => {
    void sessionId;
  }),
}));

const secretMocks = vi.hoisted(() => ({
  ensure: vi.fn(async () => true),
}));

const openBackendSessionSocket = vi.fn();

vi.mock("../../lib/api", () => ({
  closeBackendSession: vi.fn(async () => undefined),
  createBackendSession: (host: BackendHostConnection) => createBackendSession(host),
  getProtocolRuntimeStatus: vi.fn(async () => ({ available: true, message: "ready" })),
  openBackendSessionSocket: (...args: unknown[]) => openBackendSessionSocket(...args),
  resizeBackendSession: vi.fn(async () => undefined),
}));
// happy-dom has no canvas; everything else below the pane is the real module.
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options = {};
    parser = { registerOscHandler: () => ({ dispose: () => undefined }) };
    attachCustomKeyEventHandler() {}
    clearSelection() {}
    dispose() {}
    loadAddon() {}
    onData() {
      return { dispose: () => undefined };
    }
    onSelectionChange() {
      return { dispose: () => undefined };
    }
    open() {}
    write() {}
    writeln() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    dispose() {}
    fit() {}
  },
}));
vi.mock("../../lib/runtime-secrets", () => ({
  canRestoreSessionWithoutPrompt: async () => true,
  ensureRuntimeSecrets: secretMocks.ensure,
}));
vi.mock("../../lib/backend-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/backend-runtime")>();
  return { ...actual, closeSession: (sessionId: string) => closeSessionMock.close(sessionId) };
});

import { SessionRestoreManager } from "./SessionRestoreManager";
import { MAX_RECONNECT_ATTEMPTS } from "./terminal-pane-native-session";
import { useTerminalPaneSession } from "./use-terminal-pane-session";

const now = "2026-11-07T00:00:00.000Z";

function host(overrides: Partial<HostRecord>): HostRecord {
  return {
    id: "h",
    label: "Host",
    hostname: "host.internal",
    port: 22,
    username: "ops",
    protocol: "ssh",
    authMethod: "password",
    privateKeyPath: "",
    hostKeyPolicy: "allowUnknown",
    agentForwarding: false,
    environment: {},
    group: "",
    tags: [],
    note: "",
    favorite: false,
    keyLabel: "",
    jumpHostId: undefined,
    sftpRoot: "/home",
    snippetCount: 0,
    forwardingCount: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as HostRecord;
}

function approval(hostname: string, publicKey: string): KnownHostRecord {
  return {
    id: `${hostname}:22:ssh-ed25519`,
    hostname,
    port: 22,
    algorithm: "ssh-ed25519",
    publicKey,
    fingerprint: "SHA256:test",
    trustedAt: now,
    updatedAt: now,
  };
}

function pane(id: string, hostId: string, restore: boolean): SessionPane {
  return {
    id,
    hostId,
    title: id,
    connectionState: "disconnected",
    transport: "ssh",
    queuedCommands: [],
    reconnectOnRestore: restore,
    persistOutputPreview: false,
    createdAt: now,
    updatedAt: now,
  };
}

function tab(id: string, paneId: string, hostId: string): SessionTab {
  return {
    id,
    title: id,
    hostId,
    paneIds: [paneId],
    activePaneId: paneId,
    splitDirection: "horizontal",
    createdAt: now,
    updatedAt: now,
  } as SessionTab;
}

describe("SessionRestoreManager (#489)", () => {
  afterEach(() => {
    cleanup();
    createBackendSession.mockClear();
    secretMocks.ensure.mockClear();
  });

  it("does not prompt when a restored pane waiting for credentials is active", async () => {
    useHostsStore.setState({ hosts: [host({ id: "waiting" })] });
    useSessionsStore.setState({
      tabs: [tab("active", "p-waiting", "waiting")],
      panes: {
        "p-waiting": { ...pane("p-waiting", "waiting", true), connectionState: "pendingSecrets" },
      },
      activeTabId: "active",
    });
    render(<SessionRestoreManager />);
    // Flush the restore effect's asynchronous work. Native approval must be
    // reached only from the existing explicit Resume button in TerminalPane.
    await Promise.resolve();
    expect(secretMocks.ensure).not.toHaveBeenCalled();
    expect(createBackendSession).not.toHaveBeenCalled();
    expect(useSessionsStore.getState().panes["p-waiting"].connectionState).toBe("pendingSecrets");
  });

  it("restores a session through a jump host with each hop's own approved key", async () => {
    useHostsStore.setState({
      hosts: [
        host({ id: "jump", label: "Jump", hostname: "jump.internal" }),
        host({ id: "target", label: "Target", hostname: "target.internal", jumpHostId: "jump" }),
      ],
    });
    useConnectionSecretsStore.getState().setHostSecrets("jump", { password: "j", passphrase: "" });
    useConnectionSecretsStore.getState().setHostSecrets("target", { password: "t", passphrase: "" });
    useKnownHostsStore.setState({
      knownHosts: [
        approval("target.internal", "AAAATARGETAPPROVED"),
        approval("jump.internal", "AAAAJUMPAPPROVED"),
      ],
    });
    useSessionsStore.setState({
      tabs: [tab("active", "p-active", "jump"), tab("background", "p-restore", "target")],
      panes: {
        "p-active": pane("p-active", "jump", false),
        "p-restore": pane("p-restore", "target", true),
      },
      activeTabId: "active",
    });

    render(<SessionRestoreManager />);

    await waitFor(() => expect(createBackendSession).toHaveBeenCalledTimes(1));
    const connection = createBackendSession.mock.calls[0]?.[0];
    expect(connection?.knownHostPublicKey).toBe("AAAATARGETAPPROVED");
    // Before #489 the jump hop got no approval here, so a re-approved jump
    // host fell back to its stale pin on restore.
    expect(connection?.jumpHost?.hostname).toBe("jump.internal");
    expect(connection?.jumpHost?.knownHostPublicKey).toBe("AAAAJUMPAPPROVED");
  });
});

describe("SessionRestoreManager (close during restore)", () => {
  afterEach(() => {
    cleanup();
    closeSessionMock.close.mockClear();
  });

  it("closes the backend session when its tab is closed mid-connect", async () => {
    let resolveConnect!: (value: { sessionId: string }) => void;
    const pendingConnect = new Promise<{ sessionId: string }>((resolve) => {
      resolveConnect = resolve;
    });
    createBackendSession.mockImplementationOnce(() => pendingConnect);

    useHostsStore.setState({ hosts: [host({ id: "h" })] });
    useSessionsStore.setState({
      tabs: [tab("tab-active", "p-active", "h"), tab("tab-bg", "p-bg", "h")],
      panes: {
        "p-active": pane("p-active", "h", false),
        "p-bg": pane("p-bg", "h", true),
      },
      activeTabId: "tab-active",
    });

    render(<SessionRestoreManager />);

    await waitFor(() => expect(createBackendSession).toHaveBeenCalledTimes(1));
    // Connect still in flight: the pane has no backendSessionId yet, so
    // closing the tab has nothing to reap.

    act(() => {
      useSessionsStore.getState().closeTab("tab-bg");
    });

    await act(async () => {
      resolveConnect({ sessionId: "s-1" });
      await pendingConnect;
    });
    await act(async () => {
      await Promise.resolve();
    });

    // The pane is gone; the in-flight backend session must be closed instead
    // of leaking on the remote host.
    expect(closeSessionMock.close).toHaveBeenCalledWith("s-1");
    expect(useSessionsStore.getState().panes["p-bg"]).toBeUndefined();
  });
});

/** The session behind one opened terminal, without the pane's own controls. */
function OpenedPane({ paneId, paneHost }: { paneId: string; paneHost: HostRecord }) {
  const opened = useSessionsStore((state) => state.panes[paneId]);
  const { containerRef } = useTerminalPaneSession({
    host: paneHost,
    pane: opened,
    resolvedTerminalPalette: {} as never,
    terminalFontStack: "monospace",
    terminalFontSize: 13,
    visible: false,
    onPasteRequest: () => undefined,
    onLinkRequest: () => undefined,
    commandJumpsRef: { current: null },
  });
  return <div ref={containerRef} />;
}

describe("a dropped session in an opened tab (#684)", () => {
  afterEach(() => {
    cleanup();
    createBackendSession.mockReset();
    createBackendSession.mockResolvedValue({ sessionId: "s-1" });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Drops a connected session whose host then stays away; counts the retries. */
  async function countRetries(activeTabId: "dropped" | "other") {
    // Only the retry timers: React's act finishes on a real setImmediate.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        disconnect() {}
        observe() {}
        unobserve() {}
      }
    );
    const listeners = new Map<string, (event: { data?: string }) => void>();
    openBackendSessionSocket.mockResolvedValue({
      readyState: 1,
      addEventListener: (type: string, listener: (event: { data?: string }) => void) =>
        listeners.set(type, listener),
      close: () => undefined,
      sendInput: () => undefined,
    });
    createBackendSession.mockReset();
    createBackendSession.mockResolvedValueOnce({ sessionId: "s-1" });
    createBackendSession.mockRejectedValue(new Error("connect ECONNREFUSED"));

    const droppedHost = host({ id: "dropped-host" });
    useHostsStore.setState({ hosts: [droppedHost] });
    useSessionsStore.setState({
      tabs: [tab("dropped", "p-dropped", droppedHost.id), tab("other", "p-other", "none")],
      panes: {
        "p-dropped": { ...pane("p-dropped", droppedHost.id, false), connectionState: "connecting" },
        "p-other": pane("p-other", "none", false),
      },
      activeTabId: "dropped",
    });
    render(
      <>
        <SessionRestoreManager />
        <OpenedPane paneId="p-dropped" paneHost={droppedHost} />
      </>
    );
    // React applies updates at the end of each act, so time moves in steps.
    const advance = async (seconds: number) => {
      for (let step = 0; step < seconds * 2; step += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500);
        });
      }
    };
    await advance(1);
    await act(async () => {
      listeners.get("message")?.({ data: JSON.stringify({ type: "status", state: "connected" }) });
      useSessionsStore.setState({ activeTabId });
    });
    expect(useSessionsStore.getState().panes["p-dropped"].connectionState).toBe("connected");
    expect(createBackendSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      listeners.get("close")?.({});
    });
    await advance(120);
    return {
      retries: createBackendSession.mock.calls.length - 1,
      pane: useSessionsStore.getState().panes["p-dropped"],
    };
  }

  it.each(["dropped", "other"] as const)(
    "stops after the same number of automatic tries with the %s tab in front",
    async (activeTabId) => {
      const { retries, pane: dropped } = await countRetries(activeTabId);
      expect(retries).toBe(MAX_RECONNECT_ATTEMPTS);
      expect(dropped.connectionState).toBe("disconnected");
      expect(dropped.connectionError).toContain(`Giving up after ${MAX_RECONNECT_ATTEMPTS} attempts`);
    }
  );
});
