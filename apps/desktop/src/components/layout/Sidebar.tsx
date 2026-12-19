import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { isTauriRuntime } from "../../lib/backend-runtime";
import { sandboxTargets } from "../../lib/sandbox-targets";
import { launchHostSession } from "../../lib/launch-host-session";
import { SIDEBAR_WIDTH } from "../../lib/panel-widths";
import { PanelResizeHandle } from "./PanelResizeHandle";
import { navigationItems } from "../../lib/navigation";
import { selectMostRecentlyConnectedHosts } from "../../lib/recents";
import { cn } from "../../lib/utils";
import { useAppStore } from "../../store/app-store";
import { useHostsStore } from "../../store/hosts-store";
import { useSessionsStore } from "../../store/sessions-store";
import { formatSessionConnectionState } from "../../types/session";
import { SearchInput } from "../common/SearchInput";
import { SidebarGroups } from "./SidebarGroups";
import { SidebarSection } from "./SidebarSection";

// #107: single-line source-list rows carry an SF-Symbol-style glyph plus
// the label. Icons inherit the row's text color (currentColor) so the
// active row tints with the selection. Keyed by route path.
const NAV_ICONS: Record<string, ReactNode> = {
  "/hosts": (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <rect x="2.5" y="2.75" width="11" height="4" rx="1.1" />
      <rect x="2.5" y="9.25" width="11" height="4" rx="1.1" />
      <circle cx="5" cy="4.75" r="0.55" fill="currentColor" stroke="none" />
      <circle cx="5" cy="11.25" r="0.55" fill="currentColor" stroke="none" />
    </svg>
  ),
  "/sessions": (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <rect x="2" y="3" width="12" height="10" rx="1.6" />
      <path d="M4.6 6.8l2 1.6-2 1.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M8.4 10h3.1" strokeLinecap="round" />
    </svg>
  ),
  "/snippets": (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M3 4.5h10" strokeLinecap="round" />
      <path d="M3 8h7" strokeLinecap="round" />
      <path d="M3 11.5h9" strokeLinecap="round" />
    </svg>
  ),
  "/keys": (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <circle cx="5.75" cy="5.75" r="3" />
      <path d="M7.9 7.9l5 5" strokeLinecap="round" />
      <path d="M10.8 10.8l1.6-1.6" strokeLinecap="round" />
    </svg>
  ),
  "/runbooks": (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <circle cx="3.6" cy="4.4" r="0.85" fill="currentColor" stroke="none" />
      <circle cx="3.6" cy="8" r="0.85" fill="currentColor" stroke="none" />
      <circle cx="3.6" cy="11.6" r="0.85" fill="currentColor" stroke="none" />
      <path d="M6.4 4.4h7" strokeLinecap="round" />
      <path d="M6.4 8h7" strokeLinecap="round" />
      <path d="M6.4 11.6h4.6" strokeLinecap="round" />
    </svg>
  ),
  "/transfers": (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M5 10.5V3" strokeLinecap="round" />
      <path d="M3 5l2-2 2 2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M11 5.5V13" strokeLinecap="round" />
      <path d="M9 11l2 2 2-2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  "/tunnels": (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M2.5 8h8" strokeLinecap="round" />
      <path d="M7.5 5l3 3-3 3" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="13" cy="8" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  ),
  "/settings": (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M3 5h5.2" strokeLinecap="round" />
      <path d="M11.2 5H13" strokeLinecap="round" />
      <circle cx="9.7" cy="5" r="1.4" />
      <path d="M3 11h2.3" strokeLinecap="round" />
      <path d="M8.3 11H13" strokeLinecap="round" />
      <circle cx="6.8" cy="11" r="1.4" />
    </svg>
  ),
};

export function Sidebar({ hidden, onHide }: { hidden: boolean; onHide: () => void }) {
  const location = useLocation();
  const navigate = useNavigate();
  const hosts = useHostsStore((state) => state.hosts);
  const ensureLocalShellHost = useHostsStore((state) => state.ensureLocalShellHost);
  const demoMode = useAppStore((state) => state.demoModeEnabled);
  const openSession = useSessionsStore((state) => state.openSession);
  const sidebarSearch = useAppStore((state) => state.sidebarSearch);
  const setSidebarSearch = useAppStore((state) => state.setSidebarSearch);
  const sidebarWidth = useAppStore((state) => state.sidebarWidth);
  const setSidebarWidth = useAppStore((state) => state.setSidebarWidth);
  const [previewWidth, setPreviewWidth] = useState<number | null>(null);
  const workspaceDensity = useAppStore((state) => state.workspaceDensity);
  const width = previewWidth ?? sidebarWidth ?? (workspaceDensity === "compact" ? 226 : 244);
  const sessionTabs = useSessionsStore((state) => state.tabs);
  const sessionPanes = useSessionsStore((state) => state.panes);
  const activeSessionTabId = useSessionsStore((state) => state.activeTabId);
  const selectSessionTab = useSessionsStore((state) => state.selectTab);

  // T01: one-click Local Terminal quick-launch. Ensures the canonical
  // local-shell host record exists, then routes to (or reuses) its
  // session. If a local-shell tab is already open, focus that tab
  // instead of spawning a duplicate.
  const openLocalTerminal = async () => {
    const localShell = ensureLocalShellHost();
    const existingTab = sessionTabs.find((tab) => tab.hostId === localShell.id);
    if (existingTab) {
      selectSessionTab(existingTab.id);
      navigate(`/sessions?tabId=${existingTab.id}`);
      return;
    }
    const result = await launchHostSession(localShell);
    if (!result.ok || !result.tabId) {
      if (result.errorMessage) {
        console.warn(`[sidebar] ${result.errorMessage}`);
      }
      return;
    }
    navigate(`/sessions?tabId=${result.tabId}`);
  };
  const pinnedHosts = useMemo(
    () =>
      hosts
        .filter((host) => host.favorite)
        .sort((left, right) => left.label.localeCompare(right.label)),
    [hosts]
  );
  // T06: Recent connections — top 5 by lastConnectedAt desc. Hosts
  // that have never been connected are excluded so the panel only
  // shows once the user has actually used the app.
  const recentHosts = useMemo(() => selectMostRecentlyConnectedHosts(hosts, 5), [hosts]);
  const sessionRows = useMemo(
    () =>
      sessionTabs.map((tab) => {
        const host = hosts.find((entry) => entry.id === tab.hostId);
        const activePane = sessionPanes[tab.activePaneId];

        return {
          tabId: tab.id,
          title: tab.title,
          hostname: host?.hostname,
          status: formatSessionConnectionState(activePane?.connectionState ?? "disconnected"),
          active: tab.id === activeSessionTabId,
        };
      }),
    [activeSessionTabId, hosts, sessionPanes, sessionTabs]
  );

  return (
    <aside
      id="workspace-navigation"
      aria-label="Workspace sidebar"
      hidden={hidden}
      style={{ "--sidebar-preferred-width": `${width}px` } as CSSProperties}
      data-density={workspaceDensity}
      className="tw-sidebar relative flex w-[var(--sidebar-w)] shrink-0 flex-col px-[var(--space-shell)] py-[var(--space-shell)]"
    >
      <div className="tw-sidebar-heading flex items-center justify-between gap-2 px-1.5">
        <p className="tw-sidebar-title">Local Vault</p>
        <button
          id="hide-workspace-sidebar"
          type="button"
          aria-label="Hide sidebar"
          aria-controls="workspace-navigation"
          aria-expanded="true"
          title="Hide sidebar"
          className="tw-workspace-action"
          onClick={onHide}
        >
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor">
            <path d="M10 4 6 8l4 4" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>
      <PanelResizeHandle
        side="left" label="Resize sidebar" controls="workspace-navigation"
        width={width} {...SIDEBAR_WIDTH} onPreview={setPreviewWidth} onChange={setSidebarWidth}
      />

      <div className="mt-2">
        <SearchInput
          value={sidebarSearch}
          onChange={setSidebarSearch}
          placeholder="Search the host inventory"
        />
      </div>

      <button
        type="button"
        onClick={openLocalTerminal}
        aria-label="Open local terminal"
        title="Open local terminal"
        className="tw-sidebar-launch mt-2 flex items-center justify-between gap-1 px-2 py-[var(--space-row-y)] text-left"
      >
        <span className="text-callout font-medium">Local terminal</span>
        <span aria-hidden="true" className="text-[var(--chrome-muted)]">
          ⌘
        </span>
      </button>

      {/* #106: one scroll region for the whole source list (nav + sections).
          `sidebar-scroll` scopes the section-hiding in the collapsed rail. */}
      <div className="sidebar-scroll mt-2 min-h-0 flex-1 overflow-y-auto overflow-x-hidden pr-0.5">
        <nav aria-label="Primary" className="space-y-0.5">
          {navigationItems.map((item) => (
            <NavLink
              key={item.path}
              to={item.path}
              title={item.description}
              aria-label={`${item.label} — ${item.description}`}
              className={({ isActive }) =>
                cn(
                  "flex items-center gap-2.5 rounded-control px-2.5 py-[var(--space-row-y)] text-callout transition",
                  isActive ? "tw-sidebar-selected font-medium" : "tw-sidebar-link"
                )
              }
            >
              <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                {NAV_ICONS[item.path]}
              </span>
              <span className="truncate">{item.label}</span>
            </NavLink>
          ))}
        </nav>

        {isTauriRuntime() && !demoMode ? (
          <SidebarSection title="Sandbox" regionLabel="SureForge Sandbox">
            {sandboxTargets.map(({ host, button }) => (
              <button
                type="button"
                key={host.id}
                onClick={() => navigate(`/sessions?tabId=${openSession(host)}`)}
                className="tw-sidebar-link flex w-full rounded-control px-2 py-1.5 text-left text-body"
              >
                {button}
              </button>
            ))}
          </SidebarSection>
        ) : null}

        {recentHosts.length > 0 ? (
          <SidebarSection
            title="Recent"
            count={recentHosts.length}
            regionLabel="Recent connections"
          >
            {recentHosts.map((host) => {
              const existingTab = sessionTabs.find((tab) => tab.hostId === host.id);
              return (
                <button
                  key={`recent-${host.id}`}
                  type="button"
                  title={`${host.username}@${host.hostname}:${host.port}`}
                  onClick={async () => {
                    if (existingTab) {
                      selectSessionTab(existingTab.id);
                      navigate(`/sessions?tabId=${existingTab.id}`);
                      return;
                    }
                    const result = await launchHostSession(host);
                    if (!result.ok || !result.tabId) {
                      if (result.errorMessage) {
                        console.warn(`[sidebar:recent] ${result.errorMessage}`);
                      }
                      return;
                    }
                    navigate(`/sessions?tabId=${result.tabId}`);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left transition",
                    "tw-sidebar-link"
                  )}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body font-medium text-slate-100">
                      {host.label}
                    </span>
                    <span className="mt-0.5 block truncate text-footnote text-slate-400">
                      {host.hostname}
                      {host.port && host.port !== 22 ? `:${host.port}` : ""}
                    </span>
                  </span>
                </button>
              );
            })}
          </SidebarSection>
        ) : null}

        {pinnedHosts.length > 0 ? (
          <SidebarSection title="Pinned" count={pinnedHosts.length}>
            {pinnedHosts.map((host) => {
              return (
                <button
                  key={host.id}
                  type="button"
                  title={`${host.username}@${host.hostname}:${host.port}`}
                  onClick={async () => {
                    const result = await launchHostSession(host);
                    if (!result.ok || !result.tabId) {
                      if (result.errorMessage) {
                        console.warn(`[sidebar] ${result.errorMessage}`);
                      }
                      return;
                    }
                    navigate(`/sessions?tabId=${result.tabId}`);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left transition",
                    "tw-sidebar-link"
                  )}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body font-medium text-slate-100">
                      {host.label}
                    </span>
                    <span className="mt-0.5 block truncate text-footnote text-slate-400">
                      {host.hostname}
                      {host.port && host.port !== 22 ? `:${host.port}` : ""}
                    </span>
                  </span>
                </button>
              );
            })}
          </SidebarSection>
        ) : null}

        <SidebarSection title="Sessions">
          {sessionRows.length ? (
            sessionRows.map((session) => (
              <button
                key={session.tabId}
                type="button"
                onClick={() => {
                  selectSessionTab(session.tabId);
                  if (!location.pathname.startsWith("/sessions")) {
                    navigate(`/sessions?tabId=${session.tabId}`);
                  } else {
                    navigate(`/sessions?tabId=${session.tabId}`, { replace: true });
                  }
                }}
                className={cn(
                  "flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left transition",
                  session.active && location.pathname === "/sessions" ? "tw-sidebar-selected" : "tw-sidebar-link"
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body font-medium" title={session.hostname}>{session.title}</span>
                  <span className="block text-footnote text-[var(--chrome-muted)]">{session.status}</span>
                </span>
              </button>
            ))
          ) : (
            <p className="px-2 py-1.5 text-footnote text-slate-400">
              No open sessions
            </p>
          )}
        </SidebarSection>

        <SidebarGroups searchQuery={sidebarSearch} />
      </div>
    </aside>
  );
}
