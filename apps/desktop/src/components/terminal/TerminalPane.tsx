import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import "xterm/css/xterm.css";
import { detectSystemColorScheme, resolveTerminalTheme, type TerminalThemeMode } from "../../lib/terminal-themes";
import { resolveTerminalFontStack, resolveTerminalFontSize } from "../../lib/terminal-fonts";
import { cn, formatHostAddress } from "../../lib/utils";
import { sandboxProtocol } from "../../lib/sandbox-targets";
import { useAppStore } from "../../store/app-store";
import { useBroadcastStore } from "../../store/broadcast-store";
import { useSessionsStore } from "../../store/sessions-store";
import { type HostRecord } from "../../types/host";
import { formatSessionConnectionState, type SessionPane } from "../../types/session";
import { LinkConfirmation } from "../common/LinkConfirmation";
import { PasteConfirmation } from "../common/PasteConfirmation";
import {
  copyTerminalSelection,
  evaluateTerminalPaste,
  pasteIntoTerminal,
  type TerminalContextMenuPosition,
} from "./terminal-pane-input-wiring";
import { terminalPaneStateStyles } from "./terminal-pane-state";
import { TerminalContextMenu } from "./TerminalContextMenu";
import { SandboxHandoff } from "./SandboxHandoff";
import { SandboxWorkspaceLine } from "./SandboxWorkspaceDetails";
import { usePaneStatusAnnouncement } from "./use-pane-status-announcement";
import { useTerminalScreenReaderMode } from "./use-terminal-screen-reader-mode";
import { useTerminalPaneSession } from "./use-terminal-pane-session";
import { isReconnectGiveUpNotice } from "./terminal-pane-native-session";
import type { PendingPaste } from "../../lib/paste-guard";
import { parseTerminalLink, type TerminalLink } from "../../lib/terminal-link";
import type { CommandMarkJumps } from "../../lib/command-mark-tracker";

interface TerminalPaneProps {
  host: HostRecord;
  pane: SessionPane;
  active: boolean;
  visible?: boolean;
  workspaceVisible?: boolean;
  restoreFocusOnReturn?: boolean;
  onActivate: () => void;
  onSplit: () => void;
  onClose: () => void;
}

export function TerminalPane({ host, pane, active, visible = true, workspaceVisible = true, restoreFocusOnReturn = false, onActivate, onSplit, onClose }: TerminalPaneProps) {
  const sandbox = sandboxProtocol(host.id);
  const terminalThemeName = useAppStore((state) => state.terminalTheme);
  // The font picker: the terminal's family and size are a preference, not a
  // constant, so a person whose font is not on this machine — or whose
  // screen needs a different size — can change them.
  const terminalFontName = useAppStore((state) => state.terminalFont);
  const terminalFontSizePreference = useAppStore((state) => state.terminalFontSize);
  const terminalFontStack = useMemo(
    () => resolveTerminalFontStack(terminalFontName),
    [terminalFontName]
  );
  const terminalFontSize = useMemo(
    () => resolveTerminalFontSize(terminalFontSizePreference),
    [terminalFontSizePreference]
  );
  const setPanePersistOutputPreview = useSessionsStore((state) => state.setPanePersistOutputPreview);
  const [pendingPaste, setPendingPaste] = useState<PendingPaste | null>(null);
  const broadcastEnabled = useBroadcastStore((state) => state.enabled);
  const broadcastPaneIds = useBroadcastStore((state) => state.paneIds);
  const activeTabPaneIds = useSessionsStore(
    (state) => state.tabs.find((tab) => tab.id === state.activeTabId)?.paneIds
  );
  // The send path reaches the panes of the active tab that take part, and a
  // Sandbox pane never broadcasts: the dialog's count follows the same rule.
  const broadcastReceivers =
    sandbox || !broadcastEnabled
      ? 0
      : broadcastPaneIds.filter(
          (paneId) => paneId !== pane.id && (activeTabPaneIds ?? []).includes(paneId)
        ).length;
  const onPasteRequest = useCallback((request: PendingPaste) => {
    setPendingPaste(request);
  }, []);
  const [pendingLink, setPendingLink] = useState<TerminalLink | null>(null);
  const onLinkRequest = useCallback((address: string) => {
    setPendingLink(parseTerminalLink(address));
  }, []);
  const [systemColorScheme, setSystemColorScheme] = useState<TerminalThemeMode>(() => detectSystemColorScheme());

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-color-scheme: light)");
    const handler = (event: MediaQueryListEvent) => setSystemColorScheme(event.matches ? "light" : "dark");
    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", handler);
      return () => query.removeEventListener("change", handler);
    }
    query.addListener(handler);
    return () => query.removeListener(handler);
  }, []);

  const resolvedTerminalPalette = useMemo(
    () => resolveTerminalTheme(terminalThemeName, systemColorScheme).entry.palette,
    [terminalThemeName, systemColorScheme]
  );
  const commandJumpsRef = useRef<CommandMarkJumps | null>(null);
  const { advanceSearchMatch, clipboardNoticeRef, screenReaderModeRef, closeSearch, containerRef, contextMenuRequestRef, runtimeStatusMessage, searchActiveIndex, searchCaseSensitive, searchInputRef, searchMatches, searchOpen, searchQuery, setSearchCaseSensitive, setSearchQuery, terminalRef, toggleConnectionRef } = useTerminalPaneSession({ host, pane, resolvedTerminalPalette, terminalFontStack, terminalFontSize, onPasteRequest, onLinkRequest, commandJumpsRef });

  const keyboardDialogOpen = useAppStore((state) => state.commandPaletteOpen || state.cheatsheetOpen);
  const workspaceFocus = useRef<{ wasVisible: boolean; pending: "return" | "dialog" | null }>({
    wasVisible: workspaceVisible,
    pending: null,
  });
  useEffect(() => {
    const focus = workspaceFocus.current;
    const returned = workspaceVisible && !focus.wasVisible;
    focus.wasVisible = workspaceVisible;
    if (!workspaceVisible || !restoreFocusOnReturn) {
      focus.pending = null;
      return;
    }
    if (returned) focus.pending = "return";
    if (!focus.pending) return;
    // Returning through history can leave a dialog open over Sessions.
    if (keyboardDialogOpen || document.querySelector('[aria-modal="true"]')) {
      focus.pending = "dialog";
      return;
    }
    if (!active) return;
    const canFocus = focus.pending === "return" || document.activeElement === document.body;
    focus.pending = null;
    if (canFocus) terminalRef.current?.focus();
  }, [active, keyboardDialogOpen, restoreFocusOnReturn, terminalRef, workspaceVisible]);

  // #510: screen reader support. The setting reaches open terminals, and
  // connection changes in the active pane are announced once each.
  // The pane announces status changes and errors in the active pane whether
  // or not the terminal is reading its own output: status changes are never
  // written to the terminal, and some errors are not either. With screen
  // reader mode on, an error the terminal also prints may be heard twice,
  // which is better than one that is never heard.
  useTerminalScreenReaderMode(terminalRef, screenReaderModeRef, active);
  const paneAnnounces = active;
  const statusAnnouncement = usePaneStatusAnnouncement(
    pane.connectionState,
    host.label,
    paneAnnounces,
    pane.connectionState === "disconnected" ? pane.connectionError : undefined
  );

  // #515: the connection-failed notice can be dismissed. Dismissal is remembered per error text
  // and cleared once the pane leaves the error state, so a new failure (even with the same
  // text) shows the notice again.
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  if (pane.connectionState !== "error" && dismissedError !== null) {
    setDismissedError(null);
  }

  // #507: right-click opens this menu instead of pasting into the shell, and
  // clipboard outcomes are shown rather than swallowed.
  const [contextMenu, setContextMenu] = useState<{
    position: TerminalContextMenuPosition;
    hasSelection: boolean;
  } | null>(null);
  // The context menu renders in a portal, outside its tab's hidden container.
  if (!visible && contextMenu !== null) {
    setContextMenu(null);
  }
  // Each outcome gets its own id, so a repeated identical message (two copies
  // in a row) still restarts the 2.5-second timer instead of inheriting the
  // first one's.
  const [clipboardNotice, setClipboardNoticeState] = useState<{ id: number; text: string } | null>(
    null
  );
  const showClipboardNotice = useCallback((text: string) => {
    setClipboardNoticeState((current) => ({ id: (current?.id ?? 0) + 1, text }));
  }, []);

  useEffect(() => {
    contextMenuRequestRef.current = (position) =>
      setContextMenu({ position, hasSelection: Boolean(terminalRef.current?.getSelection()) });
    clipboardNoticeRef.current = showClipboardNotice;
  }, [clipboardNoticeRef, contextMenuRequestRef, showClipboardNotice, terminalRef]);

  const clipboardNoticeId = clipboardNotice?.id;
  useEffect(() => {
    if (clipboardNoticeId === undefined) {
      return;
    }
    const timer = window.setTimeout(() => setClipboardNoticeState(null), 2500);
    return () => window.clearTimeout(timer);
  }, [clipboardNoticeId]);

  const closeContextMenu = useCallback(
    ({ restoreFocus }: { restoreFocus: boolean }) => {
      setContextMenu(null);
      if (restoreFocus) {
        terminalRef.current?.focus();
      }
    },
    [terminalRef]
  );

  return (
        <>
        <section
          className={cn(
            "tw-terminal-pane flex h-full min-h-40 min-w-0 flex-col rounded-control border bg-slate-950/70 transition",
            active ? "border-blue-300/50" : "border-slate-800/80"
          )}
          onClick={onActivate}
          // #510: keyboard and screen reader focus moving into a pane makes it
          // the active pane too, so screen reader mode and announcements
          // follow the terminal the user is actually in.
          onFocus={() => {
            if (!active) {
              onActivate();
            }
          }}
        >
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 px-2.5 py-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-slate-100">{host.label}</p>
              <p className="truncate text-xs text-slate-500">
                {!sandbox
                  ? formatHostAddress(host)
                  : sandbox === "sandbox-check" || sandbox === "sandbox-cursor-login"
                    ? "SureForge Sandbox"
                    : <SandboxWorkspaceLine conversation={host.sandboxConversation} />}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={cn(
                  "rounded-control border px-2 py-1 text-footnote",
                  terminalPaneStateStyles[pane.connectionState]
                )}
              >
                {sandbox ? "Sandbox" : pane.transport}
                {" · "}
                {formatSessionConnectionState(pane.connectionState)}
              </span>
              {!sandbox ? <label
                className={cn(
                  "flex items-center gap-2 rounded-control border px-2 py-1 text-xs transition",
                  pane.persistOutputPreview
                    ? "border-blue-300/40 bg-blue-300/10 text-blue-100"
                    : "border-slate-700 text-slate-300"
                )}
                onClick={(event) => {
                  event.stopPropagation();
                }}
              >
                <input
                  type="checkbox"
                  checked={pane.persistOutputPreview}
                  onChange={(event) => {
                    event.stopPropagation();
                    setPanePersistOutputPreview(pane.id, event.target.checked);
                  }}
                  className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-950 accent-blue-300"
                />
                Save previews
              </label> : null}
              {visible && workspaceVisible &&
              (sandbox === "sandbox-open" || sandbox === "sandbox-session" || sandbox === "sandbox-cursor") ? (
                <SandboxHandoff />
              ) : null}
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  toggleConnectionRef.current();
                }}
                className="rounded-control border border-slate-700 px-3 py-1.5 text-xs text-slate-200 transition hover:border-slate-500 hover:text-white"
              >
                {pane.connectionState === "connected"
                  ? "Disconnect"
                  : pane.connectionState === "pendingSecrets" || sandbox === "sandbox-session"
                    ? "Resume"
                    : sandbox === "sandbox-check"
                      ? "Run check again"
                      : sandbox === "sandbox-cursor-login"
                        ? "Restart sign-in"
                        : "Reconnect"}
              </button>
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onSplit();
                }}
                className="rounded-control border border-slate-700 px-3 py-1.5 text-xs text-slate-200 transition hover:border-slate-500 hover:text-white"
              >
                Split
              </button>
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onClose();
                }}
                className="rounded-control border border-rose-500/40 px-3 py-1.5 text-xs text-rose-200 transition hover:border-rose-400 hover:text-white"
              >
                Close
              </button>
            </div>
          </header>
          <p className="sr-only" aria-live="polite" aria-atomic="true">
            {statusAnnouncement}
          </p>
          {/* #510: the alert role only in the active pane, so an error in a
              background split pane does not interrupt what the user is doing;
              the banner stays visible either way. */}
          {pane.connectionState === "error" &&
          pane.connectionError &&
          pane.connectionError !== dismissedError &&
          // #510: an unavailable runtime has its own banner below, with the
          // same message; showing both would announce it twice.
          !(runtimeStatusMessage && !runtimeStatusMessage.available) ? (
            <div role={paneAnnounces ? "alert" : undefined} className="flex flex-wrap items-center justify-between gap-2 border-b border-rose-400/20 bg-rose-400/10 px-4 py-2 text-xs text-rose-100">
              <p className="font-medium">Connection failed: {pane.connectionError}</p>
              <div className="flex items-center gap-2">
                {host.protocol === "ssh" ? (
                  <Link
                    to={`/hosts?edit=${encodeURIComponent(host.id)}`}
                    onClick={(event) => event.stopPropagation()}
                    className="rounded-control border border-rose-300/50 px-3 py-1 text-xs text-rose-50 transition hover:border-rose-200"
                  >
                    Edit host
                  </Link>
                ) : null}
                <button
                  type="button"
                  aria-label="Dismiss error notice"
                  title="Dismiss error notice"
                  onClick={(event) => {
                    event.stopPropagation();
                    setDismissedError(pane.connectionError ?? null);
                  }}
                  className="rounded-control border border-rose-300/50 px-3 py-1 text-xs text-rose-50 transition hover:border-rose-200"
                >
                  Dismiss
                </button>
              </div>
            </div>
          ) : null}
          {pane.connectionState === "disconnected" && isReconnectGiveUpNotice(pane.connectionError) ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-400/20 bg-amber-400/10 px-4 py-2 text-xs text-amber-100">
              <p className="font-medium">{pane.connectionError}</p>
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  toggleConnectionRef.current();
                }}
                className="rounded-control border border-amber-300/50 px-3 py-1 text-xs text-amber-50 transition hover:border-amber-200"
              >
                Retry
              </button>
            </div>
          ) : null}
          {runtimeStatusMessage && !runtimeStatusMessage.available ? (
            <div role={paneAnnounces ? "alert" : undefined} className="border-b border-rose-400/20 bg-rose-400/10 px-4 py-2 text-xs text-rose-100">
              <p>{runtimeStatusMessage.message}</p>
              {runtimeStatusMessage.installHint ? (
                <p className="mt-1 text-rose-100/80">{runtimeStatusMessage.installHint}</p>
              ) : null}
            </div>
          ) : null}
          <div className="relative min-h-0 flex-1">
            <div ref={containerRef} className="absolute inset-3" />
            <TerminalContextMenu
              position={contextMenu?.position ?? null}
              hasSelection={contextMenu?.hasSelection ?? false}
              onCopy={() => {
                if (terminalRef.current) copyTerminalSelection(terminalRef.current, showClipboardNotice);
              }}
              onPaste={() => {
                if (terminalRef.current) {
                  pasteIntoTerminal(terminalRef.current, showClipboardNotice, (text) =>
                    evaluateTerminalPaste(terminalRef.current!, text, onPasteRequest, !sandbox)
                  );
                }
              }}
              onPreviousCommand={() => commandJumpsRef.current?.previous()}
              onNextCommand={() => commandJumpsRef.current?.next()}
              onClear={() => terminalRef.current?.clear()}
              onClose={closeContextMenu}
            />
            <p
              role="status"
              aria-live="polite"
              className={cn(
                "pointer-events-none absolute bottom-3 right-3 z-10 rounded-xl border border-slate-700 bg-slate-950/95 px-3 py-1.5 text-xs text-slate-200 shadow-lg transition-opacity",
                clipboardNotice ? "opacity-100" : "opacity-0"
              )}
            >
              {clipboardNotice?.text ?? ""}
            </p>
            {searchOpen ? (
              <div
                className="absolute inset-x-3 top-3 z-10 flex flex-wrap items-center gap-2 rounded-control border border-slate-700 bg-slate-950/95 px-3 py-2 shadow-lg shadow-slate-950/40 backdrop-blur"
                onClick={(event) => event.stopPropagation()}
              >
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      closeSearch();
                      return;
                    }
                    if (event.key === "Enter") {
                      event.preventDefault();
                      advanceSearchMatch(event.shiftKey ? -1 : 1);
                      return;
                    }
                    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "g") {
                      event.preventDefault();
                      advanceSearchMatch(event.shiftKey ? -1 : 1);
                    }
                  }}
                  placeholder="Find in scrollback"
                  aria-label="Find in terminal scrollback"
                  className="min-w-0 flex-1 basis-32 rounded-control border border-slate-700 bg-slate-900/80 px-2 py-1 text-sm text-slate-100 outline-none transition focus:border-emerald-400/60"
                />
                <span className="min-w-[60px] text-center text-[11px] tabular-nums text-slate-400">
                  {searchQuery
                    ? searchMatches.length === 0
                      ? "no match"
                      : `${searchActiveIndex + 1}/${searchMatches.length}`
                    : "—"}
                </span>
                <button
                  type="button"
                  onClick={() => advanceSearchMatch(-1)}
                  disabled={searchMatches.length === 0}
                  title="Previous match (Shift+Enter or ⇧⌘G)"
                  aria-label="Previous match"
                  className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-200 transition hover:border-slate-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                >
                  ↑
                </button>
                <button
                  type="button"
                  onClick={() => advanceSearchMatch(1)}
                  disabled={searchMatches.length === 0}
                  title="Next match (Enter or ⌘G)"
                  aria-label="Next match"
                  className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-200 transition hover:border-slate-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                >
                  ↓
                </button>
                <button
                  type="button"
                  onClick={() => setSearchCaseSensitive((value) => !value)}
                  title={searchCaseSensitive ? "Case-sensitive (click to disable)" : "Case-insensitive (click to enable)"}
                  aria-label="Toggle case sensitivity"
                  aria-pressed={searchCaseSensitive}
                  className={cn(
                    "rounded-md border px-2 py-1 text-xs transition",
                    searchCaseSensitive
                      ? "border-emerald-400/60 bg-emerald-400/10 text-emerald-100"
                      : "border-slate-700 text-slate-300 hover:border-slate-500 hover:text-white"
                  )}
                >
                  Aa
                </button>
                <button
                  type="button"
                  onClick={closeSearch}
                  title="Close search (Esc)"
                  aria-label="Close search"
                  className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-200 transition hover:border-slate-500 hover:text-white"
                >
                  ✕
                </button>
              </div>
            ) : null}
          </div>
        </section>
        {pendingLink ? (
          <LinkConfirmation
            link={pendingLink}
            onClose={() => {
              setPendingLink(null);
              terminalRef.current?.focus();
            }}
          />
        ) : null}
        <PasteConfirmation
          request={pendingPaste}
          broadcastReceivers={broadcastReceivers}
          onCancel={() => {
            setPendingPaste(null);
            terminalRef.current?.focus();
          }}
          onConfirm={() => {
            const held = pendingPaste;
            setPendingPaste(null);
            if (held) {
              // The held text, not a fresh clipboard read.
              terminalRef.current?.paste(held.text);
              terminalRef.current?.focus();
            }
          }}
        />
        </>
  );
}
