import { useHostsStore } from "../store/hosts-store";
import { useSessionsStore } from "../store/sessions-store";
import { LOCAL_SHELL_HOST_ID } from "../types/host";
import { launchHostSession } from "./launch-host-session";

/** Opens a new tab with this Mac's own shell and returns the address that shows it. */
export async function openLocalTerminalTab(): Promise<string | undefined> {
  const host = useHostsStore.getState().ensureLocalShellHost();
  const hasLocalTab = useSessionsStore.getState().tabs.some((tab) => tab.hostId === host.id);
  const result = await launchHostSession(host, { newTab: hasLocalTab });
  return result.ok && result.tabId ? `/sessions?tabId=${result.tabId}` : undefined;
}

/** Where the Mac app starts: the tabs it had open, or else a new shell. */
export async function openStartTerminal(): Promise<string> {
  const { activeTabId, panes, setPaneReconnectOnRestore, tabs } = useSessionsStore.getState();
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];
  if (activeTab) {
    // A tab whose host is not in the inventory would show nothing.
    if (Object.values(panes).some((pane) => pane.hostId === LOCAL_SHELL_HOST_ID)) {
      useHostsStore.getState().ensureLocalShellHost();
    }
    // A shell on this Mac needs no network or password, so it is started again
    // even when it had been disconnected.
    for (const paneId of activeTab.paneIds) {
      if (panes[paneId]?.hostId === LOCAL_SHELL_HOST_ID) setPaneReconnectOnRestore(paneId, true);
    }
    return "/sessions";
  }
  return (await openLocalTerminalTab()) ?? "/hosts";
}
