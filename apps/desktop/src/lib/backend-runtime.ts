import { sandboxProtocol } from "./sandbox-targets";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { SESSION_STREAM_EVENT_NAME } from "./tauri-events";
import type {
  BackendBooleanResponse,
  BackendHostConnection,
  BackendStatusResponse,
  BackendTransportInfo,
  CopyKeyToHostPayload,
  CopyKeyToHostResponse,
  CreateForwardPayload,
  CreateSessionResponse,
  DownloadRemoteFileResponse,
  GenerateKeyPayload,
  ImportPrivateKeyFromBodyPayload,
  KnownHostScanResult,
  ListForwardsResponse,
  ProtocolRuntimeStatusResponse,
  ResizeSessionPayload,
  SftpDirectoryResponse,
  SnippetExecutionResult,
  SnippetExecutionTarget,
} from "./backend-contract";
import type { SessionConnectionState } from "../types/session";
import type { PortForwardRecord } from "../types/forward";
import type { HostProtocol } from "../types/host";
import type { KeyMetadata } from "../types/key";
import { backendErrorMessageFromBody, errorMessageFromUnknown } from "./error-message";
import { isSshErrorCategory, type SshErrorCategory } from "./ssh-error-classifier";

interface TauriInternals {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
  }
}


let cachedTransportInfoPromise: Promise<BackendTransportInfo> | undefined;

type SessionSocketEventName = "close" | "error" | "message";

interface SessionMessageEvent {
  data: string;
}

interface SessionCloseEvent {
  type: "close";
}

interface SessionErrorEvent {
  type: "error";
  message?: string;
}

interface SessionSocketEventMap {
  close: SessionCloseEvent;
  error: SessionErrorEvent;
  message: SessionMessageEvent;
}

type SessionSocketListener<TEventName extends SessionSocketEventName> = (
  event: SessionSocketEventMap[TEventName]
) => void;

interface SessionStreamEventPayload {
  data?: string;
  kind: "close" | "error" | "message";
  message?: string;
  sessionId: string;
  streamId: string;
}


interface SessionStreamRequest {
  sessionId: string;
  streamId?: string;
}

interface SessionStreamSendRequest extends SessionStreamRequest {
  data: string;
}

export interface SessionSocketLike {
  readyState: number;
  addEventListener<TEventName extends SessionSocketEventName>(
    type: TEventName,
    listener: SessionSocketListener<TEventName>
  ): void;
  close: () => void;
  sendInput: (data: string) => void;
}

export interface Backend {
  getBackendStatus(): Promise<BackendStatusResponse>;
  getProtocolRuntimeStatus(protocol: HostProtocol): Promise<ProtocolRuntimeStatusResponse>;
  createBackendSession(host: BackendHostConnection): Promise<CreateSessionResponse>;
  closeBackendSession(sessionId: string): Promise<BackendBooleanResponse>;
  resizeBackendSession(
    sessionId: string,
    payload: ResizeSessionPayload
  ): Promise<BackendBooleanResponse>;
  listRemoteDirectory(
    host: BackendHostConnection,
    path: string
  ): Promise<SftpDirectoryResponse>;
  createRemoteDirectory(
    host: BackendHostConnection,
    path: string
  ): Promise<{ ok: boolean; path: string }>;
  renameRemoteEntry(
    host: BackendHostConnection,
    currentPath: string,
    nextPath: string
  ): Promise<{ ok: boolean; path: string }>;
  deleteRemoteEntry(
    host: BackendHostConnection,
    path: string,
    isDirectory: boolean
  ): Promise<{ ok: boolean }>;
  uploadRemoteFile(
    host: BackendHostConnection,
    remotePath: string,
    file: File
  ): Promise<{ ok: boolean; path: string }>;
  downloadRemoteFile(
    host: BackendHostConnection,
    path: string
  ): Promise<DownloadRemoteFileResponse>;
  inspectPrivateKey(path: string): Promise<KeyMetadata>;
  generatePrivateKey(payload: GenerateKeyPayload): Promise<KeyMetadata>;
  importPrivateKeyFromBody(payload: ImportPrivateKeyFromBodyPayload): Promise<KeyMetadata>;
  copyKeyToHost(payload: CopyKeyToHostPayload): Promise<CopyKeyToHostResponse>;
  scanKnownHost(hostname: string, port: number): Promise<{ entries: KnownHostScanResult[] }>;
  listLocalForwards(sessionId: string): Promise<ListForwardsResponse>;
  createLocalForward(payload: CreateForwardPayload): Promise<PortForwardRecord>;
  deleteLocalForward(forwardId: string): Promise<BackendBooleanResponse>;
  executeSnippetOnHosts(
    command: string,
    targets: SnippetExecutionTarget[]
  ): Promise<{ results: SnippetExecutionResult[] }>;
  openBackendSessionSocket(sessionId: string): Promise<SessionSocketLike>;
}

/**
 * A validated frame delivered over a session socket. Each transport (native
 * Tauri IPC and the browser WebSocket) hands consumers an opaque string per
 * message; this discriminated union is the only shape the terminal pipe
 * understands.
 */
type SessionFrame =
  | { type: "data"; data: string }
  | { type: "status"; state: SessionConnectionState }
  | { type: "error"; message: string; code?: SshErrorCategory };

const SESSION_CONNECTION_STATES: readonly SessionConnectionState[] = [
  "connecting",
  "connected",
  "disconnected",
  "pendingSecrets",
  "error",
];

/**
 * Parse and validate a raw session-socket frame at the transport boundary.
 * Returns the typed frame, or `null` for anything malformed — invalid JSON, a
 * non-object payload, an unknown `type`, or a missing/mistyped field. Callers
 * drop `null` frames so a single corrupt message can never throw out of the
 * socket message listener and tear down the terminal data pipe.
 */
export function parseSessionFrame(raw: unknown): SessionFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof raw === "string" ? raw : String(raw));
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }

  const frame = parsed as Record<string, unknown>;
  switch (frame.type) {
    case "data":
      return typeof frame.data === "string" ? { type: "data", data: frame.data } : null;
    case "status":
      return typeof frame.state === "string" &&
        (SESSION_CONNECTION_STATES as readonly string[]).includes(frame.state)
        ? { type: "status", state: frame.state as SessionConnectionState }
        : null;
    case "error":
      if (typeof frame.message !== "string") {
        return null;
      }
      // A typed failure carries the category beside the message, so the
      // classifier can tell a refused sign-in from an unreachable host
      // without reading the text. A code this app does not know is ignored.
      return {
        type: "error",
        message: frame.message,
        ...(isSshErrorCategory(frame.code) ? { code: frame.code } : {}),
      };
    default:
      return null;
  }
}

function getTauriInternals() {
  if (typeof window === "undefined") {
    return undefined;
  }

  const internals = window.__TAURI_INTERNALS__;
  if (!internals || typeof internals.invoke !== "function") {
    return undefined;
  }

  return internals;
}

function buildAbsoluteBackendUrl(backendBaseUrl: string, path: string) {
  if (!backendBaseUrl) {
    return path;
  }

  return new URL(path, `${backendBaseUrl.replace(/\/+$/, "")}/`).toString();
}

import type { TauriCommands } from "./tauri-commands";

export async function invokeTauriCommand<K extends keyof TauriCommands>(
  command: K,
  ...args: TauriCommands[K]["request"] extends undefined ? [] : [{ request: TauriCommands[K]["request"] }]
): Promise<TauriCommands[K]["response"]> {
  const internals = getTauriInternals();
  if (!internals) {
    throw new Error("Tauri runtime is unavailable.");
  }

  return internals.invoke<TauriCommands[K]["response"]>(command, args[0]);
}

async function getNativeTransportInfo() {
  cachedTransportInfoPromise ??= invokeTauriCommand("terminal_workspace_transport_info")
    .catch((error) => {
      cachedTransportInfoPromise = undefined;
      throw error;
    });

  return cachedTransportInfoPromise;
}

export function isTauriRuntime() {
  return Boolean(getTauriInternals());
}

export function resetBackendRuntimeCacheForTests() {
  cachedTransportInfoPromise = undefined;
}

export function buildBrowserSessionSocketUrl(
  locationLike: Pick<Location, "host" | "protocol">,
  sessionId: string
) {
  const protocol = locationLike.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${locationLike.host}/ws/sessions/${sessionId}`;
}

const getErrorMessage = errorMessageFromUnknown;

async function openBrowserSessionSocket(sessionId: string) {
  if (typeof window === "undefined") {
    throw new Error("Browser window is unavailable.");
  }

  const socket = new WebSocket(buildBrowserSessionSocketUrl(window.location, sessionId));
  return {
    get readyState() {
      return socket.readyState;
    },
    addEventListener: socket.addEventListener.bind(socket),
    close: socket.close.bind(socket),
    sendInput: (data: string) => socket.send(JSON.stringify({ type: "input", data })),
  };
}

async function listenToSessionStreamEvents(
  handler: (payload: SessionStreamEventPayload) => void
): Promise<UnlistenFn> {
  const { listen } = await import("@tauri-apps/api/event");
  return listen<SessionStreamEventPayload>(SESSION_STREAM_EVENT_NAME, (event) => {
    handler(event.payload);
  });
}

class NativeSessionSocket implements SessionSocketLike {
  readyState: number = WebSocket.CONNECTING;

  private closed = false;
  private readonly listeners = {
    close: new Set<(event: SessionCloseEvent) => void>(),
    error: new Set<(event: SessionErrorEvent) => void>(),
    message: new Set<(event: SessionMessageEvent) => void>(),
  };
  private pendingEvents: SessionStreamEventPayload[] = [];
  private listening = false;
  private streamId?: string;
  private unlisten?: UnlistenFn;

  private constructor(private readonly sessionId: string) {}

  static async connect(sessionId: string) {
    const socket = new NativeSessionSocket(sessionId);
    await socket.initialize();
    return socket;
  }

  addEventListener<TEventName extends SessionSocketEventName>(
    type: TEventName,
    listener: SessionSocketListener<TEventName>
  ) {
    if (type === "message") {
      this.listeners.message.add(listener as SessionSocketListener<"message">);
    } else if (type === "error") {
      this.listeners.error.add(listener as SessionSocketListener<"error">);
    } else {
      this.listeners.close.add(listener as SessionSocketListener<"close">);
    }

    if (!this.listening) {
      this.listening = true;
      // The native bridge can emit status, data, and close before open resolves.
      // Let the caller register its message, error, and close handlers together.
      if (this.pendingEvents.length) queueMicrotask(() => this.flushPendingEvents());
    }
  }

  close = () => {
    if (this.readyState === WebSocket.CLOSED || this.readyState === WebSocket.CLOSING) {
      return;
    }

    this.readyState = WebSocket.CLOSING;
    void invokeTauriCommand("terminal_workspace_close_backend_session_stream", {
      request: {
        sessionId: this.sessionId,
        streamId: this.streamId,
      } satisfies SessionStreamRequest,
    })
      .catch((error) => {
        this.emit("error", {
          type: "error",
          message: getErrorMessage(error),
        });
      })
      .finally(() => {
        this.finishClose();
      });
  };

  sendInput = (data: string) => {
    if (this.readyState !== WebSocket.OPEN || !this.streamId) {
      return;
    }

    void invokeTauriCommand("terminal_workspace_send_backend_session_stream", {
      request: {
        data,
        sessionId: this.sessionId,
        streamId: this.streamId,
      } satisfies SessionStreamSendRequest,
    }).catch((error) => {
      this.emit("error", {
        type: "error",
        message: getErrorMessage(error),
      });
      this.finishClose();
    });
  };

  private emit<TEventName extends SessionSocketEventName>(
    type: TEventName,
    event: SessionSocketEventMap[TEventName]
  ) {
    if (type === "message") {
      this.listeners.message.forEach((listener) => {
        listener(event as SessionMessageEvent);
      });
      return;
    }

    if (type === "error") {
      this.listeners.error.forEach((listener) => {
        listener(event as SessionErrorEvent);
      });
      return;
    }

    this.listeners.close.forEach((listener) => {
      listener(event as SessionCloseEvent);
    });
  }

  private finishClose() {
    if (this.closed) {
      return;
    }

    this.closed = true;
    this.readyState = WebSocket.CLOSED;
    this.pendingEvents = [];
    this.unlisten?.();
    this.unlisten = undefined;
    this.emit("close", { type: "close" });
  }

  private flushPendingEvents() {
    if (!this.streamId || !this.pendingEvents.length) {
      return;
    }

    const pendingEvents = this.pendingEvents;
    this.pendingEvents = [];
    pendingEvents.forEach((event) => {
      this.handleStreamEvent(event);
    });
  }

  private handleStreamEvent(event: SessionStreamEventPayload) {
    if (this.closed || event.sessionId !== this.sessionId) {
      return;
    }

    if (!this.streamId || !this.listening || this.pendingEvents.length > 0) {
      this.pendingEvents.push(event);
      return;
    }

    if (event.streamId !== this.streamId) {
      return;
    }

    if (event.kind === "message" && event.data) {
      this.emit("message", { data: event.data });
      return;
    }

    if (event.kind === "error") {
      this.emit("error", {
        type: "error",
        message: event.message,
      });
      return;
    }

    this.finishClose();
  }

  private async initialize() {
    this.unlisten = await listenToSessionStreamEvents((event) => {
      this.handleStreamEvent(event);
    });

    try {
      const response = await invokeTauriCommand(
        "terminal_workspace_open_backend_session_stream",
        {
          request: {
            sessionId: this.sessionId,
          } satisfies SessionStreamRequest,
        }
      );

      this.streamId = response.streamId;
      this.readyState = WebSocket.OPEN;
    } catch (error) {
      this.emit("error", {
        type: "error",
        message: getErrorMessage(error),
      });
      this.finishClose();
      throw error;
    }
  }
}

async function browserFetchJson<T>(path: string, init?: RequestInit) {
  const response = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });

  if (!response.ok) {
    throw new Error(backendErrorMessageFromBody(await response.text(), response.status));
  }

  return (await response.json()) as T;
}

export async function resolveBackendHttpUrl(path: string) {
  if (!isTauriRuntime()) {
    return path;
  }

  const transportInfo = await getNativeTransportInfo().catch(() => ({
    backendBaseUrl: "",
    sessionBridge: "tauri-native" as const,
  }));

  return buildAbsoluteBackendUrl(transportInfo.backendBaseUrl, path);
}

export async function openSessionSocket(sessionId: string): Promise<SessionSocketLike> {
  if (isTauriRuntime()) {
    return NativeSessionSocket.connect(sessionId);
  }

  return openBrowserSessionSocket(sessionId);
}

/**
 * Check backend status.
 *
 * @deprecated Superseded by `probeBackendStatus()` (finding UX-9 / #502), which
 * uses a POST probe to satisfy the backend auth gate in browser mode.
 */
export async function getSessionBackendStatus() {
  if (isTauriRuntime()) {
    return invokeTauriCommand("terminal_workspace_backend_status");
  }

  return browserFetchJson<BackendStatusResponse>("/api/backend/status");
}

export type BackendProbeFailureKind = "unreachable" | "unauthorized" | "error";

export class BackendProbeError extends Error {
  readonly kind: BackendProbeFailureKind;
  readonly status?: number;

  constructor(kind: BackendProbeFailureKind, message: string, status?: number) {
    super(message);
    this.name = "BackendProbeError";
    this.kind = kind;
    this.status = status;
  }
}

const BACKEND_PROBE_TIMEOUT_MS = 5000;

/**
 * Browser-mode health probe for the preview banner. It is a POST on purpose:
 * the backend's auth gate accepts a request only with an allowed Origin header
 * or a token, and a browser sends Origin on a same-origin POST but not on a
 * same-origin GET. A 401 or 403 means the backend answered and refused this
 * page, which is not the same as being unreachable.
 */
export async function probeBackendStatus(): Promise<BackendStatusResponse> {
  if (isTauriRuntime()) {
    return invokeTauriCommand("terminal_workspace_backend_status");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BACKEND_PROBE_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch("/api/backend/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: controller.signal,
    });
  } catch (error) {
    throw new BackendProbeError("unreachable", getErrorMessage(error));
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 401 || response.status === 403) {
    throw new BackendProbeError(
      "unauthorized",
      `Backend refused the request (${response.status}).`,
      response.status
    );
  }

  // The dev proxy answers with a 5xx when it cannot reach the backend.
  if (response.status >= 500) {
    throw new BackendProbeError(
      "unreachable",
      `Backend status check failed (${response.status}).`,
      response.status
    );
  }

  if (!response.ok) {
    throw new BackendProbeError(
      "error",
      `Backend status check failed (${response.status}).`,
      response.status
    );
  }

  return (await response.json()) as BackendStatusResponse;
}

export async function createSession(host: BackendHostConnection) {
  if (isTauriRuntime()) {
    return invokeTauriCommand("terminal_workspace_create_backend_session", {
      request: { host },
    });
  }

  if (sandboxProtocol(host.protocol)) {
    throw new Error("Sandbox sessions are available in the macOS desktop app.");
  }
  return browserFetchJson<CreateSessionResponse>("/api/backend/sessions", {
    method: "POST",
    body: JSON.stringify({ host }),
  });
}

export async function closeSession(sessionId: string) {
  if (isTauriRuntime()) {
    return invokeTauriCommand("terminal_workspace_close_backend_session", {
      request: { sessionId },
    });
  }

  return browserFetchJson<BackendBooleanResponse>(`/api/backend/sessions/${sessionId}`, {
    method: "DELETE",
  });
}

export async function resizeSession(sessionId: string, payload: ResizeSessionPayload) {
  if (isTauriRuntime()) {
    return invokeTauriCommand("terminal_workspace_resize_backend_session", {
      request: { sessionId, payload },
    });
  }

  return browserFetchJson<BackendBooleanResponse>(`/api/backend/sessions/${sessionId}/resize`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}
