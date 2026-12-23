import { useEffect } from "react";
import { setDockBadge } from "../lib/dock-badge";
import { waitingSessionIds } from "../lib/sandbox-attention";
import { useAppStore } from "../store/app-store";
import { useSandboxSessionsStore } from "../store/sandbox-sessions-store";
import { useSessionsStore } from "../store/sessions-store";

export function useDockBadgeSync() {
  const dockBadgeEnabled = useAppStore((state) => state.dockBadgeEnabled);
  const tabs = useSessionsStore((state) => state.tabs);
  const panes = useSessionsStore((state) => state.panes);
  const pendingTabs = tabs.flatMap((tab) => {
    const paneId = tab.paneIds.find((id) => panes[id]?.connectionState === "pendingSecrets");
    return paneId ? [{ tabId: tab.id, paneId }] : [];
  });
  const waitingAgents = useSandboxSessionsStore((state) => waitingSessionIds(state.waiting).length);
  const badgeCount = dockBadgeEnabled ? pendingTabs.length + waitingAgents : 0;

  useEffect(() => {
    void setDockBadge(badgeCount);
  }, [badgeCount]);

  return {
    pendingCount: pendingTabs.length,
    firstPendingTab: pendingTabs.length ? pendingTabs[0] : undefined,
  };
}
