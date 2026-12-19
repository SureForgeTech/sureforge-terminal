import { useEffect } from "react";
import { setDockBadge } from "../lib/dock-badge";
import { useAppStore } from "../store/app-store";
import { useSessionsStore } from "../store/sessions-store";

export function useDockBadgeSync() {
  const dockBadgeEnabled = useAppStore((state) => state.dockBadgeEnabled);
  const tabs = useSessionsStore((state) => state.tabs);
  const panes = useSessionsStore((state) => state.panes);
  const pendingTabs = tabs.flatMap((tab) => {
    const paneId = tab.paneIds.find((id) => panes[id]?.connectionState === "pendingSecrets");
    return paneId ? [{ tabId: tab.id, paneId }] : [];
  });
  const badgeCount = dockBadgeEnabled ? pendingTabs.length : 0;

  useEffect(() => {
    void setDockBadge(badgeCount);
  }, [badgeCount]);

  return {
    pendingCount: pendingTabs.length,
    firstPendingTab: pendingTabs.length ? pendingTabs[0] : undefined,
  };
}
