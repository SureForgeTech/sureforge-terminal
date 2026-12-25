import { useHostsStore } from "../store/hosts-store";
import { useSessionsStore } from "../store/sessions-store";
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
  if (useSessionsStore.getState().tabs.length > 0) {
    return "/sessions";
  }
  return (await openLocalTerminalTab()) ?? "/hosts";
}
