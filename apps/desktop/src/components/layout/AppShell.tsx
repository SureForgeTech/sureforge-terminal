import { ErrorBoundary, ScopedErrorFallback } from "../ErrorBoundary";
import { type ReactNode, useEffect, useState } from "react";
import { Outlet, useLocation, useMatch, useNavigate } from "react-router-dom";
import { useAppShellTheme } from "../../hooks/useAppShellTheme";
import { useAppControlRequests } from "../../hooks/useAppControlRequests";
import { useAutoUpdateCheck } from "../../hooks/useAutoUpdateCheck";
import { useCommandPalette } from "../../hooks/useCommandPalette";
import { useCommandPaletteFocus } from "../../hooks/useCommandPaletteFocus";
import { useDisconnectNotifications } from "../../hooks/useDisconnectNotifications";
import { useDockBadgeSync } from "../../hooks/useDockBadgeSync";
import { useSandboxAttention } from "../../hooks/useSandboxAttention";
import { useSandboxSessionsSync } from "../../hooks/useSandboxSessionsSync";
import { useKeyboardCheatsheet } from "../../hooks/useKeyboardCheatsheet";
import { KeyboardCheatsheet } from "../common/KeyboardCheatsheet";
import { FirstRunTour } from "../common/FirstRunTour";
import { isTauriRuntime } from "../../lib/backend-runtime";
import { navigationItems } from "../../lib/navigation";
import { openLocalTerminalTab } from "../../lib/open-local-terminal";
import { MENU_EVENT_NAME } from "../../lib/tauri-events";
import { formatPrimaryShortcut, isPrimaryShortcut } from "../../lib/shortcuts";
import { cn } from "../../lib/utils";
import { useAppStore } from "../../store/app-store";
import {
  acknowledgeWindowCloseRequest,
  setCloseGuardReady,
  useCloseGuardStore,
  WINDOW_CLOSE_REQUESTED_EVENT,
} from "../../store/close-guard-store";
import { useHostsStore } from "../../store/hosts-store";
import { useSandboxSessionsStore } from "../../store/sandbox-sessions-store";
import { useSessionsStore } from "../../store/sessions-store";
import { AgentSessionsDialog } from "../terminal/AgentSessionsDialog";
import { SandboxAttentionNotice } from "./SandboxAttentionNotice";
import { hasActiveTransfers, useTransfersStore } from "../../store/transfers-store";
import { formatHostProtocol, type HostProtocol } from "../../types/host";
import { PreviewBanner } from "../common/PreviewBanner";
import { DemoModeBanner } from "../common/DemoModeBanner";
import { AppControlDialog } from "../common/AppControlDialog";
import { CloseGuardDialog } from "../common/CloseGuardDialog";
import { ConnectErrorBanner } from "../common/ConnectErrorBanner";
import { setAppControlNavigator } from "../../lib/app-control/navigation";
import { ToastViewport } from "../common/ToastViewport";
import { UpdateAvailableBanner } from "../common/UpdateAvailableBanner";
import { SessionRestoreManager } from "../terminal/SessionRestoreManager";
import { CommandPaletteDialog } from "./CommandPaletteDialog";
import { Sidebar } from "./Sidebar";
import { useCommandPaletteRows } from "./use-command-palette-rows";
import { errorMessageFromUnknown } from "../../lib/error-message";

export const APP_TITLE = "Terminal Workspace";

/**
 * Title for the document and the native window: the product name, qualified
 * by the active session when there is one. #445: this used to prefix the
 * retired pre-rename codename, which overwrote the `productName` restored in
 * tauri.conf.json the moment React mounted.
 */
export function formatAppTitle(host: { label: string; protocol: HostProtocol } | undefined): string {
  return host ? `${APP_TITLE} — ${host.label} (${formatHostProtocol(host.protocol)})` : APP_TITLE;
}

interface AppShellProps {
  renderSessions?: (visible: boolean) => ReactNode;
}

export function AppShell({ renderSessions }: AppShellProps) {
  useAppShellTheme();
  const sidebarCollapsed = useAppStore((state) => state.sidebarCollapsed);
  const setSidebarCollapsed = useAppStore((state) => state.setSidebarCollapsed);
  const terminalFocus = useAppStore((state) => state.terminalFocus);
  const setTerminalFocus = useAppStore((state) => state.setTerminalFocus);
  useCommandPalette();
  // #726: a palette that closes without a choice gives the keyboard back to
  // where it came from.
  useCommandPaletteFocus();
  useKeyboardCheatsheet();
  const { pendingCount, firstPendingTab } = useDockBadgeSync();
  useDisconnectNotifications();
  // T19 audit fix: one-shot auto-check on launch, unless turned off in
  // Settings. UpdateAvailableBanner below shows what it finds.
  useAutoUpdateCheck();
  // #765: deep-link URLs from the native shell reach the app-control channel.
  useAppControlRequests();

  const location = useLocation();
  const sessionsVisible = useMatch("/sessions") !== null;
  useSandboxSessionsSync(sessionsVisible);
  useSandboxAttention();
  const agentSessionsOpen = useSandboxSessionsStore((state) => state.listOpen);
  const setAgentSessionsOpen = useSandboxSessionsStore((state) => state.setListOpen);
  const toggleSidebar = (collapsed: boolean) => {
    setSidebarCollapsed(collapsed);
    window.requestAnimationFrame(() => {
      document.getElementById(collapsed ? "show-workspace-sidebar" : "hide-workspace-sidebar")?.focus();
    });
  };
  const [sessionsVisited, setSessionsVisited] = useState(false);
  if (sessionsVisible && !sessionsVisited) {
    setSessionsVisited(true);
  }
  const navigate = useNavigate();
  const palette = useCommandPaletteRows();
  const { setPaletteQuery, setPaletteSelectedIndex, inputRef, activeSessionTab } = palette;
  const requestTabClose = useCloseGuardStore((state) => state.requestTabClose);
  const hosts = useHostsStore((state) => state.hosts);
  const sessionTabs = useSessionsStore((state) => state.tabs);
  const hasSessions = sessionTabs.length > 0;
  const terminalFocused = sessionsVisible && terminalFocus && hasSessions;
  useEffect(() => {
    if (!hasSessions && terminalFocus) setTerminalFocus(false);
  }, [hasSessions, terminalFocus, setTerminalFocus]);
  const activeSessionTabId = useSessionsStore((state) => state.activeTabId);
  const selectSessionTab = useSessionsStore((state) => state.selectTab);
  const duplicateSession = useSessionsStore((state) => state.duplicateSession);
  const activeItem =
    navigationItems.find((item) => location.pathname.startsWith(item.path)) ?? navigationItems[0];
  const commandPaletteOpen = useAppStore((state) => state.commandPaletteOpen);
  const openCommandPalette = useAppStore((state) => state.openCommandPalette);
  const closeCommandPalette = useAppStore((state) => state.closeCommandPalette);
  const workspaceDensity = useAppStore((state) => state.workspaceDensity);
  const sectionShortcutsEnabled = useAppStore((state) => state.sectionShortcutsEnabled);
  useEffect(() => {
    if (commandPaletteOpen) {
      // #257: this effect's primary job is the DOM focus — synchronising with an
      // external system, exactly what effects are for. The index reset rides
      // along because it must happen on open, and it is not redundant with the
      // query-change reset in useCommandPaletteRows: openCommandPalette only flips the open flag
      // (store/app-store.ts), so a palette closed with a query still in it
      // reopens with that query unchanged and no query-change to react to.
      // Runs once per open, not per keystroke.
      setPaletteSelectedIndex(0);
      inputRef.current?.focus();
    }
  }, [commandPaletteOpen, inputRef, setPaletteSelectedIndex]);

  const setWorkspaceDensity = useAppStore((state) => state.setWorkspaceDensity);
  // #765: app-control actions run outside React and navigate through this
  // registry after the person approves them.
  useEffect(() => {
    setAppControlNavigator((path) => navigate(path));
    return () => setAppControlNavigator(null);
  }, [navigate]);
  // ---- Native menu wiring -------------------------------------------------
  // The macOS application menu emits `terminal_workspace://menu-event` with a string
  // payload like "menu:nav-hosts". We translate each id into the same actions
  // that the in-app keyboard / palette already wire up. Browser preview has
  // no native menu, so this listener simply does not fire.
  // See parity-and-hardening-plan.md P1-UX4.
  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }
    let unlistenFn: (() => void) | undefined;
    let cancelled = false;

    const dispatchMenu = (id: string) => {
      switch (id) {
        case "menu:settings":
        case "menu:nav-settings":
          navigate("/settings");
          break;
        case "menu:nav-hosts":
          navigate("/hosts");
          break;
        case "menu:nav-sessions":
          navigate("/sessions");
          break;
        case "menu:nav-snippets":
          navigate("/snippets");
          break;
        case "menu:nav-keys":
          navigate("/keys");
          break;
        case "menu:nav-runbooks":
          navigate("/runbooks");
          break;
        case "menu:nav-transfers":
          navigate("/transfers");
          break;
        case "menu:nav-tunnels":
          navigate("/tunnels");
          break;
        case "menu:command-palette":
          openCommandPalette();
          break;
        case "menu:toggle-density":
          setWorkspaceDensity(workspaceDensity === "compact" ? "comfortable" : "compact");
          break;
        case "menu:next-tab":
        case "menu:prev-tab": {
          if (sessionTabs.length === 0) {
            break;
          }
          const currentIndex = sessionTabs.findIndex((tab) => tab.id === activeSessionTabId);
          const startIndex = currentIndex >= 0 ? currentIndex : 0;
          const direction = id === "menu:prev-tab" ? -1 : 1;
          const nextIndex =
            (startIndex + direction + sessionTabs.length) % sessionTabs.length;
          const nextTabId = sessionTabs[nextIndex]?.id;
          if (nextTabId) {
            selectSessionTab(nextTabId);
            navigate(`/sessions?tabId=${nextTabId}`, { replace: true });
          }
          break;
        }
        case "menu:new-tab":
          // A new tab is a new shell on this Mac, as in any terminal. Saved
          // hosts are a keystroke away in the command palette.
          void openLocalTerminalTab().then((path) => {
            if (path) navigate(path);
          });
          break;
        case "menu:duplicate-tab": {
          if (!activeSessionTab) {
            break;
          }
          const host = hosts.find((entry) => entry.id === activeSessionTab.hostId);
          if (host) {
            duplicateSession(host, host.label);
            navigate(`/sessions?tabId=${activeSessionTab.id}`);
          }
          break;
        }
        case "menu:close-tab": {
          if (activeSessionTab) {
            // UX-3: route through the transfer close guard instead of closing
            // directly, so ⌘W on a tab with an active download asks first.
            requestTabClose([activeSessionTab.id]);
            break;
          }
          // #UX-2: macOS convention — ⌘W closes the tab, and once no tabs
          // remain it closes the window. Previously the item silently did
          // nothing on an empty workspace. The native close interceptor
          // routes this window close through the same transfer guard
          // (CloseGuardDialog), so an active transfer still asks first.
          if (isTauriRuntime()) {
            void import("@tauri-apps/api/window")
              .then(({ getCurrentWindow }) => getCurrentWindow().close())
              .catch(() => {
                // Window API unavailable (unit tests, browser build) —
                // nothing to close anyway.
              });
          }
          break;
        }
        case "menu:import-ssh-config":
          // Routes the user to Hosts where the import button lives. A dedicated
          // imperative trigger is queued for P2.
          navigate("/hosts");
          break;
        default:
          // Unknown ids should be a no-op (forwards-compat for new menu
          // items added on the Rust side before the renderer learns about
          // them). Log only, do not throw.
          console.warn(`[terminal-workspace] unhandled menu id: ${id}`);
      }
    };

    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<string>(MENU_EVENT_NAME, (event) => {
          dispatchMenu(event.payload);
        })
      )
      .then((unlisten) => {
        if (cancelled) {
          unlisten();
          return;
        }
        unlistenFn = unlisten;
      })
      .catch(() => {
        // Tauri event API not available (browser preview) — listener silently
        // disabled.
      });

    return () => {
      cancelled = true;
      unlistenFn?.();
    };
  }, [
    activeSessionTab,
    activeSessionTabId,
    duplicateSession,
    hosts,
    navigate,
    openCommandPalette,
    requestTabClose,
    selectSessionTab,
    sessionTabs,
    setWorkspaceDensity,
    workspaceDensity,
  ]);

  // ---- UX-3 window close guard --------------------------------------------
  // The native shell intercepts the main window's CloseRequested, prevents
  // the close, and forwards it here. With no active transfers the window
  // closes immediately; otherwise the request parks behind a ConfirmDialog
  // (CloseGuardDialog) and only proceeds on explicit confirmation, which
  // holds the native one-shot close token (terminal_workspace_confirm_close_window).
  // The native side vetoes a close only while this effect has reported ready
  // (and times out an unacknowledged request), so if the shell fails to mount
  // or is replaced by the top-level ErrorBoundary the window still closes.
  // Browser preview has no native close interception, so it falls back to the
  // standard beforeunload prompt when transfers are active.
  useEffect(() => {
    if (!isTauriRuntime()) {
      const onBeforeUnload = (event: BeforeUnloadEvent) => {
        if (hasActiveTransfers(useTransfersStore.getState().queue)) {
          event.preventDefault();
        }
      };
      window.addEventListener("beforeunload", onBeforeUnload);
      return () => {
        window.removeEventListener("beforeunload", onBeforeUnload);
      };
    }

    let cancelled = false;
    let unlistenFn: (() => void) | undefined;

    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<number>(WINDOW_CLOSE_REQUESTED_EVENT, (event) => {
          // Acknowledge first: from here the user may take as long as they
          // need on the confirmation dialog.
          void acknowledgeWindowCloseRequest(event.payload);
          useCloseGuardStore.getState().handleWindowCloseRequest();
        })
      )
      .then((unlisten) => {
        if (cancelled) {
          unlisten();
          return;
        }
        unlistenFn = unlisten;
        void setCloseGuardReady(true);
      })
      .catch(() => {
        // Tauri event API not available — guard silently disabled.
      });

    return () => {
      cancelled = true;
      unlistenFn?.();
      if (unlistenFn) {
        void setCloseGuardReady(false);
      }
    };
  }, []);

  // Bind the macOS window title to the active session so the dock / Mission
  // Control / Cmd-Tab labels reflect what the user is currently looking at.
  // Falls back to the app name when there is no active session, and degrades
  // to document.title in the browser preview path. See parity-and-hardening
  // review §4.7.
  const activeSessionHostForTitle = (() => {
    const tab = sessionTabs.find((entry) => entry.id === activeSessionTabId) ?? sessionTabs[0];
    if (!tab) {
      return undefined;
    }
    return hosts.find((entry) => entry.id === tab.hostId);
  })();
  useEffect(() => {
    const nextTitle = formatAppTitle(activeSessionHostForTitle);

    document.title = nextTitle;

    if (!isTauriRuntime()) {
      return;
    }
    let cancelled = false;
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) => {
        if (cancelled) {
          return;
        }
        return getCurrentWindow().setTitle(nextTitle);
      })
      .catch((error: unknown) => {
        // #235: this used to swallow everything. The two causes named here are
        // genuinely benign, but an ACL denial is neither — it is a permanent
        // misconfiguration, and silence is why the window title never updated in
        // a packaged build for as long as it didn't. A cancelled effect is the
        // only case we can positively identify as expected, so report the rest.
        if (cancelled) {
          return;
        }
        // Log a flattened message, never the title or the raw error object. The
        // title carries the active host label, and a rejected IPC call can echo
        // its arguments back inside the error payload — logging the object whole
        // would reintroduce the leak by the back door. Tauri's ACL denial text
        // names the missing permission, which is the part worth having.
        const reason = errorMessageFromUnknown(error);
        console.error(
          `[terminal-workspace] window setTitle failed — if this names a permission, add it to capabilities/default.json: ${reason}`,
        );
      });
    return () => {
      cancelled = true;
    };
  }, [activeSessionHostForTitle]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const eventTarget = event.target;
      const targetIsEditable =
        eventTarget instanceof HTMLElement &&
        (eventTarget instanceof HTMLInputElement ||
          eventTarget instanceof HTMLTextAreaElement ||
          eventTarget.isContentEditable ||
          eventTarget.getAttribute("role") === "textbox");

      if (targetIsEditable) {
        return;
      }

      if (isPrimaryShortcut(event, "tab") && sessionTabs.length > 1) {
        event.preventDefault();
        const currentIndex = sessionTabs.findIndex((tab) => tab.id === activeSessionTabId);
        const startIndex = currentIndex >= 0 ? currentIndex : 0;
        const direction = event.shiftKey ? -1 : 1;
        const nextIndex = (startIndex + direction + sessionTabs.length) % sessionTabs.length;
        const nextTabId = sessionTabs[nextIndex]?.id;

        if (nextTabId) {
          selectSessionTab(nextTabId);
          setPaletteQuery("");
          navigate(`/sessions?tabId=${nextTabId}`, { replace: true });
          closeCommandPalette();
        }
        return;
      }

      if (!sectionShortcutsEnabled) {
        return;
      }

      const nextIndex = navigationItems.findIndex((_, index) =>
        isPrimaryShortcut(event, String(index + 1))
      );
      if (nextIndex === -1) {
        return;
      }

      event.preventDefault();
      setPaletteQuery("");
      closeCommandPalette();
      navigate(navigationItems[nextIndex].path);
    };

    window.addEventListener("keydown", onKeyDown);

    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [
    activeSessionTabId,
    closeCommandPalette,
    navigate,
    sectionShortcutsEnabled,
    selectSessionTab,
    sessionTabs,
    setPaletteQuery,
  ]);

  return (
    <div className="tw-shell flex h-screen w-screen overflow-hidden text-slate-100">
      <SessionRestoreManager />
      <Sidebar hidden={sidebarCollapsed || terminalFocused} onHide={() => toggleSidebar(true)} />
      <div className="flex min-w-0 flex-1 flex-col">
        <PreviewBanner />
        <DemoModeBanner />
        <ConnectErrorBanner />
        <UpdateAvailableBanner />
        <main className="min-h-0 flex-1">
          <div className="tw-workspace-panel flex h-full min-h-0 flex-col">
            <header
              className={cn(
                "tw-workspace-header flex items-center justify-between gap-3",
                sessionsVisible ? "min-h-9 px-2" : "min-h-11 px-4"
              )}
            >
              <div className="flex min-w-0 items-center gap-2">
                {sidebarCollapsed && !terminalFocused ? (
                  <button
                    id="show-workspace-sidebar"
                    type="button"
                    aria-label="Show sidebar"
                    aria-controls="workspace-navigation"
                    aria-expanded="false"
                    title="Show sidebar"
                    onClick={() => toggleSidebar(false)}
                    className="tw-workspace-action shrink-0"
                  >
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor">
                      <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
                      <path d="M6 3v10" />
                    </svg>
                  </button>
                ) : null}
                <h1 className="min-w-0 truncate text-sm font-semibold">{activeItem.label}</h1>
                {firstPendingTab ? (
                  <button
                    type="button"
                    className="tw-workspace-action shrink-0"
                    onClick={() => {
                      const { tabId, paneId } = firstPendingTab;
                      useSessionsStore.getState().selectPane(tabId, paneId);
                      selectSessionTab(tabId);
                      navigate(`/sessions?tabId=${tabId}`);
                    }}
                  >
                    {pendingCount === 1
                      ? "1 tab needs sign-in"
                      : `${pendingCount} tabs need sign-in`}
                  </button>
                ) : null}
                <SandboxAttentionNotice />
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {sessionsVisible && hasSessions ? (
                  <button
                    type="button"
                    aria-pressed={terminalFocused}
                    onClick={() => setTerminalFocus(!terminalFocused)}
                    className="tw-workspace-action"
                  >
                    {terminalFocused ? "Exit focus" : "Focus terminal"}
                  </button>
                ) : null}
                <button type="button" onClick={openCommandPalette} className="tw-palette-trigger">
                  <span>Command Palette</span>
                  <kbd>{formatPrimaryShortcut("k")}</kbd>
                </button>
              </div>
            </header>
            <FirstRunTour />
            <div
              className={cn(
                "min-h-0 flex-1 overflow-hidden",
                sessionsVisible ? "p-1.5" : workspaceDensity === "compact" ? "px-4 py-3" : "px-5 py-4"
              )}
            >
              {/* Keep the session views and their live streams attached while another module is open. */}
              {renderSessions && (sessionsVisible || sessionsVisited) ? (
                <div className="h-full min-h-0" hidden={!sessionsVisible}>
                  <ErrorBoundary
                    resetKey={sessionsVisible ? "sessions" : "hidden"}
                    fallback={(error, retry) => <ScopedErrorFallback error={error} onRetry={retry} />}
                  >
                    {renderSessions(sessionsVisible)}
                  </ErrorBoundary>
                </div>
              ) : null}
              {!sessionsVisible || !renderSessions ? (
                <ErrorBoundary
                  resetKey={location.pathname}
                  fallback={(error, retry) => <ScopedErrorFallback error={error} onRetry={retry} />}
                >
                  <Outlet />
                </ErrorBoundary>
              ) : null}
            </div>
          </div>
        </main>
      </div>

      {commandPaletteOpen ? (
        <CommandPaletteDialog {...palette} />
      ) : null}
      <CloseGuardDialog />
      <AppControlDialog />
      {agentSessionsOpen ? <AgentSessionsDialog onClose={() => setAgentSessionsOpen(false)} /> : null}
      <ToastViewport />
      <KeyboardCheatsheet />
    </div>
  );
}
