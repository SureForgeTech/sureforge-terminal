import { useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { dispatchCommandToActivePane } from "../../lib/active-pane-dispatch";
import { launchHostSession } from "../../lib/launch-host-session";
import { navigationItems } from "../../lib/navigation";
import { scorePaletteMatch } from "../../lib/palette-score";
import { formatHostAddress } from "../../lib/utils";
import { useAppStore } from "../../store/app-store";
import { useHostsStore } from "../../store/hosts-store";
import { useSessionsStore } from "../../store/sessions-store";
import { useSnippetsStore } from "../../store/snippets-store";

interface Destination {
  key: string;
  label: string;
  detail: string;
  kind: "Page" | "Tab" | "Host" | "Snippet";
  findBy?: string;
  go: () => void;
  action?: { label: "Connect" | "Run"; perform: () => void };
}

export function useCommandPaletteRows() {
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteSelectedIndex, setPaletteSelectedIndex] = useState(0);
  const hosts = useHostsStore((state) => state.hosts);
  const tabs = useSessionsStore((state) => state.tabs);
  const selectTab = useSessionsStore((state) => state.selectTab);
  const activeSessionTab = useSessionsStore((state) =>
    state.tabs.find((tab) => tab.id === state.activeTabId) ?? state.tabs[0],
  );
  const runTabId = useSessionsStore((state) =>
    state.tabs.find((tab) => tab.id === state.activeTabId && state.panes[tab.activePaneId])?.id,
  );
  const snippets = useSnippetsStore((state) => state.snippets);
  const markSnippetRun = useSnippetsStore((state) => state.markSnippetRun);
  const closePalette = useAppStore((state) => state.closeCommandPalette);
  const setSidebarSearch = useAppStore((state) => state.setSidebarSearch);

  const go = (path: string) => {
    setPaletteQuery("");
    closePalette();
    navigate(path);
  };

  const destinations: Destination[] = [
    ...navigationItems.map((page): Destination => ({
      key: `page:${page.path}`,
      label: page.label,
      detail: page.description,
      kind: "Page",
      go: () => go(page.path),
    })),
    ...tabs.map((tab): Destination => ({
      key: `tab:${tab.id}`,
      label: tab.title,
      detail: hosts.find((host) => host.id === tab.hostId)?.hostname ?? "",
      kind: "Tab",
      go: () => {
        selectTab(tab.id);
        go(`/sessions?tabId=${tab.id}`);
      },
    })),
    ...hosts.map((host): Destination => ({
      key: `host:${host.id}`,
      label: host.label,
      detail: formatHostAddress(host),
      kind: "Host",
      findBy: [host.hostname, host.username, host.group, ...host.tags].join(" "),
      go: () => {
        setSidebarSearch("");
        go(`/hosts?details=${encodeURIComponent(host.id)}`);
      },
      action: {
        label: "Connect",
        perform: () => {
          // Leave the search first so the host trust prompt can take focus.
          closePalette();
          void launchHostSession(host).then((result) => {
            if (result.ok && result.tabId) go(`/sessions?tabId=${result.tabId}`);
          });
        },
      },
    })),
    ...snippets.map((snippet): Destination => ({
      key: `snippet:${snippet.id}`,
      label: snippet.title,
      detail: snippet.description || snippet.tags.join(" · "),
      kind: "Snippet",
      findBy: `${snippet.command} ${snippet.tags.join(" ")}`,
      go: () => go(`/snippets?id=${encodeURIComponent(snippet.id)}`),
      action: runTabId ? {
        label: "Run",
        perform: () => {
          if (!dispatchCommandToActivePane(snippet.command, snippet.title)) return;
          markSnippetRun(snippet.id);
          go(`/sessions?tabId=${runTabId}`);
        },
      } : undefined,
    })),
  ];
  const query = paletteQuery.trim();
  const paletteRows = query
    ? destinations.map((destination) => ({
      destination,
      score: Math.max(
        scorePaletteMatch(query, destination.label),
        Math.floor(scorePaletteMatch(query, `${destination.detail} ${destination.findBy ?? ""}`) / 2),
      ),
    })).filter(({ score }) => score > 0)
      .sort((left, right) => right.score - left.score)
      .map(({ destination }) => destination)
    : destinations;

  return {
    inputRef,
    activeSessionTab,
    paletteQuery,
    setPaletteQuery,
    paletteSelectedIndex,
    setPaletteSelectedIndex,
    paletteRows,
  };
}
