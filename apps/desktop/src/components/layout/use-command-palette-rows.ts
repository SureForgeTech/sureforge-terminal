import { useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { dispatchCommandToActivePane } from "../../lib/active-pane-dispatch";
import { launchHostSession as sharedLaunchHostSession } from "../../lib/launch-host-session";
import { navigationItems } from "../../lib/navigation";
import { scorePaletteMatch } from "../../lib/palette-score";
import { selectMostRecentlyConnectedHosts, selectMostRecentlyRunSnippets } from "../../lib/recents";
import { useAppStore } from "../../store/app-store";
import { ALL_GROUPS, applyHostFilters, useHostsStore } from "../../store/hosts-store";
import { useCloseGuardStore } from "../../store/close-guard-store";
import { useSessionsStore } from "../../store/sessions-store";
import { useSnippetsStore } from "../../store/snippets-store";
import { useTransfersStore } from "../../store/transfers-store";
import { hostSupportsSftp } from "../../types/host";

export function useCommandPaletteRows() {
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteSelectedIndex, setPaletteSelectedIndex] = useState(0);
  const hosts = useHostsStore((state) => state.hosts);
  const sessionTabs = useSessionsStore((state) => state.tabs);
  const sessionPanes = useSessionsStore((state) => state.panes);
  const activeSessionTabId = useSessionsStore((state) => state.activeTabId);
  const selectSessionTab = useSessionsStore((state) => state.selectTab);
  const duplicateSession = useSessionsStore((state) => state.duplicateSession);
  const splitTab = useSessionsStore((state) => state.splitTab);
  const setSplitDirection = useSessionsStore((state) => state.setSplitDirection);
  const snippets = useSnippetsStore((state) => state.snippets);
  const markSnippetRun = useSnippetsStore((state) => state.markSnippetRun);
  const setActiveTransferHost = useTransfersStore((state) => state.setActiveHost);
  const closeCommandPalette = useAppStore((state) => state.closeCommandPalette);
  const setHostSearch = useAppStore((state) => state.setHostSearch);
  const activeSessionTab = sessionTabs.find((tab) => tab.id === activeSessionTabId) ?? sessionTabs[0];
  const activeSessionPane = activeSessionTab
    ? sessionPanes[activeSessionTab.activePaneId]
    : undefined;
  // #454: the run action dispatches through the shared helper, which resolves
  // the active pane strictly by `activeTabId`. The palette's other rows keep
  // the first-tab fallback above; the run row uses the pane the helper will
  // really queue into, so an offered command is never a silent no-op.
  const runTargetTab = sessionTabs.find((tab) => tab.id === activeSessionTabId);
  const runTargetPane = runTargetTab ? sessionPanes[runTargetTab.activePaneId] : undefined;

  const focusSessionTab = (tabId: string, replace = false) => {
    selectSessionTab(tabId);
    setPaletteQuery("");
    navigate(`/sessions?tabId=${tabId}`, replace ? { replace: true } : undefined);
    closeCommandPalette();
  };

  // Reset selection when the result set changes so the highlight never points
  // at a row that no longer exists.
  //
  // #257: this was a useEffect on [paletteQuery], which fired on every keystroke
  // and cost a second render pass each time. React's documented way to adjust
  // state when an input changes is to do it during render — the component
  // re-renders immediately without painting the intermediate state, so there is
  // no cascade. See https://react.dev/learn/you-might-not-need-an-effect.
  const [previousPaletteQuery, setPreviousPaletteQuery] = useState(paletteQuery);
  if (paletteQuery !== previousPaletteQuery) {
    setPreviousPaletteQuery(paletteQuery);
    setPaletteSelectedIndex(0);
  }

  // T09: fuzzy + acronym match. We score each candidate's combined
  // haystack against the query and sort high-score-first. Empty query
  // shows everything in its natural order.
  const trimmedQuery = paletteQuery.trim();

  const matchingSections = trimmedQuery
    ? navigationItems
        .map((item) => ({
          item,
          score: scorePaletteMatch(trimmedQuery, `${item.label} ${item.description}`),
        }))
        .filter(({ score }) => score > 0)
        .sort((left, right) => right.score - left.score)
        .map(({ item }) => item)
    : navigationItems;

  const matchingHosts = applyHostFilters(hosts, {
    query: paletteQuery,
    activeGroup: ALL_GROUPS,
    activeTag: "all",
    favoritesOnly: false,
  }).slice(0, 6);
  const matchingSessionTabs = trimmedQuery
    ? sessionTabs
        .map((tab) => {
          const host = hosts.find((entry) => entry.id === tab.hostId);
          const haystack = `${tab.title} ${host?.label ?? ""} ${host?.hostname ?? ""} ${host?.username ?? ""}`;
          return { tab, score: scorePaletteMatch(trimmedQuery, haystack) };
        })
        .filter(({ score }) => score > 0)
        .sort((left, right) => right.score - left.score)
        .slice(0, 6)
        .map(({ tab }) => tab)
    : sessionTabs.slice(0, 6);
  const matchingSnippets = trimmedQuery
    ? snippets
        .map((snippet) => {
          const haystack = [
            snippet.title,
            snippet.description,
            snippet.command,
            snippet.tags.join(" "),
          ].join(" ");
          return { snippet, score: scorePaletteMatch(trimmedQuery, haystack) };
        })
        .filter(({ score }) => score > 0)
        .sort((left, right) => right.score - left.score)
        .slice(0, 6)
        .map(({ snippet }) => snippet)
    : snippets.slice(0, 6);

  const focusHost = (hostId: string) => {
    setPaletteQuery("");
    setHostSearch("");
    navigate(`/hosts?details=${encodeURIComponent(hostId)}`);
    closeCommandPalette();
  };

  const launchHostSession = async (hostId: string) => {
    const host = hosts.find((entry) => entry.id === hostId);
    if (!host) {
      return;
    }
    const result = await sharedLaunchHostSession(host);
    if (!result.ok || !result.tabId) {
      if (result.errorMessage) {
        console.warn(`[palette] ${result.errorMessage}`);
      }
      return;
    }
    setPaletteQuery("");
    navigate(`/sessions?tabId=${result.tabId}`);
    closeCommandPalette();
  };

  const openHostTransfers = (hostId: string) => {
    setActiveTransferHost(hostId);
    setPaletteQuery("");
    navigate("/transfers");
    closeCommandPalette();
  };

  const manageHostTrust = (hostId: string) => {
    setPaletteQuery("");
    navigate(`/keys?scanHost=${encodeURIComponent(hostId)}&autoScan=1`);
    closeCommandPalette();
  };

  const focusSection = (path: string) => {
    setPaletteQuery("");
    navigate(path);
    closeCommandPalette();
  };

  const focusSession = (tabId: string) => {
    focusSessionTab(tabId);
  };

  const runSnippetInActivePane = (snippetId: string) => {
    const snippet = snippets.find((entry) => entry.id === snippetId);
    if (!snippet) {
      return;
    }

    if (!runTargetPane || !runTargetTab) {
      setPaletteQuery("");
      navigate("/snippets");
      closeCommandPalette();
      return;
    }

    // #454: the shared helper owns "which pane is active", so the palette,
    // the snippets page and the runbooks page all queue into the same pane.
    dispatchCommandToActivePane(snippet.command, snippet.title);
    markSnippetRun(snippet.id);
    setPaletteQuery("");
    navigate(`/sessions?tabId=${runTargetTab.id}`);
    closeCommandPalette();
  };

  // ---- Active-session command surface ---------------------------------------
  // When a session tab is open, expose the commands a power user reaches for
  // most often (split, duplicate, files, close) directly in the palette so
  // they do not require a tab-bar visit. Closes the gap called out in
  // docs/parity-and-hardening-review.md §4.2.
  type ActiveCommand = {
    key: string;
    label: string;
    sublabel: string;
    run: () => void;
  };
  const activeSessionHost = activeSessionPane
    ? hosts.find((entry) => entry.id === activeSessionPane.hostId)
    : undefined;
  const activeSessionCommands: ActiveCommand[] = (() => {
    if (!activeSessionTab || !activeSessionHost) {
      return [];
    }
    const tabId = activeSessionTab.id;
    const host = activeSessionHost;
    return [
      {
        key: "active:duplicate",
        label: "Duplicate this tab",
        sublabel: `Open a second SSH session to ${host.label}`,
        run: () => {
          duplicateSession(host, host.label);
          setPaletteQuery("");
          navigate(`/sessions?tabId=${tabId}`);
          closeCommandPalette();
        },
      },
      {
        key: "active:split-h",
        label: "Split horizontally",
        sublabel: `Add a side-by-side pane for ${host.label}`,
        run: () => {
          setSplitDirection(tabId, "horizontal");
          splitTab(tabId, host);
          setPaletteQuery("");
          navigate(`/sessions?tabId=${tabId}`);
          closeCommandPalette();
        },
      },
      {
        key: "active:split-v",
        label: "Split vertically",
        sublabel: `Stack a new pane below for ${host.label}`,
        run: () => {
          setSplitDirection(tabId, "vertical");
          splitTab(tabId, host);
          setPaletteQuery("");
          navigate(`/sessions?tabId=${tabId}`);
          closeCommandPalette();
        },
      },
      ...(hostSupportsSftp(host.protocol)
        ? [
            {
              key: "active:files",
              label: "Open files (SFTP)",
              sublabel: `Browse the remote filesystem on ${host.hostname}`,
              run: () => openHostTransfers(host.id),
            },
          ]
        : []),
      {
        key: "active:close",
        label: "Close this tab",
        sublabel: `Disconnect and remove "${activeSessionTab.title}"`,
        run: () => {
          // UX-3: route through the transfer close guard so a palette-driven
          // tab close on a session with an active download asks first.
          useCloseGuardStore.getState().requestTabClose([tabId]);
          setPaletteQuery("");
          closeCommandPalette();
        },
      },
    ];
  })();

  const matchingActiveCommands = activeSessionCommands.filter((command) => {
    if (!paletteQuery.trim()) {
      return true;
    }
    const haystack = `${command.label} ${command.sublabel}`.toLowerCase();
    return haystack.includes(paletteQuery.trim().toLowerCase());
  });

  // ---- Recent --------------------------------------------------------------
  const recentSnippet = selectMostRecentlyRunSnippets(snippets, 1)[0];
  const recentHost = selectMostRecentlyConnectedHosts(hosts, 1)[0];

  type RecentCommand = ActiveCommand;
  const recentCommands: RecentCommand[] = [
    ...(recentSnippet && runTargetPane
      ? [
          {
            key: `recent:rerun-${recentSnippet.id}`,
            label: `Rerun: ${recentSnippet.title}`,
            sublabel: "Send the most recently executed snippet to the active pane",
            run: () => runSnippetInActivePane(recentSnippet.id),
          },
        ]
      : []),
    ...(recentHost && (!activeSessionTab || activeSessionTab.hostId !== recentHost.id)
      ? [
          {
            key: `recent:reconnect-${recentHost.id}`,
            label: `Reconnect to ${recentHost.label}`,
            sublabel: `Last connected ${recentHost.lastConnectedAt ?? "recently"}`,
            run: () => launchHostSession(recentHost.id),
          },
        ]
      : []),
  ];

  const matchingRecent = recentCommands.filter((command) => {
    if (!paletteQuery.trim()) {
      return true;
    }
    const haystack = `${command.label} ${command.sublabel}`.toLowerCase();
    return haystack.includes(paletteQuery.trim().toLowerCase());
  });

  // ---- Flat keyboard-nav row list -----------------------------------------
  // All visible row primary-actions in render order. The palette tracks a
  // single `paletteSelectedIndex` into this list so ArrowUp/Down + Enter work
  // across every section without per-section focus management.
  type PaletteRow = { key: string; run: () => void };
  const paletteRows: PaletteRow[] = [
    ...matchingActiveCommands.map((command) => ({ key: command.key, run: command.run })),
    ...matchingRecent.map((command) => ({ key: command.key, run: command.run })),
    ...matchingSections.map((item) => ({ key: `section:${item.path}`, run: () => focusSection(item.path) })),
    ...matchingSessionTabs.map((tab) => ({ key: `session:${tab.id}`, run: () => focusSession(tab.id) })),
    ...matchingHosts.map((host) => ({ key: `host:${host.id}`, run: () => launchHostSession(host.id) })),
    ...matchingSnippets.map((snippet) => ({
      key: `snippet:${snippet.id}`,
      run: () => runSnippetInActivePane(snippet.id),
    })),
  ];
  const clampedSelectedIndex = paletteRows.length
    ? Math.min(paletteSelectedIndex, paletteRows.length - 1)
    : 0;
  const selectedRowKey = paletteRows[clampedSelectedIndex]?.key;

  const isRowSelected = (key: string) => selectedRowKey === key;
  const handleRowEnter = () => {
    paletteRows[clampedSelectedIndex]?.run();
  };

  return {
    paletteQuery,
    setPaletteQuery,
    paletteSelectedIndex,
    setPaletteSelectedIndex,
    inputRef,
    activeSessionTab,
    activeSessionPane,
    focusSessionTab,
    matchingSections,
    matchingHosts,
    matchingSessionTabs,
    matchingSnippets,
    matchingActiveCommands,
    matchingRecent,
    paletteRows,
    clampedSelectedIndex,
    selectedRowKey,
    isRowSelected,
    handleRowEnter,
    focusHost,
    launchHostSession,
    openHostTransfers,
    manageHostTrust,
    focusSection,
    focusSession,
    runSnippetInActivePane,
  };
}
