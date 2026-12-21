import { beforeEach, describe, expect, it, vi } from "vitest";
import { useGroupSettingsStore } from "../../store/group-settings-store";
import { useHostsStore } from "../../store/hosts-store";
import { useIdentitiesStore } from "../../store/identities-store";
import { useKnownHostsStore } from "../../store/known-hosts-store";
import { sampleIdentities } from "../../types/identity";
import type { HostRecord } from "../../types/host";
import { ensureRuntimeSecrets } from "../../lib/runtime-secrets";
import { createTerminalPaneNativeSessionController } from "./terminal-pane-native-session";

const g = globalThis as unknown as Record<string, unknown>;
g.window = g;
g.WebSocket = { OPEN: 1 };
// The persisted host and key stores write here when a test seeds them.
g.localStorage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };

const createBackendSession = vi.fn();
const getProtocolRuntimeStatus = vi.fn();
const openBackendSessionSocket = vi.fn();

vi.mock("../../lib/api", () => ({
  closeBackendSession: vi.fn(),
  createBackendSession: (...args: unknown[]) => createBackendSession(...args),
  getProtocolRuntimeStatus: (...args: unknown[]) => getProtocolRuntimeStatus(...args),
  openBackendSessionSocket: (...args: unknown[]) => openBackendSessionSocket(...args),
}));

vi.mock("../../lib/runtime-secrets", () => ({
  canRestoreSessionWithoutPrompt: vi.fn(async () => true),
  ensureRuntimeSecrets: vi.fn(async () => true),
}));

function ref<T>(current: T) {
  return { current };
}

class FakeSocket {
  readyState = 1;
  listeners = new Map<string, Array<(event: { data?: string }) => void>>();
  addEventListener(type: string, listener: (event: { data?: string }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close = vi.fn();
  sendInput = vi.fn();
  dispatch(type: string, event: { data?: string } = {}) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

type ControllerOptions = Parameters<typeof createTerminalPaneNativeSessionController>[0];

function makeController(setPaneState = vi.fn(), overrides: Partial<ControllerOptions> = {}) {
  const socketRef = ref<FakeSocket | null>(null);
  return createTerminalPaneNativeSessionController({
    activeHistoryEntryIdRef: ref<string | undefined>(undefined),
    agentForwarding: false,
    appendCommandOutput: vi.fn(),
    authMethod: "none",
    backendSessionIdRef: ref<string | undefined>(undefined),
    connectedOnceRef: ref(false),
    connectingRef: ref(false),
    connectionStateRef: ref("connecting"),
    hostname: "example.internal",
    hostKeyPolicy: "allowUnknown",
    id: "host-1",
    intentionalDisconnectRef: ref(false),
    isDisposed: () => false,
    label: "Example",
    onSessionConnected: vi.fn(),
    pane: {
      id: "pane-1",
      hostId: "host-1",
      title: "Example",
      connectionState: "connecting",
      transport: "ssh",
      queuedCommands: [],
      reconnectOnRestore: false,
      persistOutputPreview: true,
      createdAt: "now",
      updatedAt: "now",
    },
    pendingSecretsNoticeShownRef: ref(false),
    port: 22,
    privateKeyPath: "",
    protocol: "ssh",
    protocolLabel: "SSH",
    readLatestHost: () => ({}) as never,
    reconnectAttemptRef: ref(0),
    reconnectOnRestoreRef: ref(false),
    reconnectTimeoutRef: ref<number | null>(null),
    runtimeStatusRef: ref({ available: true, message: "ready" }),
    setPaneBackendSession: vi.fn(),
    setPaneReconnectOnRestore: vi.fn(),
    setPaneState,
    setPaneTransport: vi.fn(),
    setPendingSecretsState: vi.fn(),
    setRuntimeStatusMessage: vi.fn(),
    sftpRoot: "/home",
    socketRef: socketRef as never,
    stableEnvironment: {},
    terminal: { write: vi.fn(), writeln: vi.fn() },
    transportRef: ref("mock"),
    unsupportedTransport: false,
    useMockTransport: false,
    username: "ops",
    ...overrides,
  });
}

describe("createTerminalPaneNativeSessionController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    createBackendSession.mockReset();
    getProtocolRuntimeStatus.mockResolvedValue({ available: true, message: "ready" });
    openBackendSessionSocket.mockReset();
  });

  it("carries the host's group into the connection", async () => {
    // The group's settings hang off the group, so a connection built without
    // it silently loses the group's user name, bastion, environment and SFTP
    // root — on every fresh session.
    useGroupSettingsStore
      .getState()
      .setGroupSettings("Acme / Production", {
        username: "ops-from-group",
        sftpRoot: "/srv/app",
        environment: { REGION: "eu-west-1" },
      });
    createBackendSession.mockResolvedValueOnce({ sessionId: "session-1" });
    openBackendSessionSocket.mockResolvedValue(new FakeSocket());

    const controller = makeController(vi.fn(), {
      readLatestHost: () =>
        ({
          id: "host-1",
          group: "Acme / Production",
          jumpHostId: undefined,
        }) as never,
      sftpRoot: "",
      username: "",
    });

    await controller.connectNativeSession();

    const connection = createBackendSession.mock.calls[0]?.[0] as
      | { username?: string; sftpRoot?: string; environment?: Record<string, string> }
      | undefined;
    expect(connection?.username).toBe("ops-from-group");
    expect(connection?.sftpRoot).toBe("/srv/app");
    expect(connection?.environment).toEqual({ REGION: "eu-west-1" });

    useGroupSettingsStore.getState().clearGroupSettings("Acme / Production");
  });

  it("uses the bound identity's username and auth method when connecting", async () => {
    const originalIdentities = useIdentitiesStore.getState().identities;
    const identity = {
      ...sampleIdentities[0]!,
      id: "identity-live",
      username: "identity-user",
      authMethod: "password" as const,
      privateKeyPath: "",
    };
    useIdentitiesStore.setState({ identities: [identity] });
    createBackendSession.mockResolvedValueOnce({ sessionId: "session-1" });
    openBackendSessionSocket.mockResolvedValue(new FakeSocket());

    try {
      const controller = makeController(vi.fn(), {
        authMethod: "none",
        readLatestHost: () =>
          ({
            id: "host-1",
            group: "",
            identityId: identity.id,
            jumpHostId: undefined,
          }) as never,
        username: "legacy-user",
      });

      await controller.connectNativeSession();

      expect(ensureRuntimeSecrets).toHaveBeenCalledTimes(1);
      const connection = createBackendSession.mock.calls[0]?.[0] as
        | { authMethod?: string; username?: string }
        | undefined;
      expect(connection?.username).toBe("identity-user");
      expect(connection?.authMethod).toBe("password");
    } finally {
      useIdentitiesStore.setState({ identities: originalIdentities });
    }
  });

  it("launches only the fixed Sandbox target and requires a manual restart after exit", async () => {
    const setPaneState = vi.fn();
    const socket = new FakeSocket();
    createBackendSession.mockResolvedValue({ sessionId: "sandbox-session" });
    openBackendSessionSocket.mockResolvedValue(socket);
    const controller = makeController(setPaneState, {
      id: "sandbox-cursor-login",
      protocol: "localShell",
      stableEnvironment: { OSS_LANE_TEST: "1" },
      runtimeStatusRef: ref(null),
    });

    await Promise.all([
      controller.connectNativeSession(),
      controller.connectNativeSession({ announce: true }),
    ]);
    expect(createBackendSession).toHaveBeenCalledTimes(1);
    expect(createBackendSession).toHaveBeenCalledWith({
      agentForwarding: false,
      authMethod: "none",
      hostname: "",
      password: "",
      passphrase: "",
      port: 0,
      privateKeyPath: "",
      protocol: "sandbox-cursor-login",
      username: "",
    });
    socket.dispatch("message", {
      data: JSON.stringify({ type: "status", state: "connected" }),
    });
    socket.dispatch("close");
    expect(setPaneState).toHaveBeenLastCalledWith("pane-1", "disconnected");
    await vi.runAllTimersAsync();
    expect(createBackendSession).toHaveBeenCalledTimes(1);
    await controller.connectNativeSession({ automatic: true });
    expect(createBackendSession).toHaveBeenCalledTimes(1);
    await controller.connectNativeSession({ announce: true });
    expect(createBackendSession).toHaveBeenCalledTimes(2);
  });

  it("stamps the host connected only after the transport reports connected", async () => {
    const { sampleHosts } = await import("../../types/host");
    const seeded = { ...sampleHosts[0]!, id: "host-1", lastConnectedAt: undefined };
    useHostsStore.setState({ hosts: [seeded] });
    createBackendSession.mockResolvedValueOnce({ sessionId: "session-1" });
    const socket = new FakeSocket();
    openBackendSessionSocket.mockResolvedValue(socket);
    const controller = makeController();

    await controller.connectNativeSession();
    expect(
      useHostsStore.getState().hosts.find((entry) => entry.id === "host-1")?.lastConnectedAt
    ).toBeUndefined();

    socket.dispatch("message", {
      data: JSON.stringify({ type: "status", state: "connected" }),
    });
    expect(
      useHostsStore.getState().hosts.find((entry) => entry.id === "host-1")?.lastConnectedAt
    ).toBeTruthy();
  });

  it("schedules a reconnect end to end when a connected socket closes", async () => {
    const sockets: FakeSocket[] = [];
    createBackendSession
      .mockResolvedValueOnce({ sessionId: "session-1" })
      .mockResolvedValueOnce({ sessionId: "session-2" });
    openBackendSessionSocket.mockImplementation(async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    const setPaneState = vi.fn();
    const controller = makeController(setPaneState);

    await controller.connectNativeSession();
    sockets[0]!.dispatch("message", {
      data: JSON.stringify({ type: "status", state: "connected" }),
    });
    sockets[0]!.dispatch("close");
    // #510: the retry notice reaches pane state, where it is announced.
    expect(setPaneState).toHaveBeenCalledWith(
      "pane-1",
      "disconnected",
      "SSH connection interrupted. Reconnecting in 2s."
    );
    await vi.advanceTimersByTimeAsync(1_500);

    expect(openBackendSessionSocket).toHaveBeenCalledTimes(2);
    expect(openBackendSessionSocket).toHaveBeenLastCalledWith("session-2");
  });

  it("#510: keeps the retry notice when the backend's disconnected status follows its error", async () => {
    createBackendSession.mockResolvedValueOnce({ sessionId: "session-1" });
    const socket = new FakeSocket();
    openBackendSessionSocket.mockResolvedValue(socket);
    const setPaneState = vi.fn();
    const controller = makeController(setPaneState);

    await controller.connectNativeSession();
    socket.dispatch("message", { data: JSON.stringify({ type: "status", state: "connected" }) });
    socket.dispatch("message", {
      data: JSON.stringify({ type: "error", message: "SSH connection reset." }),
    });
    socket.dispatch("message", {
      data: JSON.stringify({ type: "status", state: "disconnected" }),
    });

    expect(setPaneState).toHaveBeenLastCalledWith(
      "pane-1",
      "disconnected",
      "SSH connection reset. Reconnecting in 2s."
    );
  });

  it("#510: keeps a first attempt's error and reason through the statuses that follow it", async () => {
    createBackendSession.mockResolvedValueOnce({ sessionId: "session-1" });
    const socket = new FakeSocket();
    openBackendSessionSocket.mockResolvedValue(socket);
    const setPaneState = vi.fn();
    const controller = makeController(setPaneState);

    await controller.connectNativeSession();
    socket.dispatch("message", {
      data: JSON.stringify({ type: "error", message: "Jump host refused the connection." }),
    });
    socket.dispatch("message", { data: JSON.stringify({ type: "status", state: "error" }) });
    socket.dispatch("message", {
      data: JSON.stringify({ type: "status", state: "disconnected" }),
    });

    expect(setPaneState).toHaveBeenLastCalledWith(
      "pane-1",
      "error",
      "Jump host refused the connection."
    );
  });

  it("does not retry a refused sign-in the backend reported with a code", async () => {
    // The backend's failure message is fixed text, so the category cannot be
    // read from it — it travels as a code beside the message. A refused
    // sign-in must not be retried: the same credentials will be refused
    // again, and repeated failed logins can lock the account.
    //
    // The session had connected first, so the retry policy WOULD retry it if
    // the failure were not recognised as a refused sign-in. Without the code
    // the failure reads as unknown — and unknown IS retried.
    createBackendSession.mockResolvedValue({ sessionId: "session-1" });
    const socket = new FakeSocket();
    openBackendSessionSocket.mockResolvedValue(socket);
    const setPaneState = vi.fn();
    const controller = makeController(setPaneState);

    await controller.connectNativeSession();
    socket.dispatch("message", {
      data: JSON.stringify({ type: "status", state: "connected" }),
    });
    socket.dispatch("message", {
      data: JSON.stringify({
        type: "error",
        message: "gateway.internal:22 refused the sign-in. Check the username.",
        code: "auth_failed",
      }),
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(openBackendSessionSocket).toHaveBeenCalledTimes(1);
    expect(setPaneState).toHaveBeenLastCalledWith(
      "pane-1",
      "error",
      "gateway.internal:22 refused the sign-in. Check the username."
    );
  });

  it("retries a failure the backend reported with a retryable code", async () => {
    // The other side of the same rule: a host that could not be reached is
    // worth another attempt. This one guards against over-blocking — a code
    // the client does not know must not stop a retry that should happen.
    createBackendSession
      .mockResolvedValueOnce({ sessionId: "session-1" })
      .mockResolvedValueOnce({ sessionId: "session-2" });
    const socket = new FakeSocket();
    openBackendSessionSocket.mockResolvedValue(socket);
    const setPaneState = vi.fn();
    const controller = makeController(setPaneState);

    await controller.connectNativeSession();
    // A session that had connected is retried when it fails; a first attempt
    // that never connected is not, and the user is told why.
    socket.dispatch("message", {
      data: JSON.stringify({ type: "status", state: "connected" }),
    });
    socket.dispatch("message", {
      data: JSON.stringify({
        type: "error",
        message: "Could not reach gateway.internal:22. Check your network connection.",
        code: "network_unreachable",
      }),
    });

    await vi.advanceTimersByTimeAsync(2_000);
    expect(openBackendSessionSocket).toHaveBeenCalledTimes(2);
  });

  it("#510: a new attempt after an error applies its own statuses", async () => {
    const sockets: FakeSocket[] = [];
    createBackendSession
      .mockResolvedValueOnce({ sessionId: "session-1" })
      .mockResolvedValueOnce({ sessionId: "session-2" });
    openBackendSessionSocket.mockImplementation(async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    const setPaneState = vi.fn();
    const controller = makeController(setPaneState);

    await controller.connectNativeSession();
    sockets[0]!.dispatch("message", {
      data: JSON.stringify({ type: "error", message: "Refused." }),
    });
    sockets[0]!.readyState = 3;
    await controller.connectNativeSession();
    // No "connected" first: the guard must already see the new attempt.
    sockets[1]!.dispatch("message", {
      data: JSON.stringify({ type: "status", state: "disconnected" }),
    });

    expect(setPaneState).toHaveBeenLastCalledWith("pane-1", "disconnected");
  });

  it("#510: retries after the backend reports a failure and leaves its socket open", async () => {
    const sockets: FakeSocket[] = [];
    createBackendSession
      .mockResolvedValueOnce({ sessionId: "session-1" })
      .mockResolvedValueOnce({ sessionId: "session-2" });
    openBackendSessionSocket.mockImplementation(async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    const controller = makeController();

    await controller.connectNativeSession();
    sockets[0]!.dispatch("message", { data: JSON.stringify({ type: "status", state: "connected" }) });
    sockets[0]!.dispatch("message", {
      data: JSON.stringify({ type: "error", message: "SSH connection reset." }),
    });
    sockets[0]!.dispatch("message", {
      data: JSON.stringify({ type: "status", state: "disconnected" }),
    });
    await vi.advanceTimersByTimeAsync(1_500);

    expect(sockets[0]!.close).toHaveBeenCalled();
    expect(createBackendSession).toHaveBeenCalledTimes(2);
    // The ended socket's close event must not schedule a second retry.
    sockets[0]!.dispatch("close");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(createBackendSession).toHaveBeenCalledTimes(2);
  });

  it("#510: a late error from the socket the retry closed leaves the new session alone", async () => {
    const sockets: FakeSocket[] = [];
    createBackendSession
      .mockResolvedValueOnce({ sessionId: "session-1" })
      .mockResolvedValueOnce({ sessionId: "session-2" });
    openBackendSessionSocket.mockImplementation(async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    const setPaneBackendSession = vi.fn();
    const controller = makeController(vi.fn(), { setPaneBackendSession });

    await controller.connectNativeSession();
    sockets[0]!.dispatch("message", { data: JSON.stringify({ type: "status", state: "connected" }) });
    sockets[0]!.dispatch("message", {
      data: JSON.stringify({ type: "error", message: "SSH connection reset." }),
    });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(createBackendSession).toHaveBeenCalledTimes(2);
    setPaneBackendSession.mockClear();

    sockets[0]!.dispatch("error");
    sockets[0]!.dispatch("message", {
      data: JSON.stringify({ type: "status", state: "disconnected" }),
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(setPaneBackendSession).not.toHaveBeenCalled();
    expect(sockets[1]!.close).not.toHaveBeenCalled();
    expect(createBackendSession).toHaveBeenCalledTimes(2);
  });

  it("#510: does not retry when the backend reports a changed host key", async () => {
    createBackendSession.mockResolvedValueOnce({ sessionId: "session-1" });
    const socket = new FakeSocket();
    openBackendSessionSocket.mockResolvedValue(socket);
    const setPaneState = vi.fn();
    const controller = makeController(setPaneState);

    await controller.connectNativeSession();
    socket.dispatch("message", { data: JSON.stringify({ type: "status", state: "connected" }) });
    const refusal =
      "Host key verification failed for target.internal:22: the presented host key does not match the one first seen for this host.";
    socket.dispatch("message", { data: JSON.stringify({ type: "error", message: refusal }) });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(createBackendSession).toHaveBeenCalledTimes(1);
    expect(setPaneState).toHaveBeenLastCalledWith("pane-1", "error", refusal);
  });

  it("#510: a changed host key stays refused when its socket then errors and closes", async () => {
    createBackendSession.mockResolvedValueOnce({ sessionId: "session-1" });
    const socket = new FakeSocket();
    openBackendSessionSocket.mockResolvedValue(socket);
    const setPaneState = vi.fn();
    const controller = makeController(setPaneState);

    await controller.connectNativeSession();
    socket.dispatch("message", { data: JSON.stringify({ type: "status", state: "connected" }) });
    const refusal = "Host key verification failed for target.internal:22: the presented host key does not match.";
    socket.dispatch("message", { data: JSON.stringify({ type: "error", message: refusal }) });
    socket.dispatch("error");
    socket.dispatch("close");
    await vi.advanceTimersByTimeAsync(10_000);

    expect(createBackendSession).toHaveBeenCalledTimes(1);
    expect(setPaneState).toHaveBeenLastCalledWith("pane-1", "error", refusal);
  });

  it("a refused login is not retried, and Reconnect still starts a new session", async () => {
    const sockets: FakeSocket[] = [];
    createBackendSession
      .mockResolvedValueOnce({ sessionId: "session-1" })
      .mockResolvedValueOnce({ sessionId: "session-2" });
    openBackendSessionSocket.mockImplementation(async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    const setPaneState = vi.fn();
    const controller = makeController(setPaneState);

    await controller.connectNativeSession();
    sockets[0]!.dispatch("message", { data: JSON.stringify({ type: "status", state: "connected" }) });
    const refusal = "All configured authentication methods failed";
    sockets[0]!.dispatch("message", { data: JSON.stringify({ type: "error", message: refusal }) });
    await vi.advanceTimersByTimeAsync(10_000);

    // No automatic retry: retrying a refused login can lock the account.
    expect(createBackendSession).toHaveBeenCalledTimes(1);
    expect(setPaneState).toHaveBeenLastCalledWith("pane-1", "error", refusal);
    // The open socket was closed, so a manual Reconnect is not swallowed.
    expect(sockets[0]!.close).toHaveBeenCalled();
    await controller.connectNativeSession();
    expect(createBackendSession).toHaveBeenCalledTimes(2);
  });

  it("#510: a restored session refused for a changed host key does not reconnect on close", async () => {
    createBackendSession.mockResolvedValueOnce({ sessionId: "session-2" });
    const socket = new FakeSocket();
    openBackendSessionSocket.mockResolvedValue(socket);
    const setPaneState = vi.fn();
    // A pane reattaching to a session the restore manager already created.
    const controller = makeController(setPaneState, {
      authMethod: "password",
      backendSessionIdRef: ref<string | undefined>("session-1"),
      reconnectOnRestoreRef: ref(true),
    });

    await controller.connectNativeSession();
    const refusal = "Host key verification failed for target.internal:22: the presented host key does not match.";
    socket.dispatch("message", { data: JSON.stringify({ type: "error", message: refusal }) });
    socket.dispatch("close");
    await vi.advanceTimersByTimeAsync(10_000);

    expect(createBackendSession).not.toHaveBeenCalled();
    expect(setPaneState).toHaveBeenLastCalledWith("pane-1", "error", refusal);
  });

  it("#510: a retry whose session cannot be created schedules the next retry", async () => {
    const sockets: FakeSocket[] = [];
    createBackendSession
      .mockResolvedValueOnce({ sessionId: "session-1" })
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED"))
      .mockResolvedValueOnce({ sessionId: "session-3" });
    openBackendSessionSocket.mockImplementation(async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    const setPaneState = vi.fn();
    const controller = makeController(setPaneState);

    await controller.connectNativeSession();
    sockets[0]!.dispatch("message", { data: JSON.stringify({ type: "status", state: "connected" }) });
    sockets[0]!.dispatch("close");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(createBackendSession).toHaveBeenCalledTimes(2);
    // The failed retry is announced and the next one is on its way.
    expect(setPaneState).toHaveBeenLastCalledWith(
      "pane-1",
      "disconnected",
      expect.stringContaining("Reconnecting in")
    );
    await vi.advanceTimersByTimeAsync(8_000);
    expect(createBackendSession).toHaveBeenCalledTimes(3);
  });

  async function giveUpScenario() {
    const sockets: FakeSocket[] = [];
    createBackendSession
      .mockResolvedValueOnce({ sessionId: "session-1" })
      .mockRejectedValue(new Error("connect ECONNREFUSED"));
    openBackendSessionSocket.mockImplementation(async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    const setPaneState = vi.fn();
    const reconnectAttemptRef = ref(0);
    const reconnectTimeoutRef = ref<number | null>(null);
    const connectingRef = ref(false);
    const writeln = vi.fn();
    const controller = makeController(setPaneState, {
      reconnectAttemptRef,
      reconnectTimeoutRef,
      connectingRef,
      terminal: { write: vi.fn(), writeln },
    });
    await controller.connectNativeSession();
    sockets[0]!.dispatch("message", { data: JSON.stringify({ type: "status", state: "connected" }) });
    sockets[0]!.dispatch("close");
    await vi.advanceTimersByTimeAsync(60_000);
    return { controller, sockets, setPaneState, reconnectAttemptRef, reconnectTimeoutRef, connectingRef, writeln };
  }

  it("#513: gives up after five automatic attempts and leaves a final notice", async () => {
    const { setPaneState, reconnectTimeoutRef, connectingRef, writeln } = await giveUpScenario();
    // One first connect plus five automatic retries, and no more.
    expect(createBackendSession).toHaveBeenCalledTimes(6);
    expect(setPaneState).toHaveBeenLastCalledWith(
      "pane-1",
      "disconnected",
      expect.stringContaining("Giving up after 5 attempts")
    );
    expect(setPaneState.mock.lastCall?.[2]).toContain("Connection refused");
    expect(reconnectTimeoutRef.current).toBeNull();
    expect(connectingRef.current).toBe(false);
    expect(writeln).toHaveBeenLastCalledWith(expect.stringContaining("Giving up after 5 attempts"));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(createBackendSession).toHaveBeenCalledTimes(6);
  });

  it("#513: late statuses and socket events do not undo the give-up notice", async () => {
    const { sockets, setPaneState, reconnectTimeoutRef } = await giveUpScenario();
    const calls = setPaneState.mock.calls.length;
    const last = sockets[0]!;
    last.dispatch("message", { data: JSON.stringify({ type: "status", state: "disconnected" }) });
    last.dispatch("error");
    last.dispatch("close");
    expect(setPaneState.mock.calls.length).toBe(calls);
    expect(reconnectTimeoutRef.current).toBeNull();
  });

  it("#513: Retry starts a fresh run of attempts", async () => {
    const { controller, reconnectAttemptRef } = await giveUpScenario();
    expect(reconnectAttemptRef.current).toBe(5);
    await controller.connectNativeSession({ announce: true });
    expect(createBackendSession).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(60_000);
    // The failed retry scheduled automatic attempts again: 5 more.
    expect(createBackendSession).toHaveBeenCalledTimes(12);
  });

  it("resets the attempt counter and sizes a reconnected session once", async () => {
    const sockets: FakeSocket[] = [];
    createBackendSession
      .mockResolvedValueOnce({ sessionId: "session-1" })
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED"))
      .mockResolvedValueOnce({ sessionId: "session-3" });
    openBackendSessionSocket.mockImplementation(async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    const reconnectAttemptRef = ref(0);
    const onSessionConnected = vi.fn();
    const controller = makeController(vi.fn(), { reconnectAttemptRef, onSessionConnected });
    await controller.connectNativeSession();
    sockets[0]!.dispatch("message", { data: JSON.stringify({ type: "status", state: "connected" }) });
    sockets[0]!.dispatch("close");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(reconnectAttemptRef.current).toBe(2);
    await vi.advanceTimersByTimeAsync(8_000);
    sockets[1]!.dispatch("message", { data: JSON.stringify({ type: "status", state: "connected" }) });
    sockets[1]!.dispatch("message", { data: JSON.stringify({ type: "status", state: "connected" }) });
    expect(reconnectAttemptRef.current).toBe(0);
    expect(onSessionConnected.mock.calls).toEqual([["session-1"], ["session-3"]]);
  });

  it("#513: Retry works when the give-up came from an error frame on an open socket", async () => {
    const sockets: FakeSocket[] = [];
    createBackendSession
      .mockResolvedValueOnce({ sessionId: "session-1" })
      .mockResolvedValueOnce({ sessionId: "session-2" });
    openBackendSessionSocket.mockImplementation(async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    const reconnectAttemptRef = ref(0);
    const controller = makeController(vi.fn(), {
      reconnectAttemptRef,
      reconnectOnRestoreRef: ref(true),
    });
    await controller.connectNativeSession();
    reconnectAttemptRef.current = 5;
    sockets[0]!.dispatch("message", {
      data: JSON.stringify({ type: "error", message: "SSH connection reset." }),
    });
    expect(sockets[0]!.close).toHaveBeenCalled();
    await controller.connectNativeSession({ announce: true });
    expect(createBackendSession).toHaveBeenCalledTimes(2);
  });

  it("#513: an automatic connect after giving up does nothing; only the user restarts", async () => {
    const { controller, setPaneState } = await giveUpScenario();
    const calls = createBackendSession.mock.calls.length;
    const stateCalls = setPaneState.mock.calls.length;
    await controller.connectNativeSession({ announce: true, automatic: true });
    expect(createBackendSession).toHaveBeenCalledTimes(calls);
    expect(setPaneState.mock.calls.length).toBe(stateCalls);
  });

  it("#510: keeps the retry notice through an error status and then a disconnected status", async () => {
    createBackendSession.mockResolvedValueOnce({ sessionId: "session-1" });
    const socket = new FakeSocket();
    openBackendSessionSocket.mockResolvedValue(socket);
    const setPaneState = vi.fn();
    const controller = makeController(setPaneState);

    await controller.connectNativeSession();
    socket.dispatch("message", { data: JSON.stringify({ type: "status", state: "connected" }) });
    socket.dispatch("message", {
      data: JSON.stringify({ type: "error", message: "Jump host closed the channel." }),
    });
    socket.dispatch("message", { data: JSON.stringify({ type: "status", state: "error" }) });
    socket.dispatch("message", {
      data: JSON.stringify({ type: "status", state: "disconnected" }),
    });

    expect(setPaneState).toHaveBeenLastCalledWith(
      "pane-1",
      "disconnected",
      "Jump host closed the channel. Reconnecting in 2s."
    );
  });

  it("#510: an error carries its real reason into pane state", async () => {
    const sockets: FakeSocket[] = [];
    createBackendSession.mockResolvedValueOnce({ sessionId: "session-1" });
    openBackendSessionSocket.mockImplementation(async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });

    const setPaneState = vi.fn();
    const controller = createTerminalPaneNativeSessionController({
      activeHistoryEntryIdRef: ref<string | undefined>(undefined),
      agentForwarding: false,
      appendCommandOutput: vi.fn(),
      authMethod: "none",
      backendSessionIdRef: ref<string | undefined>(undefined),
      connectedOnceRef: ref(false),
      connectingRef: ref(false),
      connectionStateRef: ref("connecting"),
      hostname: "example.internal",
      hostKeyPolicy: "allowUnknown",
      id: "host-1",
      intentionalDisconnectRef: ref(false),
      isDisposed: () => false,
      label: "Example",
      onSessionConnected: vi.fn(),
      pane: {
        id: "pane-1",
        hostId: "host-1",
        title: "Example",
        connectionState: "connecting",
        transport: "ssh",
        queuedCommands: [],
        reconnectOnRestore: false,
        persistOutputPreview: true,
        createdAt: "now",
        updatedAt: "now",
      },
      pendingSecretsNoticeShownRef: ref(false),
      port: 22,
      privateKeyPath: "",
      protocol: "ssh",
      protocolLabel: "SSH",
      readLatestHost: () => ({}) as never,
      reconnectAttemptRef: ref(0),
      reconnectOnRestoreRef: ref(false),
      reconnectTimeoutRef: ref<number | null>(null),
      runtimeStatusRef: ref({ available: true, message: "ready" }),
      setPaneBackendSession: vi.fn(),
      setPaneReconnectOnRestore: vi.fn(),
      setPaneState,
      setPaneTransport: vi.fn(),
      setPendingSecretsState: vi.fn(),
      setRuntimeStatusMessage: vi.fn(),
      sftpRoot: "/home",
      socketRef: ref<FakeSocket | null>(null) as never,
      stableEnvironment: {},
      terminal: { write: vi.fn(), writeln: vi.fn() },
      transportRef: ref("mock"),
      unsupportedTransport: false,
      useMockTransport: false,
      username: "ops",
    });

    await controller.connectNativeSession();
    sockets[0]!.dispatch("error");

    expect(setPaneState).toHaveBeenCalledWith("pane-1", "error", "SSH session transport failed.");
  });

  it("opens a new session through the configured jump host with each hop's saved key", async () => {
    useHostsStore.setState({
      hosts: [
        {
          id: "jump",
          label: "Jump",
          hostname: "jump.internal",
          port: 22,
          username: "ops",
          protocol: "ssh",
          authMethod: "password",
          privateKeyPath: "",
          hostKeyPolicy: "allowUnknown",
          agentForwarding: false,
          environment: {},
        } as unknown as HostRecord,
      ],
    });
    useKnownHostsStore.setState({
      knownHosts: [
        {
          id: "example.internal:22:ssh-ed25519",
          hostname: "example.internal",
          port: 22,
          algorithm: "ssh-ed25519",
          publicKey: "AAAATARGET",
          fingerprint: "SHA256:target",
          trustedAt: "now",
          updatedAt: "now",
        },
        {
          id: "jump.internal:22:ssh-ed25519",
          hostname: "jump.internal",
          port: 22,
          algorithm: "ssh-ed25519",
          publicKey: "AAAAJUMP",
          fingerprint: "SHA256:jump",
          trustedAt: "now",
          updatedAt: "now",
        },
      ],
    });
    createBackendSession.mockResolvedValueOnce({ sessionId: "session-1" });
    openBackendSessionSocket.mockResolvedValue(new FakeSocket());
    const controller = makeController(vi.fn(), {
      readLatestHost: () => ({ jumpHostId: "jump" }) as HostRecord,
    });

    await controller.connectNativeSession();

    const connection = createBackendSession.mock.calls[0]?.[0];
    expect(connection?.knownHostPublicKey).toBe("AAAATARGET");
    // Before this fix a new session left out the jump host entirely.
    expect(connection?.jumpHost?.hostname).toBe("jump.internal");
    expect(connection?.jumpHost?.knownHostPublicKey).toBe("AAAAJUMP");
  });
});
