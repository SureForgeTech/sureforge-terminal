import { type CSSProperties, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useSessions } from "../../hooks/useSessions";
import { cn, describeHostRuntime, formatHostAddress } from "../../lib/utils";
import { SearchInput } from "../common/SearchInput";
import { buildHostSearchText } from "../../lib/utils";
import { openNewLocalTab } from "../../lib/launch-host-session";
import { SESSION_DETAILS_WIDTH } from "../../lib/panel-widths";
import { PanelResizeHandle } from "../layout/PanelResizeHandle";
import { useAppStore } from "../../store/app-store";
import { useHostsStore } from "../../store/hosts-store";
import { useCloseGuardStore } from "../../store/close-guard-store";
import {
  countBroadcastSenders,
  hasBroadcastSender,
  subscribeBroadcastSenders,
  useBroadcastStore,
} from "../../store/broadcast-store";
import { SESSION_TAB_TITLE_LIMIT, useSessionsStore } from "../../store/sessions-store";
import { formatSessionConnectionState } from "../../types/session";
import { hostSupportsPortForwarding, type HostRecord } from "../../types/host";
import { ErrorBoundary, ScopedErrorFallback } from "../ErrorBoundary";
import { EmptyState } from "../common/EmptyState";
import { Modal } from "../common/Modal";
import { PortForwardPanel } from "./PortForwardPanel";
import { isBroadcastButtonDisabled, useBroadcastMembership } from "./broadcast-membership";
import { selectLiveBroadcastPanes } from "./broadcast-participants";
import { SplitLayout } from "./SplitLayout";
import { TerminalPane } from "./TerminalPane";
import { TabContextMenu, type TabContextMenuPayload } from "./TabContextMenu";
import { TerminalTabView } from "./TerminalTabView";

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
  const { tabs, panes, hosts, activeTab, activePanes } = useSessions();
  const navigate = useNavigate();
  const focusNewTerminal = useLocation().state?.focusNewTerminal === true;
  const [quickConnectQuery, setQuickConnectQuery] = useState("");
  const detailsPreference = useAppStore((state) => state.sessionDetailsOpen);
  const setShowDetails = useAppStore((state) => state.setSessionDetailsOpen);
  const narrowWorkspace = useSyncExternalStore(subscribeToSessionWidth, readNarrowSessionWorkspace, () => false);
  const terminalFocus = useAppStore((state) => state.terminalFocus);
  const detailsWidth = useAppStore((state) => state.sessionDetailsWidth);
  const setDetailsWidth = useAppStore((state) => state.setSessionDetailsWidth);
  const [previewDetailsWidth, setPreviewDetailsWidth] = useState<number | null>(null);
  const showDetails = !terminalFocus && (detailsPreference ?? !narrowWorkspace);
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
  const [tabSearch, setTabSearch] = useState<string | null>(null);
  if (!visible && tabSearch !== null) setTabSearch(null);
  const [tabRename, setTabRename] = useState<{ id: string; title: string } | null>(null);
  if (!visible && tabMenu) {
    setTabMenu(null);
  }
  if (!visible && tabRename) {
    setTabRename(null);
  }
  const openSession = useSessionsStore((state) => state.openSession);
  const duplicateSession = useSessionsStore((state) => state.duplicateSession);
  const renameTab = useSessionsStore((state) => state.renameTab);
  const openLocalTab = () => {
    const tabId = openNewLocalTab();
    navigate(`/sessions?tabId=${tabId}`, { replace: true });
  };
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
  const selectWorkspaceTab = (id: string) => {
    selectTab(id);
    navigate(`/sessions?tabId=${id}`, { replace: true });
  };
  const splitTab = useSessionsStore((state) => state.splitTab);
  const closePane = useSessionsStore((state) => state.closePane);
  const selectPane = useSessionsStore((state) => state.selectPane);
  const setSplitDirection = useSessionsStore((state) => state.setSplitDirection);
  const setSplitRatio = useSessionsStore((state) => state.setSplitRatio);
  const reorderTab = useSessionsStore((state) => state.reorderTab);
  const requestTabClose = useCloseGuardStore((state) => state.requestTabClose);
  const allHosts = useHostsStore((state) => state.hosts);
  const matchingHosts = useMemo(() => {
    const normalizedQuery = quickConnectQuery.trim().toLowerCase();

    if (!normalizedQuery) {
      return allHosts;
    }

    return allHosts
      .filter((host) => buildHostSearchText(host).includes(normalizedQuery));
  }, [allHosts, quickConnectQuery]);
  const quickConnectHosts = matchingHosts.slice(0, quickConnectQuery.trim() ? 8 : 6);

  useEffect(() => {
    if (!launchHost) {
      return;
    }

    const existingTab = tabs.find((tab) => tab.hostId === launchHost.id);
    if (existingTab) {
      selectTab(existingTab.id);
      return;
    }

    openSession(launchHost);
  }, [launchHost, openSession, selectTab, tabs]);

  const closingFocusedTab = useRef<string | null>(null);
  const emptyLocalButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const closedId = closingFocusedTab.current;
    if (!closedId || tabs.some((tab) => tab.id === closedId)) return;
    closingFocusedTab.current = null;
    // A transfer dialog can keep focus while deciding whether to close.
    if (!visible || document.activeElement !== document.body) return;
    const nextFocus = activeTab
      ? document.getElementById(`${tabIdPrefix}-${activeTab.id}`)
      : emptyLocalButton.current;
    nextFocus?.focus();
  }, [activeTab, tabIdPrefix, tabs, visible]);

  if (!activeTab) {
    return (
      <EmptyState
        title="No active terminal sessions"
        description="Open a local terminal or connect to a host from the inventory."
        action={<button ref={emptyLocalButton} type="button" className="tw-workspace-action" onClick={openLocalTab}>Open local terminal</button>}
      />
    );
  }

  const activeHost = hosts[activeTab.hostId];
  const activePane = panes[activeTab.activePaneId];
  // A history entry can select a different tab after the workspace becomes visible.
  const returnFocusTab = tabs.find(({ id }) => id === requestedTabId) ?? activeTab;

  // T08 actions — Close others / Close to the right are derived from
  // the current tabs array. We snapshot the array before iterating so
  // each closeTab call sees consistent indices (the store sorts/reflows
  // on each call). All paths route through the transfer close guard:
  // tabs with active transfers park behind a confirmation dialog instead
  // of closing silently.
  const closeSingleTab = (tabId: string) => {
    const tabButton = document.getElementById(`${tabIdPrefix}-${tabId}`);
    if (tabButton?.parentElement?.contains(document.activeElement)) closingFocusedTab.current = tabId;
    requestTabClose([tabId]);
  };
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
  const beginRename = (id: string) => {
    const tab = tabs.find((entry) => entry.id === id);
    if (tab) setTabRename({ id, title: tab.title });
  };
  const matchingTabs = tabs.filter((tab) =>
    tab.title.toLocaleLowerCase().includes(tabSearch?.trim().toLocaleLowerCase() ?? "")
  );

  return (
    <section className="flex h-full min-h-0 flex-col gap-2.5">
      <div className="flex items-center gap-2 rounded-control border border-slate-700/80 bg-slate-950/30 p-2">
        <TerminalTabView
          tabs={tabs}
          panes={panes}
          idPrefix={tabIdPrefix}
          panelId={panelId}
          activeTabId={activeTab.id}
          onSelect={selectWorkspaceTab}
          onClose={closeSingleTab}
          onRename={beginRename}
          onReorder={reorderTab}
          onContextMenu={(tabId, x, y, trigger) => setTabMenu({ tabId, x, y, trigger })}
        />
        <span className="tw-tooltip-anchor">
          <button
            type="button"
            aria-label="New local tab"
            aria-describedby={`${tabIdPrefix}-new-tab-help`}
            className="tw-workspace-action"
            onClick={openLocalTab}
          >
            <span aria-hidden="true" className="text-lg leading-none">+</span>
          </button>
          <span id={`${tabIdPrefix}-new-tab-help`} role="tooltip" className="tw-control-tooltip">
            Open a fresh local shell
          </span>
        </span>
        {tabs.length > 1 && (
          <button
            type="button"
            aria-haspopup="dialog"
            className="tw-workspace-action shrink-0"
            onClick={() => setTabSearch("")}
          >
            All tabs
          </button>
        )}
      </div>
      <Modal open={visible && tabSearch !== null} title="All tabs" onClose={() => setTabSearch(null)}>
        {tabSearch !== null && (
          <>
            <label className="grid gap-2 text-sm">
              Search tabs
              <input
                type="search"
                autoFocus
                value={tabSearch}
                onChange={(event) => setTabSearch(event.target.value)}
                className="rounded-control border border-slate-600 bg-slate-950 px-2 py-1.5"
              />
            </label>
            <p role="status" className="my-2 text-sm text-slate-300">
              {matchingTabs.length ? `${matchingTabs.length} of ${tabs.length} tabs` : "No matching tabs"}
            </p>
            <ul className="grid max-h-[50vh] gap-1 overflow-auto p-1">
              {matchingTabs.map((tab) => (
                <li key={tab.id}>
                  <button
                    type="button"
                    aria-current={tab.id === activeTab.id ? "true" : undefined}
                    className="tw-workspace-action flex w-full flex-wrap justify-between gap-x-3 text-left"
                    onClick={() => {
                      selectWorkspaceTab(tab.id);
                      setTabSearch(null);
                    }}
                  >
                    <span className="break-all">{tab.title}</span>
                    <span>{formatSessionConnectionState(panes[tab.activePaneId]?.connectionState ?? "disconnected")}</span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </Modal>
      <TabContextMenu
        payload={tabMenu}
        onClose={() => setTabMenu(null)}
        onCloseTab={closeSingleTab}
        onCloseOthers={closeOthers}
        onCloseToRight={closeToRight}
        onRename={beginRename}
      />
      <Modal open={visible && tabRename !== null} title="Rename tab" onClose={() => setTabRename(null)}>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!tabRename?.title.trim()) return;
            renameTab(tabRename.id, tabRename.title);
            setTabRename(null);
          }}
        >
          <label className="grid gap-1">
            Tab name
            <input
              autoFocus
              required
              maxLength={SESSION_TAB_TITLE_LIMIT}
              value={tabRename?.title ?? ""}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => {
                const title = event.target.value;
                setTabRename((current) => current ? { ...current, title } : current);
              }}
              className="rounded-control border border-slate-700 bg-slate-950/80 px-3 py-2 text-slate-100"
            />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" className="tw-workspace-action" onClick={() => setTabRename(null)}>Cancel</button>
            <button type="submit" className="tw-workspace-action tw-workspace-action-primary">Save name</button>
          </div>
        </form>
      </Modal>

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
          className="tw-terminal-main flex min-h-0 min-w-0 flex-col overflow-auto rounded-control border border-slate-700/80 bg-slate-950/30 p-2"
        >
          <div className="tw-session-toolbar">
            <div className="min-w-0">
              <h3 title={activeTab.title} className="truncate text-sm font-semibold text-slate-50">{activeTab.title}</h3>
              <p className="truncate text-[11px] text-slate-400">
                {activePanes.length} pane{activePanes.length === 1 ? "" : "s"} · {activeTab.splitDirection} split
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                aria-pressed={broadcastEnabled}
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
                title={
                  broadcastEnabled
                    ? "Turn the broadcast off"
                    : livePaneIds.length < 2
                      ? "Open a second session to broadcast input to"
                      : "Send what you type to every open session"
                }
                className={
                  broadcastEnabled
                    ? "tw-workspace-action tw-session-broadcast border-amber-400/60 bg-amber-400/10 text-amber-100"
                    : "tw-workspace-action tw-session-broadcast"
                }
              >
                {broadcastEnabled ? "Broadcast on" : "Broadcast"}
              </button>
              <button
                type="button"
                onClick={() =>
                  setSplitDirection(
                    activeTab.id,
                    activeTab.splitDirection === "vertical" ? "horizontal" : "vertical"
                  )
                }
                className="tw-workspace-action tw-session-split"
              >
                {activeTab.splitDirection === "vertical" ? "Horizontal split" : "Vertical split"}
              </button>
              <button
                type="button"
                onClick={() => {
                  if (activeHost) {
                    splitTab(activeTab.id, activeHost);
                  }
                }}
                className="tw-workspace-action tw-workspace-action-primary"
              >
                Add pane
              </button>
              {!showDetails && !terminalFocus ? (
                <button
                  type="button"
                  ref={detailsTriggerRef}
                  aria-expanded="false"
                  aria-controls={detailsId}
                  onClick={() => {
                    setShowDetails(true);
                    window.requestAnimationFrame(() => detailsCloseRef.current?.focus());
                  }}
                  className="tw-workspace-action"
                >
                  Show session details
                </button>
              ) : null}
            </div>
          </div>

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
                          focusNewTerminal={focusNewTerminal && tab.id === requestedTabId}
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
            {activeHost ? formatHostAddress(activeHost) : "No active host"}
          </p>

          {activeHost ? (
            <p className="mt-1 text-footnote text-slate-400">{describeHostRuntime(activeHost)}</p>
          ) : null}

          <div className="mt-3 border-t border-slate-700/70 pt-2">
            <h4 className="text-callout font-medium text-slate-200">Quick connect</h4>
            <SearchInput
              value={quickConnectQuery}
              onChange={setQuickConnectQuery}
              placeholder="Search hosts to connect"
              className="mt-2"
            />
            <p className="mt-1 text-xs text-slate-400" role="status">
              {quickConnectHosts.length} of {matchingHosts.length} hosts shown
            </p>
            <div className="mt-2 space-y-1.5">
              {quickConnectHosts.length ? (
                quickConnectHosts.map((host) => (
                  <div
                    key={host.id}
                    className="flex items-center gap-1.5 border-b border-slate-700/60 px-1 py-1.5"
                  >
                    <button
                      type="button"
                      onClick={() => selectWorkspaceTab(openSession(host))}
                      className="min-w-0 flex-1 text-left transition hover:text-white"
                    >
                      <span className="block truncate text-[13px] font-medium text-slate-100">
                        {host.label}
                      </span>
                      <span className="mt-0.5 block truncate text-[11px] text-slate-500">
                        {formatHostAddress(host)}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => selectWorkspaceTab(duplicateSession(host))}
                      className="rounded-lg border border-slate-700 px-2 py-1 text-[11px] text-slate-200 transition hover:border-slate-500 hover:text-white"
                    >
                      New
                    </button>
                  </div>
                ))
              ) : (
                <p className="rounded-[14px] border border-dashed border-slate-800 px-2.5 py-2 text-[11px] text-slate-500">
                  No hosts match the quick-connect query.
                </p>
              )}
            </div>
          </div>

          {activePane?.connectionError ? (
            <p className="mt-2 break-words text-xs text-rose-200">{activePane.connectionError}</p>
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
