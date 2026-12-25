import { type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { type Terminal } from "@xterm/xterm";
import {
  closeBackendSession,
  createBackendSession,
  getProtocolRuntimeStatus,
  openBackendSessionSocket,
} from "../../lib/api";
import { parseSessionFrame } from "../../lib/backend-runtime";
import { sandboxProtocol } from "../../lib/sandbox-targets";
import { buildBackendConnection } from "../../lib/connections";
import { canRestoreSessionWithoutPrompt, ensureRuntimeSecrets } from "../../lib/runtime-secrets";
import { classifySshError } from "../../lib/ssh-error-classifier";
import { useHostsStore } from "../../store/hosts-store";
import { resolveEffectiveHostCredentials } from "../../lib/host-identity-resolver";
import { useKnownHostsStore } from "../../store/known-hosts-store";
import { type HostRecord } from "../../types/host";
import { type SessionConnectionState, type SessionPane, type SessionTransport } from "../../types/session";
import { shouldScheduleReconnect } from "./connect-failure-policy";
import { type RuntimeStatusMessage } from "./use-terminal-pane-runtime-status";
import { errorMessageFromUnknown } from "../../lib/error-message";

/** #513: automatic reconnect attempts before the pane gives up. */
export const MAX_RECONNECT_ATTEMPTS = 5;
const GIVE_UP_MARKER = "Giving up after";

/** #513: whether a pane's disconnected notice is the final "gave up" one. */
export function isReconnectGiveUpNotice(notice: string | undefined): boolean {
  return Boolean(notice && notice.includes(GIVE_UP_MARKER));
}

interface TerminalPaneNativeSessionOptions {
  activeHistoryEntryIdRef: MutableRefObject<string | undefined>;
  agentForwarding: HostRecord["agentForwarding"];
  appendCommandOutput: (historyEntryId: string, outputPreview: string) => void;
  authMethod: HostRecord["authMethod"];
  backendSessionIdRef: MutableRefObject<string | undefined>;
  connectedOnceRef: MutableRefObject<boolean>;
  connectingRef: MutableRefObject<boolean>;
  connectionStateRef: MutableRefObject<SessionConnectionState>;
  hostname: HostRecord["hostname"];
  hostKeyPolicy: HostRecord["hostKeyPolicy"];
  id: HostRecord["id"];
  intentionalDisconnectRef: MutableRefObject<boolean>;
  isDisposed: () => boolean;
  label: HostRecord["label"];
  onSessionConnected: (sessionId: string) => void;
  pane: SessionPane;
  pendingSecretsNoticeShownRef: MutableRefObject<boolean>;
  port: HostRecord["port"];
  privateKeyPath: HostRecord["privateKeyPath"];
  protocol: HostRecord["protocol"];
  protocolLabel: string;
  readLatestHost: () => HostRecord;
  reconnectAttemptRef: MutableRefObject<number>;
  reconnectOnRestoreRef: MutableRefObject<boolean>;
  reconnectTimeoutRef: MutableRefObject<number | null>;
  runtimeStatusRef: MutableRefObject<RuntimeStatusMessage | null>;
  setPaneBackendSession: (paneId: string, backendSessionId: string | undefined) => void;
  setPaneReconnectOnRestore: (paneId: string, reconnectOnRestore: boolean) => void;
  setPaneState: (paneId: string, connectionState: SessionConnectionState, connectionError?: string) => void;
  setPaneTransport: (paneId: string, transport: SessionTransport) => void;
  setPendingSecretsState: (announce?: boolean) => void;
  setRuntimeStatusMessage: Dispatch<SetStateAction<RuntimeStatusMessage | null>>;
  sftpRoot: HostRecord["sftpRoot"];
  socketRef: MutableRefObject<ReturnType<typeof openBackendSessionSocket> extends Promise<infer Socket> ? Socket | null : never>;
  stableEnvironment: HostRecord["environment"];
  terminal: Pick<Terminal, "write" | "writeln">;
  transportRef: MutableRefObject<SessionTransport>;
  unsupportedTransport: boolean;
  useMockTransport: boolean;
  username: HostRecord["username"];
}

export function createTerminalPaneNativeSessionController(options: TerminalPaneNativeSessionOptions) {
  const {
    activeHistoryEntryIdRef,
    agentForwarding,
    appendCommandOutput,
    authMethod,
    backendSessionIdRef,
    connectedOnceRef,
    connectingRef,
    connectionStateRef,
    hostname,
    hostKeyPolicy,
    id,
    intentionalDisconnectRef,
    isDisposed,
    label,
    onSessionConnected,
    pane,
    pendingSecretsNoticeShownRef,
    port,
    privateKeyPath,
    protocol,
    protocolLabel,
    readLatestHost,
    reconnectAttemptRef,
    reconnectOnRestoreRef,
    reconnectTimeoutRef,
    runtimeStatusRef,
    setPaneBackendSession,
    setPaneReconnectOnRestore,
    setPaneState,
    setPaneTransport,
    setPendingSecretsState,
    setRuntimeStatusMessage,
    sftpRoot,
    socketRef,
    stableEnvironment,
    terminal,
    transportRef,
    unsupportedTransport,
    useMockTransport,
    username,
  } = options;

  const sandbox = sandboxProtocol(id);

  const clearBackendSession = () => {
    if (isDisposed()) {
      return;
    }

    backendSessionIdRef.current = undefined;
    setPaneBackendSession(pane.id, undefined);
  };

  const clearReconnectTimer = () => {
    if (reconnectTimeoutRef.current == null) {
      return;
    }

    window.clearTimeout(reconnectTimeoutRef.current);
    reconnectTimeoutRef.current = null;
  };

  // #513: set once the automatic attempts ran out; cleared by the next
  // connect that the user starts (Retry / Reconnect).
  let gaveUp = false;

  const scheduleReconnect = (message?: string) => {
    if (
      sandbox ||
      isDisposed() ||
      intentionalDisconnectRef.current ||
      useMockTransport ||
      unsupportedTransport ||
      (!connectedOnceRef.current && !reconnectOnRestoreRef.current)
    ) {
      return;
    }
    if (reconnectTimeoutRef.current !== null || connectingRef.current || gaveUp) {
      return;
    }

    clearReconnectTimer();
    if (reconnectAttemptRef.current >= MAX_RECONNECT_ATTEMPTS) {
      // #513: stop retrying. The pane stays "disconnected" with the last
      // error and a final notice (shown with a Retry button and announced).
      gaveUp = true;
      // The browser backend leaves its socket open after a failed session; an
      // open socket would make Retry return without connecting. Close it the
      // way the retry timer does (its close handler ignores a replaced socket).
      const endedSocket = socketRef.current;
      if (endedSocket) {
        socketRef.current = null;
        endedSocket.close();
      }
      const giveUpNotice = `${message ?? `${protocolLabel} connection interrupted.`} ${GIVE_UP_MARKER} ${MAX_RECONNECT_ATTEMPTS} attempts. Select Retry to try again.`;
      connectionStateRef.current = "disconnected";
      setPaneState(pane.id, "disconnected", giveUpNotice);
      terminal.writeln(`\r\n${giveUpNotice}`);
      return;
    }
    reconnectAttemptRef.current += 1;
    const reconnectDelayMs = Math.min(
      8_000,
      reconnectAttemptRef.current <= 1 ? 1_500 : reconnectAttemptRef.current * 2_000
    );

    // #510: the reason and the retry go into pane state too, not only into the
    // terminal, so the pane's status announcement can say them.
    const reconnectNotice = `${message ?? `${protocolLabel} connection interrupted.`} Reconnecting in ${Math.ceil(reconnectDelayMs / 1000)}s.`;
    connectionStateRef.current = "disconnected";
    setPaneState(pane.id, "disconnected", reconnectNotice);
    terminal.writeln(`\r\n${reconnectNotice}..`);

    reconnectTimeoutRef.current = window.setTimeout(() => {
      reconnectTimeoutRef.current = null;
      // #510: the browser backend reports a failed session and leaves its
      // socket open. An open socket makes connectNativeSession return without
      // retrying, which left the "Reconnecting" notice up for good. The
      // session is over, so close the socket; its close handler ignores a
      // socket that is no longer the current one.
      const endedSocket = socketRef.current;
      if (endedSocket) {
        socketRef.current = null;
        endedSocket.close();
      }
      void connectNativeSession({
        announce: true,
        allowPendingSecrets: true,
        promptForSecrets: false,
        automatic: true,
      });
    }, reconnectDelayMs);
  };

  const connectNativeSession = async ({
    announce = false,
    allowPendingSecrets = false,
    promptForSecrets = true,
    automatic = false,
  }: {
    announce?: boolean;
    allowPendingSecrets?: boolean;
    promptForSecrets?: boolean;
    automatic?: boolean;
  } = {}) => {
    if (connectingRef.current || socketRef.current?.readyState === WebSocket.OPEN) {
      return;
    }

    if (isDisposed()) {
      return;
    }

    // #513: after giving up, only the user starts a new attempt. Automatic
    // callers (the retry timer, ensure-connected for a queued command) stay out.
    if (automatic && (sandbox || gaveUp)) {
      return;
    }

    intentionalDisconnectRef.current = false;
    clearReconnectTimer();
    if (!automatic) {
      // #513: a connect the user started gets a fresh run of attempts.
      gaveUp = false;
      reconnectAttemptRef.current = 0;
    }

    const runtimeStatus = sandbox
      ? { available: true, message: "Uses the installed oss-lane launcher." }
      : runtimeStatusRef.current ?? (await getProtocolRuntimeStatus(protocol));
    const nextRuntimeStatus = {
      available: runtimeStatus.available,
      installHint: runtimeStatus.installHint,
      message: runtimeStatus.message,
    };
    runtimeStatusRef.current = nextRuntimeStatus;
    setRuntimeStatusMessage(nextRuntimeStatus);
    if (!runtimeStatus.available) {
      connectionStateRef.current = "error";
      setPaneState(pane.id, "error", runtimeStatus.message);
      if (announce) {
        terminal.writeln(`\r\n${runtimeStatus.message}`);
        if (runtimeStatus.installHint) {
          terminal.writeln(runtimeStatus.installHint);
        }
      }
      return;
    }

    const requiresSecrets =
      (protocol === "ssh" || protocol === "mosh") &&
      resolveEffectiveHostCredentials(readLatestHost()).authMethod !== "none";
    const hasReusableBackendSession = Boolean(backendSessionIdRef.current);
    const canConnectWithoutPrompt =
      hasReusableBackendSession || !requiresSecrets || (await canRestoreSessionWithoutPrompt(readLatestHost()));

    if (!hasReusableBackendSession) {
      if (!promptForSecrets && !canConnectWithoutPrompt) {
        if (allowPendingSecrets) {
          setPendingSecretsState(announce || connectionStateRef.current !== "pendingSecrets");
        } else {
          connectionStateRef.current = "disconnected";
          setPaneState(pane.id, "disconnected");
        }
        return;
      }

      if (promptForSecrets && requiresSecrets) {
        const readyForConnection = await ensureRuntimeSecrets(
          readLatestHost(),
          allowPendingSecrets ? "Resume SSH session" : "Open SSH session"
        );

        if (isDisposed()) {
          return;
        }

        if (!readyForConnection) {
          if (allowPendingSecrets) {
            setPendingSecretsState(true);
          } else {
            connectionStateRef.current = "disconnected";
            setPaneState(pane.id, "disconnected");
            if (announce) {
              terminal.writeln("\r\nConnection cancelled.");
            }
          }
          return;
        }
      }
    }

    pendingSecretsNoticeShownRef.current = false;
    connectingRef.current = true;
    transportRef.current = resolveNativeSessionTransport(protocol);
    setPaneTransport(pane.id, transportRef.current);
    // Set here, not only by the next render: the status guard below reads it.
    connectionStateRef.current = "connecting";
    setPaneState(pane.id, "connecting");

    if (announce) {
      terminal.writeln(
        sandbox
          ? `\r\nOpening ${label}...`
          : protocol === "localShell"
            ? "\r\nOpening local shell..."
            : protocol === "serial"
              ? `\r\nOpening serial session for ${hostname}...`
              : `\r\nOpening ${protocolLabel} session to ${hostname}...`
      );
    }

    try {
      connectedOnceRef.current = false;
      const reusedExistingSession = Boolean(backendSessionIdRef.current);
      const latestHost = readLatestHost();
      const sessionId =
        backendSessionIdRef.current ??
        (
          await createBackendSession(
            // The configured jump host and every saved host key, read when
            // connecting: a session built from the target's fields alone
            // skipped the jump host and its approved key. Restored sessions
            // are built the same way (SessionRestoreManager).
            buildBackendConnection(
              {
                agentForwarding,
                authMethod,
                environment: stableEnvironment,
                // The group is what a group's settings hang off, so a fresh
                // connection has to carry it: without it the group's user
                // name, bastion, environment and SFTP root were ignored on
                // every new session.
                group: latestHost.group,
                hostKeyPolicy,
                hostname,
                id,
                // The runtime prefers a bound identity's username, auth method
                // and key path. Omitting the id silently fell back to the
                // deprecated per-host copies.
                identityId: latestHost.identityId,
                jumpHostId: latestHost.jumpHostId,
                sandboxConversation: latestHost.sandboxConversation,
                label,
                port,
                privateKeyPath,
                protocol,
                sftpRoot,
                username,
              },
              useKnownHostsStore.getState().knownHosts
            )
          )
        ).sessionId;
      if (sandbox && isDisposed()) {
        if (!reusedExistingSession) await closeBackendSession(sessionId).catch(() => undefined);
        return;
      }
      backendSessionIdRef.current = sessionId;
      setPaneBackendSession(pane.id, sessionId);

      const socket = await openBackendSessionSocket(sessionId);
      socketRef.current = socket;

      socket.addEventListener("message", (event) => {
        // A replaced socket (see the close handler) must not touch the pane.
        if (isDisposed() || socketRef.current !== socket) {
          return;
        }

        const message = parseSessionFrame(event.data);
        if (!message) {
          console.warn("Dropping malformed session frame");
          return;
        }

        if (message.type === "data") {
          terminal.write(message.data);
          if (activeHistoryEntryIdRef.current) {
            appendCommandOutput(activeHistoryEntryIdRef.current, message.data);
          }
          return;
        }

        if (message.type === "status") {
          if (message.state === "connected") {
            if (connectionStateRef.current !== "connected") {
              useHostsStore.getState().markConnected(id);
            }
            if (!reusedExistingSession && !connectedOnceRef.current) {
              onSessionConnected(sessionId);
            }
            connectedOnceRef.current = true;
            reconnectOnRestoreRef.current = !sandbox;
            reconnectAttemptRef.current = 0;
            gaveUp = false;
          }
          // #510: a failing session sends its error, then "error" and/or
          // "disconnected" statuses. Once the error has been handled (a retry
          // is pending with its reason and countdown, or the pane shows the
          // error with its reason), those end-of-session statuses must not
          // replace it with a bare "disconnected". A new attempt sets
          // "connecting" first, so its own statuses still apply.
          if (
            (message.state === "disconnected" || message.state === "error") &&
            (reconnectTimeoutRef.current !== null || gaveUp || connectionStateRef.current === "error")
          ) {
            return;
          }
          connectionStateRef.current = message.state;
          setPaneState(pane.id, message.state);
          return;
        }

        clearBackendSession();
        // The same retry rule as a failed connect: a changed host key or a
        // refused login is never retried; the user has to fix it first. The
        // frame carries the category when the backend knows it, so a refused
        // sign-in is still refused after its message became fixed text.
        if (
          !sandbox && shouldScheduleReconnect(
            classifySshError({ code: message.code, message: message.message }).category,
            {
              connectedOnce: connectedOnceRef.current,
              reconnectOnRestore: reconnectOnRestoreRef.current,
            }
          )
        ) {
          scheduleReconnect(message.message);
          return;
        }

        // Not retrying: the browser backend leaves its socket open after a
        // failed session, and an open socket makes Reconnect return without
        // connecting. Close it the way the retry path does; the close handler
        // ignores a socket that is no longer the current one.
        if (socketRef.current === socket) {
          socketRef.current = null;
          socket.close();
        }

        terminal.writeln(`\r\n${message.message}`);
        connectionStateRef.current = "error";
        setPaneState(pane.id, "error", message.message);
      });

      socket.addEventListener("close", () => {
        // A socket that is no longer the current one was closed on purpose
        // (a manual disconnect, unmount, or the retry above), and whoever
        // closed it has already cleaned up; it must not schedule a retry.
        if (isDisposed() || socketRef.current !== socket) {
          return;
        }

        socketRef.current = null;
        if (backendSessionIdRef.current === sessionId) {
          clearBackendSession();
        }

        // #510: the session already ended with an error the pane shows and
        // decided not to retry (for example a changed host key). Its socket
        // closing afterwards must not start a retry that hides it.
        if (connectionStateRef.current === "error") {
          return;
        }

        if (
          !connectedOnceRef.current &&
          reusedExistingSession &&
          (protocol === "ssh" || protocol === "mosh") &&
          resolveEffectiveHostCredentials(readLatestHost()).authMethod !== "none"
        ) {
          void connectNativeSession({
            allowPendingSecrets: true,
            promptForSecrets: false,
            automatic: true,
          });
          return;
        }

        if (sandbox) {
          connectionStateRef.current = "disconnected";
          setPaneState(pane.id, "disconnected");
          return;
        }
        scheduleReconnect();
      });

      socket.addEventListener("error", () => {
        // A replaced socket, or a session that already ended with an error
        // the pane shows (see the close handler), must not retry or replace it.
        if (
          isDisposed() ||
          socketRef.current !== socket ||
          connectionStateRef.current === "error"
        ) {
          return;
        }

        clearBackendSession();
        if (!sandbox && (connectedOnceRef.current || reconnectOnRestoreRef.current)) {
          scheduleReconnect(`${protocolLabel} session transport failed.`);
          return;
        }

        terminal.writeln(`\r\n${protocolLabel} session transport failed.`);
        connectionStateRef.current = "error";
        setPaneState(pane.id, "error", `${protocolLabel} session transport failed.`);
      });
    } catch (error) {
      // #510: this attempt is over. Clear the flag before deciding on a
      // retry: scheduleReconnect does nothing while an attempt is in
      // progress, which left a failed retry stuck on "connecting".
      connectingRef.current = false;
      const classified = classifySshError(error);
      const raw = classified.raw || errorMessageFromUnknown(error);
      const friendly = classified.hint
        ? `${classified.message} ${classified.hint}`
        : classified.message;

      clearBackendSession();
      if (
        !sandbox && shouldScheduleReconnect(classified.category, {
          connectedOnce: connectedOnceRef.current,
          reconnectOnRestore: reconnectOnRestoreRef.current,
        })
      ) {
        scheduleReconnect(`${protocolLabel} connect failed: ${friendly}`);
        return;
      }

      clearReconnectTimer();
      terminal.writeln(`\r\n${protocolLabel} connect failed.`);
      terminal.writeln(`\r\n${friendly}`);
      if (raw && raw !== classified.message) {
        terminal.writeln(`\r\n(raw: ${raw})`);
      }
      connectionStateRef.current = "error";
      setPaneState(pane.id, "error", friendly);
    } finally {
      connectingRef.current = false;
    }
  };

  const disconnectNativeSession = async () => {
    const sessionId = backendSessionIdRef.current;
    intentionalDisconnectRef.current = true;
    clearReconnectTimer();
    socketRef.current?.close();
    socketRef.current = null;
    clearBackendSession();
    connectedOnceRef.current = false;
    reconnectAttemptRef.current = 0;
    pendingSecretsNoticeShownRef.current = false;
    reconnectOnRestoreRef.current = false;
    setPaneReconnectOnRestore(pane.id, false);

    if (sessionId) {
      await closeBackendSession(sessionId);
    }

    connectionStateRef.current = "disconnected";
    setPaneState(pane.id, "disconnected");
    terminal.writeln(`\r\n${protocolLabel} session closed.`);
  };

  return {
    clearBackendSession,
    clearReconnectTimer,
    connectNativeSession,
    disconnectNativeSession,
    scheduleReconnect,
  };
}

export function resolveNativeSessionTransport(protocol: HostRecord["protocol"]): Exclude<SessionTransport, "mock" | "unsupported"> {
  return protocol === "localShell"
    ? "localShell"
    : protocol === "telnet"
      ? "telnet"
      : protocol === "serial"
        ? "serial"
        : protocol === "mosh"
          ? "mosh"
          : "ssh";
}
