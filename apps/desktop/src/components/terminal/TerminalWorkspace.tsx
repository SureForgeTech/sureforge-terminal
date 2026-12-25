import {
  type CSSProperties,
  type ReactNode,
  type Ref,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useSessions } from "../../hooks/useSessions";
import { isTauriRuntime } from "../../lib/backend-runtime";
import { launchHostSession } from "../../lib/launch-host-session";
import { sandboxProtocol } from "../../lib/sandbox-targets";
import { cn, describeHostRuntime, formatHostAddress } from "../../lib/utils";
import { SESSION_DETAILS_WIDTH } from "../../lib/panel-widths";
import { PanelResizeHandle } from "../layout/PanelResizeHandle";
import { useAppStore } from "../../store/app-store";
import { useAppControlStore } from "../../store/app-control-store";
import { useHostsStore } from "../../store/hosts-store";
import { useCloseGuardStore } from "../../store/close-guard-store";
import {
  countBroadcastSenders,
  hasBroadcastSender,
  subscribeBroadcastSenders,
  useBroadcastStore,
} from "../../store/broadcast-store";
import { useSessionsStore } from "../../store/sessions-store";
import { hostSupportsPortForwarding, type HostRecord } from "../../types/host";
import { formatSessionConnectionState } from "../../types/session";
import { ErrorBoundary, ScopedErrorFallback } from "../ErrorBoundary";
import { EmptyState } from "../common/EmptyState";
import { PortForwardPanel } from "./PortForwardPanel";
import { isBroadcastButtonDisabled, useBroadcastMembership } from "./broadcast-membership";
import { selectLiveBroadcastPanes } from "./broadcast-participants";
import { SandboxWorkspaceDetails } from "./SandboxWorkspaceDetails";
import { focusActiveTerminal, keyboardIsFree } from "./focus-active-terminal";
import { SplitLayout } from "./SplitLayout";
import { TerminalPane } from "./TerminalPane";
import { QuickConnectPanel } from "./QuickConnectPanel";
import { TabContextMenu, type TabContextMenuPayload } from "./TabContextMenu";
import { TerminalTabView } from "./TerminalTabView";
import { useLaunchHostFromUrl } from "./use-launch-host-from-url";

// Keep this threshold in step with the overlay rule in globals.css.
const narrowSessionWorkspace = "(max-width: 1199px)";

function readNarrowSessionWorkspace() {
  return window.matchMedia?.(narrowSessionWorkspace).matches ?? false;
}

function subscribeToSessionWidth(onChange: () => void) {
  const media = window.matchMedia?.(narrowSessionWorkspace);
  media?.addEventListener("change", onChange);
  return () => media?.removeEventListener("change", onChange);
}

interface TerminalWorkspaceProps {
  launchHost?: HostRecord;
  requestedTabId: string | null;
  visible: boolean;
}

export function TerminalWorkspace({ launchHost, requestedTabId, visible }: TerminalWorkspaceProps) {
  const { tabs, panes, hosts, activeTab } = useSessions();
  const detailsPreference = useAppStore((state) => state.sessionDetailsOpen);
  const setShowDetails = useAppStore((state) => state.setSessionDetailsOpen);
  const narrowWorkspace = useSyncExternalStore(subscribeToSessionWidth, readNarrowSessionWorkspace, () => false);
  const terminalFocus = useAppStore((state) => state.terminalFocus);
  const detailsWidth = useAppStore((state) => state.sessionDetailsWidth);
  const setDetailsWidth = useAppStore((state) => state.setSessionDetailsWidth);
  const [previewDetailsWidth, setPreviewDetailsWidth] = useState<number | null>(null);
  const showDetails = !terminalFocus && (detailsPreference ?? false);
  const panelWidth = previewDetailsWidth ?? detailsWidth ?? (narrowWorkspace ? 288 : SESSION_DETAILS_WIDTH.default);
  const detailsTriggerRef = useRef<HTMLButtonElement>(null);
  const detailsCloseRef = useRef<HTMLButtonElement>(null);
  const [visitedTabIds, setVisitedTabIds] = useState<string[]>([]);
  // Mount a tab only after its first visit, then retain its xterm buffer and stream
  // while another tab is visible. Closing the tab still unmounts its panes.
  if (activeTab && !visitedTabIds.includes(activeTab.id)) {
    setVisitedTabIds([...visitedTabIds.filter((id) => tabs.some((tab) => tab.id === id)), activeTab.id]);
  }
  const detailsId = useId();
  const tabIdPrefix = useId();
  const panelId = useId();
  // T08: right-click context menu for tabs. The payload holds the
  // clicked tab id + cursor coordinates so the menu renders at the
  // press point. null = closed.
  const [tabMenu, setTabMenu] = useState<TabContextMenuPayload | null>(null);
  if (!visible && tabMenu) {
    setTabMenu(null);
  }
  const duplicateSession = useSessionsStore((state) => state.duplicateSession);
  // Broadcast: what you type goes to every pane taking part, so the same
  // command can be run on several hosts at once. It is off by default.
  const setBroadcastEnabled = useBroadcastStore((state) => state.setEnabled);
  const setBroadcastPanes = useBroadcastStore((state) => state.setAllPanes);
  // The broadcast reaches the PANES that are actually live: a pane whose
  // session is connected and whose terminal is on screen. A restored tab
  // that is not open, a pane still waiting for a secret and a mock session
  // are not taking part, and neither is a pane whose session has dropped.
  const sessionPanes = useSessionsStore((state) => state.panes);
  const senderCount = useSyncExternalStore(
    subscribeBroadcastSenders,
    countBroadcastSenders
  );
  const livePaneIds = useMemo(
    () => {
      // Without a registered terminal there is nothing that can receive a
      // broadcast, whatever the sessions say.
      if (!visible || senderCount === 0) {
        return [];
      }
      return selectLiveBroadcastPanes(
        sessionPanes,
        (paneId) => Boolean(activeTab?.paneIds.includes(paneId)) && hasBroadcastSender(paneId)
      );
    },
    [activeTab?.paneIds, sessionPanes, senderCount, visible]
  );
  // The membership follows the live panes: a session that opens joins the
  // broadcast, and a session that closes leaves it. Without this the banner
  // would count a session the broadcast does not reach.
  const { broadcastEnabled, broadcastPaneIds } = useBroadcastMembership(livePaneIds);
  const selectTab = useSessionsStore((state) => state.selectTab);
  const splitTab = useSessionsStore((state) => state.splitTab);
  const closePane = useSessionsStore((state) => state.closePane);
  const selectPane = useSessionsStore((state) => state.selectPane);
  const setSplitDirection = useSessionsStore((state) => state.setSplitDirection);
  const setSplitRatio = useSessionsStore((state) => state.setSplitRatio);
  const reorderTab = useSessionsStore((state) => state.reorderTab);
  const requestTabClose = useCloseGuardStore((state) => state.requestTabClose);
  const allHosts = useHostsStore((state) => state.hosts);
  const appControlNotices = useAppControlStore((state) => state.notices);
  const dismissAppControlNotice = useAppControlStore((state) => state.dismissNotice);

  // A launch-host selection opens through the shared flow so the trust and
  // sign-in check runs first; the relaunch guard lives in the hook.
  useLaunchHostFromUrl(launchHost, tabs, selectTab);

  // A terminal that opens or comes to the front takes the keyboard, so typing
  // works at once. While the command palette or the shortcut list is open this
  // waits for it to close; any other dialog keeps the keyboard.
  const activePaneId = activeTab?.activePaneId;
  const keyboardDialogOpen = useAppStore((state) => state.commandPaletteOpen || state.cheatsheetOpen);
  const focusedPaneIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!visible || !activePaneId || focusedPaneIdRef.current === activePaneId) return;
    if (keyboardDialogOpen || document.querySelector('[aria-modal="true"]')) return;
    focusedPaneIdRef.current = activePaneId;
    if (keyboardIsFree()) focusActiveTerminal();
  }, [activePaneId, keyboardDialogOpen, visible]);

  const connectFromQuickConnect = async (host: HostRecord, newTab = false) => {
    const result = await launchHostSession(host, newTab ? { newTab: true } : undefined);
    if (!result.ok && result.errorMessage) {
      console.warn(`[sessions:quick-connect] ${result.errorMessage}`);
    }
  };

  if (!activeTab) {
    return (
      <EmptyState
        title="No active terminal sessions"
        description={`${isTauriRuntime() ? "Press ⌘T for a shell on this Mac, or open a host." : "Open a host to start a session."} Your tabs and split panes come back the next time you start the app.`}
      />
    );
  }

  const activeHost = hosts[activeTab.hostId];
  const activeSandbox = sandboxProtocol(activeTab.hostId);
  const activePane = panes[activeTab.activePaneId];
  const activeAppControlNotice = appControlNotices[activeTab.id];
  // A history entry can select a different tab after the workspace becomes visible.
  const returnFocusTab = tabs.find(({ id }) => id === requestedTabId) ?? activeTab;

  // T08 actions — Close others / Close to the right are derived from
  // the current tabs array. We snapshot the array before iterating so
  // each closeTab call sees consistent indices (the store sorts/reflows
  // on each call). All paths route through the transfer close guard:
  // tabs with active transfers park behind a confirmation dialog instead
  // of closing silently.
  const closeSingleTab = (tabId: string) => requestTabClose([tabId]);
  const closeOthers = (keepTabId: string) => {
    requestTabClose(tabs.filter((tab) => tab.id !== keepTabId).map((tab) => tab.id));
  };
  const closeToRight = (anchorTabId: string) => {
    const snapshot = [...tabs];
    const anchorIndex = snapshot.findIndex((tab) => tab.id === anchorTabId);
    if (anchorIndex < 0) {
      return;
    }
    requestTabClose(snapshot.slice(anchorIndex + 1).map((tab) => tab.id));
  };
  const duplicateByTabId = (tabId: string) => {
    const tab = tabs.find((entry) => entry.id === tabId);
    if (!tab) {
      return;
    }
    const host = hosts[tab.hostId];
    if (host) {
      duplicateSession(host);
    }
  };

  return (
    <section className="flex h-full min-h-0 flex-col gap-1.5">
      <div className="tw-session-bar">
        <TerminalTabView
          tabs={tabs}
          panes={panes}
          notices={appControlNotices}
          idPrefix={tabIdPrefix}
          panelId={panelId}
          activeTabId={activeTab.id}
          onSelect={selectTab}
          onPointerSelect={focusActiveTerminal}
          onClose={closeSingleTab}
          onReorder={reorderTab}
          onContextMenu={(tabId, x, y) => setTabMenu({ tabId, x, y })}
        />
        <div role="group" aria-label="Session actions" className="flex shrink-0 items-center gap-0.5">
          <SessionAction
            label={broadcastEnabled ? "Broadcast on" : "Broadcast"}
            title={
              broadcastEnabled
                ? "Turn the broadcast off"
                : livePaneIds.length < 2
                  ? "Open a second session to broadcast input to"
                  : "Send what you type to every open session"
            }
            pressed={broadcastEnabled}
            // The two-session rule applies to turning the broadcast ON.
            // While it is on, the button stays usable: a pane that
            // closed must not leave the user unable to turn it off.
            disabled={isBroadcastButtonDisabled(broadcastEnabled, livePaneIds.length)}
            onClick={() => {
              const next = !broadcastEnabled;
              // Turning it on sends to every live pane; turning it off
              // empties the set, so a later broadcast never reaches a
              // session the user has closed.
              if (next) {
                setBroadcastPanes(livePaneIds);
              }
              setBroadcastEnabled(next);
            }}
          >
            <circle cx="8" cy="8" r="1.4" fill="currentColor" stroke="none" />
            <path d="M5.2 5.2a4 4 0 0 0 0 5.6M10.8 5.2a4 4 0 0 1 0 5.6M3.1 3.1a7 7 0 0 0 0 9.8M12.9 3.1a7 7 0 0 1 0 9.8" />
          </SessionAction>
          <SessionAction
            label="Duplicate tab"
            disabled={!activeHost}
            onClick={() => {
              if (activeHost) {
                duplicateSession(activeHost);
              }
            }}
          >
            <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
            <path d="M10.5 2.5H4A1.5 1.5 0 0 0 2.5 4v6.5" />
          </SessionAction>
          <SessionAction
            label={activeTab.splitDirection === "vertical" ? "Horizontal split" : "Vertical split"}
            onClick={() =>
              setSplitDirection(
                activeTab.id,
                activeTab.splitDirection === "vertical" ? "horizontal" : "vertical"
              )
            }
          >
            <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
            <path d={activeTab.splitDirection === "vertical" ? "M2 8h12" : "M8 2.5v11"} />
          </SessionAction>
          <SessionAction
            label="Add pane"
            disabled={!activeHost}
            onClick={() => {
              if (activeHost) {
                splitTab(activeTab.id, activeHost);
              }
            }}
          >
            <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
            <path d="M8 5.5v5M5.5 8h5" />
          </SessionAction>
          {!showDetails && !terminalFocus ? (
            <SessionAction
              label="Show session details"
              buttonRef={detailsTriggerRef}
              expanded={false}
              controls={detailsId}
              onClick={() => {
                setShowDetails(true);
                window.requestAnimationFrame(() => detailsCloseRef.current?.focus());
              }}
            >
              <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
              <path d="M10 2.5v11" />
            </SessionAction>
          ) : null}
        </div>
      </div>
      <TabContextMenu
        payload={tabMenu}
        onClose={() => setTabMenu(null)}
        onCloseTab={closeSingleTab}
        onCloseOthers={closeOthers}
        onCloseToRight={closeToRight}
        onDuplicate={duplicateByTabId}
      />

      {activeAppControlNotice ? (
        <div
          role="status"
          aria-label="Notice requested by another app"
          className="tw-app-control-notice flex items-start gap-3 rounded-[14px] px-3 py-2 text-sm"
        >
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold uppercase tracking-wide text-[color:var(--shell-muted)]">
              Requested by another app
            </p>
            <p className="mt-0.5 break-all whitespace-pre-wrap font-mono text-[color:var(--shell-text)]">
              {activeAppControlNotice.text}
            </p>
          </div>
          <button
            type="button"
            onClick={() => dismissAppControlNotice(activeTab.id)}
            aria-label="Dismiss notice requested by another app"
            className="tw-workspace-action shrink-0"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {broadcastEnabled ? (
        <div
          role="status"
          className="rounded-[14px] border border-amber-400/50 bg-amber-400/10 px-3 py-2 text-sm text-amber-100"
        >
          Broadcast is on: what you type goes to every open session ({broadcastPaneIds.length}). Turn
          it off to type into one session again.
        </div>
      ) : null}

      <div
        className={cn("tw-session-workspace", !showDetails && "tw-session-workspace-wide")}
        style={{ "--details-width": `${panelWidth}px` } as CSSProperties}
      >
        <div
          id={panelId}
          role="tabpanel"
          aria-labelledby={`${tabIdPrefix}-${activeTab.id}`}
          className="tw-terminal-main flex min-h-0 min-w-0 flex-col overflow-auto"
        >
          {tabs.filter((tab) => visitedTabIds.includes(tab.id)).map((tab) => {
            const paneVisible = visible && tab.id === activeTab.id;
            return (
              <div
                key={tab.id}
                hidden={!paneVisible}
                className={paneVisible ? "flex min-h-0 min-w-0 flex-1 flex-col" : undefined}
              >
                <SplitLayout
                  direction={tab.splitDirection}
                  splitRatio={tab.splitRatio}
                  onSplitRatioChange={(next) => setSplitRatio(tab.id, next)}
                  panes={tab.paneIds.flatMap((paneId) => {
                    const pane = panes[paneId];
                    const host = pane && hosts[pane.hostId];
                    if (!host) return [];
                    return (
                      <ErrorBoundary
                        key={pane.id}
                        fallback={(error, retry) => <ScopedErrorFallback error={error} onRetry={retry} />}
                      >
                        <TerminalPane
                          host={host}
                          pane={pane}
                          active={paneVisible && tab.activePaneId === pane.id}
                          visible={paneVisible}
                          workspaceVisible={visible}
                          restoreFocusOnReturn={tab.id === returnFocusTab.id && pane.id === returnFocusTab.activePaneId}
                          onActivate={() => selectPane(tab.id, pane.id)}
                          onSplit={() => splitTab(tab.id, host)}
                          onClose={() => closePane(tab.id, pane.id)}
                        />
                      </ErrorBoundary>
                    );
                  })}
                />
              </div>
            );
          })}
        </div>

        {showDetails ? (
          <PanelResizeHandle
            side="right" label="Resize session details" controls={detailsId}
            width={panelWidth} min={SESSION_DETAILS_WIDTH.min} max={SESSION_DETAILS_WIDTH.max}
            onPreview={setPreviewDetailsWidth} onChange={setDetailsWidth}
          />
        ) : null}
        <aside
          id={detailsId}
          aria-label="Session details"
          hidden={!showDetails}
          className="tw-session-details"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="min-w-0 truncate text-base font-semibold text-slate-50">{activeHost?.label}</h3>
            <button
              type="button"
              ref={detailsCloseRef}
              aria-label="Hide session details"
              aria-expanded="true"
              aria-controls={detailsId}
              title="Hide session details"
              onClick={() => {
                setShowDetails(false);
                window.requestAnimationFrame(() => detailsTriggerRef.current?.focus());
              }}
              className="tw-workspace-action shrink-0"
            >
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor">
                <path d="m6 4 4 4-4 4" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </div>
          <p className="mt-0.5 text-sm text-slate-400">
            {activeHost ? (sandboxProtocol(activeHost.id) ? "SureForge Sandbox" : formatHostAddress(activeHost)) : "No active host"}
          </p>

          {activePane ? (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span
                role="status"
                className="inline-flex items-center gap-1.5 rounded-full border border-slate-700 px-2 py-0.5 text-[11px] text-slate-200"
              >
                <span
                  aria-hidden="true"
                  className={
                    activePane.connectionState === "connected"
                      ? "h-1.5 w-1.5 rounded-full bg-emerald-300"
                      : activePane.connectionState === "error"
                        ? "h-1.5 w-1.5 rounded-full bg-rose-300"
                        : "h-1.5 w-1.5 rounded-full bg-amber-300"
                  }
                />
                {formatSessionConnectionState(activePane.connectionState)}
              </span>
            </div>
          ) : null}
          {activePane?.connectionError ? (
            <p role="alert" className="mt-1 break-words text-xs text-rose-200">
              {activePane.connectionError}
            </p>
          ) : null}
          <QuickConnectPanel
            hosts={allHosts}
            onConnect={(host) => void connectFromQuickConnect(host)}
            onNewTab={(host) => void connectFromQuickConnect(host, true)}
          />
          {activeHost ? (
            <p className="mt-1 text-footnote text-slate-400">{activeSandbox ? "Uses the installed oss-lane launcher" : describeHostRuntime(activeHost)}</p>
          ) : null}
          {activeHost && activeSandbox ? (
            <SandboxWorkspaceDetails conversation={activeHost.sandboxConversation} protocol={activeSandbox} />
          ) : null}

          <PortForwardPanel
            key={activePane?.id ?? "no-pane"}
            sessionId={activePane?.backendSessionId}
            disabled={
              activePane?.connectionState !== "connected" ||
              !activeHost ||
              !hostSupportsPortForwarding(activeHost.protocol)
            }
          />
        </aside>
      </div>
    </section>
  );
}

/** One icon button at the right of the tab strip. Its label is also its tooltip. */
function SessionAction({
  label,
  title = label,
  buttonRef,
  pressed,
  expanded,
  controls,
  disabled,
  onClick,
  children,
}: {
  label: string;
  title?: string;
  buttonRef?: Ref<HTMLButtonElement>;
  pressed?: boolean;
  expanded?: boolean;
  controls?: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label={label}
      title={title}
      aria-pressed={pressed}
      aria-expanded={expanded}
      aria-controls={controls}
      disabled={disabled}
      onClick={onClick}
      className="tw-session-action"
    >
      <svg
        aria-hidden="true"
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {children}
      </svg>
    </button>
  );
}
