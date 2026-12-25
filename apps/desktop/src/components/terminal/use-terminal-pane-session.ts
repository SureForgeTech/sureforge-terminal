import { FitAddon } from "@xterm/addon-fit";
import { useEffect, useLayoutEffect, useMemo, useRef, type MutableRefObject } from "react";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { type SessionSocketLike } from "../../lib/api";
import { type PendingPaste } from "../../lib/paste-guard";
import { type CommandMarkJumps } from "../../lib/command-mark-tracker";
import { isTauriRuntime } from "../../lib/backend-runtime";
import { findKnownHostMatch } from "../../lib/connections";
import { terminalEnvironmentKey, terminalTagsKey } from "../../lib/terminal";
import { type TerminalAnsiPalette } from "../../lib/terminal-themes";
import { useAppStore } from "../../store/app-store";
import { useIdentitiesStore } from "../../store/identities-store";
import { resolveEffectiveHostCredentials } from "../../lib/host-identity-resolver";
import { useKnownHostsStore } from "../../store/known-hosts-store";
import { useSessionsStore } from "../../store/sessions-store";
import { formatHostProtocol, hostSupportsTrustedKeys, type HostRecord } from "../../types/host";
import { type SessionPane, type SessionTransport } from "../../types/session";

import { type TerminalGpuRenderer } from "./terminal-gpu-renderer";
import { type TerminalContextMenuPosition } from "./terminal-pane-input-wiring";
import { useTerminalPaneLifecycle } from "./use-terminal-pane-lifecycle";
import { useTerminalPaneQueuedCommands } from "./use-terminal-pane-queued-commands";
import { useTerminalPaneRuntimeStatus } from "./use-terminal-pane-runtime-status";
import { useTerminalPaneSearch } from "./use-terminal-pane-search";

interface UseTerminalPaneSessionOptions {
  host: HostRecord;
  pane: SessionPane;
  resolvedTerminalPalette: TerminalAnsiPalette;
  /** The terminal's font family and size, from the font picker. */
  terminalFontStack: string;
  terminalFontSize: number;
  /** Whether the pane is on screen; a hidden one gives up its graphics renderer. */
  visible: boolean;
  /** #755: a risky paste is held until the user confirms it. */
  onPasteRequest: (request: PendingPaste) => void;
  onLinkRequest: (address: string) => void;
  /** #756: the live terminal's command-mark jumps, for the context menu. */
  commandJumpsRef: MutableRefObject<CommandMarkJumps | null>;
}

export function useTerminalPaneSession({
  host,
  pane,
  resolvedTerminalPalette,
  terminalFontStack,
  terminalFontSize,
  visible,
  onPasteRequest,
  onLinkRequest,
  commandJumpsRef,
}: UseTerminalPaneSessionOptions) {
  const {
    agentForwarding,
    environment,
    group,
    hostKeyPolicy,
    hostname,
    id,
    label,
    port,
    protocol,
    sftpRoot,
    tags,
    username,
  } =
    host;
  const identities = useIdentitiesStore((state) => state.identities);
  const effectiveCredentials = resolveEffectiveHostCredentials(host, identities);

  /*
   * #175: the terminal-owning effect below is torn down and rebuilt whenever any
   * of its deps change identity — and hosts-store rebuilds EVERY host object on
   * any mutation (markHostConnectedInCollection -> sortHostCollection ->
   * map(normalizeHostRecord)). So running a snippet on one host disposed the
   * xterm and closed the socket on every open terminal: scrollback gone, intro
   * reprinted, all sockets flapping.
   *
   * The primitive fields above are value-compared by React and are fine. These
   * two are objects, so they churn on every rebuild even when their contents are
   * identical. Re-memoizing them against a serialized value keeps the effect's
   * dependency honest — a real environment or tag change still changes the key
   * and still recreates the terminal, which is the behaviour we must not lose.
   *
   * Environment keys are sorted so key order cannot fake a change; tag ORDER is
   * significant (buildMockCommandResponse renders it), so tags are not sorted.
   */
  const environmentKey = terminalEnvironmentKey(environment);
  const tagsKey = terminalTagsKey(tags);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by value on purpose
  const stableEnvironment = useMemo(() => environment, [environmentKey]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by value on purpose
  const stableTags = useMemo(() => tags, [tagsKey]);

  const setPaneState = useSessionsStore((state) => state.setPaneState);
  const setPaneReconnectOnRestore = useSessionsStore((state) => state.setPaneReconnectOnRestore);
  const setPaneTransport = useSessionsStore((state) => state.setPaneTransport);
  const setPaneBackendSession = useSessionsStore((state) => state.setPaneBackendSession);
  const consumePaneCommand = useSessionsStore((state) => state.consumePaneCommand);
  const recordPaneCommand = useSessionsStore((state) => state.recordPaneCommand);
  const appendCommandOutput = useSessionsStore((state) => state.appendCommandOutput);
  const knownHosts = useKnownHostsStore((state) => state.knownHosts);
  const demoModeEnabled = useAppStore((state) => state.demoModeEnabled);

  // Refs that the layout effect reads when constructing the terminal. We do
  // NOT include the resolved palette in the layout-effect dep list because
  // recreating the terminal on every theme tweak would lose scrollback and
  // tear down the live SSH stream. Instead a separate effect (below) hot-
  // applies palette changes via `terminal.options.theme = …`.
  const initialPaletteRef = useRef(resolvedTerminalPalette);

  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const gpuRendererRef = useRef<TerminalGpuRenderer | null>(null);
  const gpuWantedRef = useRef(false);

  const socketRef = useRef<SessionSocketLike | null>(null);
  const commandBufferRef = useRef("");
  // #507: the pane points these at its own state setters.
  const clipboardNoticeRef = useRef<(message: string) => void>(() => {});
  // #510: kept current by TerminalPane through useTerminalScreenReaderMode.
  const screenReaderModeRef = useRef(false);
  const contextMenuRequestRef = useRef<(position: TerminalContextMenuPosition) => void>(() => {});
  const transportRef = useRef<SessionTransport>(pane.transport);
  const connectionStateRef = useRef(pane.connectionState);
  const backendSessionIdRef = useRef<string | undefined>(pane.backendSessionId);
  const connectingRef = useRef(false);
  const connectedOnceRef = useRef(pane.connectionState === "connected");
  const reconnectOnRestoreRef = useRef(pane.reconnectOnRestore);
  const reconnectTimeoutRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef(0);
  const intentionalDisconnectRef = useRef(false);
  const pendingSecretsNoticeShownRef = useRef(false);
  const toggleConnectionRef = useRef<() => void>(() => undefined);
  const ensureConnectedRef = useRef<() => void>(() => undefined);
  const dispatchCommandRef = useRef<(command: string) => void>(() => undefined);
  const activeHistoryEntryIdRef = useRef<string | undefined>(undefined);
  const processedCommandIdRef = useRef<string | undefined>(undefined);
  const { runtimeStatusMessage, runtimeStatusRef, setRuntimeStatusMessage } = useTerminalPaneRuntimeStatus(protocol);
  const {
    advanceSearchMatch,
    closeSearch,
    searchActiveIndex,
    searchCaseSensitive,
    searchInputRef,
    searchMatches,
    searchOpen,
    searchQuery,
    setSearchCaseSensitive,
    setSearchOpen,
    setSearchQuery,
  } = useTerminalPaneSearch({ terminalRef });

  const trustedKnownHost = useMemo(
    () =>
      hostSupportsTrustedKeys(protocol)
        ? findKnownHostMatch(knownHosts, { hostname, port })
        : undefined,
    [hostname, knownHosts, port, protocol]
  );
  // Only the explicit demo workspace simulates a session. An SSH host with
  // no sign-in choice is a real configuration error, not a reason to show a
  // convincing "mock · connected" terminal.
  const useMockTransport = demoModeEnabled;
  const unsupportedTransport =
    !demoModeEnabled &&
    (protocol === "localShell" ||
      protocol === "telnet" ||
      protocol === "serial" ||
      protocol === "mosh") &&
    !isTauriRuntime();
  const nativeBridgeEnabled = !useMockTransport && !unsupportedTransport && isTauriRuntime();
  const protocolLabel = formatHostProtocol(protocol);

  useEffect(() => {
    transportRef.current = pane.transport;
    connectionStateRef.current = pane.connectionState;
    backendSessionIdRef.current = pane.backendSessionId;
    reconnectOnRestoreRef.current = pane.reconnectOnRestore;
  }, [pane.backendSessionId, pane.connectionState, pane.reconnectOnRestore, pane.transport]);

  // Hot-apply terminal theme changes without recreating the terminal. Updating
  // `terminal.options.theme` is the supported xterm.js path for live theme
  // swaps and preserves scrollback + the underlying SSH session.
  // See parity-and-hardening-plan.md P1-UX7.
  useEffect(() => {
    initialPaletteRef.current = resolvedTerminalPalette;
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }
    terminal.options.theme = resolvedTerminalPalette;
  }, [resolvedTerminalPalette]);

  // The same for the font: a terminal that is already open follows the
  // preference, rather than keeping the font it started with until the pane
  // is recreated. Setting `fontFamily` / `fontSize` on the options is the
  // supported xterm.js path and keeps the scrollback and the SSH session.
  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }
    terminal.options.fontFamily = terminalFontStack;
    terminal.options.fontSize = terminalFontSize;
  }, [terminalFontStack, terminalFontSize]);

  useTerminalPaneLifecycle({
    activeHistoryEntryIdRef,
    agentForwarding,
    appendCommandOutput,
    authMethod: effectiveCredentials.authMethod,
    backendSessionIdRef,
    clipboardNoticeRef,
    screenReaderModeRef,
    commandBufferRef,
    commandJumpsRef,
    contextMenuRequestRef,
    connectedOnceRef,
    connectingRef,
    connectionStateRef,
    consumePaneCommand,
    containerRef,
    demoModeEnabled,
    dispatchCommandRef,
    ensureConnectedRef,
    fitAddonRef,
    gpuRendererRef,
    gpuWantedRef,
    group,
    host,
    hostKeyPolicy,
    hostname,
    id,
    initialPaletteRef,
    terminalFontStack,
    terminalFontSize,
    intentionalDisconnectRef,
    label,
    nativeBridgeEnabled,
    pane,
    onPasteRequest,
    onLinkRequest,
    pendingSecretsNoticeShownRef,
    // The broadcast works on panes, not on hosts: a host can be open in two
    // panes at once, and each pane takes part in its own right.
    paneId: pane.id,
    port,
    privateKeyPath: effectiveCredentials.privateKeyPath,
    protocol,
    protocolLabel,
    reconnectAttemptRef,
    reconnectOnRestoreRef,
    reconnectTimeoutRef,
    recordPaneCommand,
    runtimeStatusRef,
    setPaneBackendSession,
    setPaneReconnectOnRestore,
    setPaneState,
    setPaneTransport,
    setRuntimeStatusMessage,
    setSearchOpen,
    sftpRoot,
    socketRef,
    stableEnvironment,
    stableTags,
    terminalRef,
    toggleConnectionRef,
    transportRef,
    trustedKnownHost,
    unsupportedTransport,
    useMockTransport,
    username,
  });

  // Only the Mac app's web view: the browser preview keeps the page renderer.
  const terminalGpuRendering = useAppStore((state) => state.terminalGpuRendering);
  const gpuWanted = terminalGpuRendering && visible && isTauriRuntime();
  // Before the browser paints, so a tab that comes back is drawn once.
  useLayoutEffect(() => {
    gpuWantedRef.current = gpuWanted;
    gpuRendererRef.current?.setWanted(gpuWanted);
  }, [gpuWanted]);

  useTerminalPaneQueuedCommands({
    consumePaneCommand,
    dispatchCommandRef,
    ensureConnectedRef,
    pane,
    processedCommandIdRef,
    socketRef,
  });

  return { advanceSearchMatch, clipboardNoticeRef, screenReaderModeRef, closeSearch, containerRef, contextMenuRequestRef, runtimeStatusMessage, searchActiveIndex, searchCaseSensitive, searchInputRef, searchMatches, searchOpen, searchQuery, setSearchCaseSensitive, setSearchQuery, terminalRef, toggleConnectionRef };
}
