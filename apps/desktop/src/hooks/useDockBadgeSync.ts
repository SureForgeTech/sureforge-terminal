import { useEffect } from "react";
import { isTauriRuntime } from "../lib/backend-runtime";
import { setDockBadge } from "../lib/dock-badge";
import { useAppStore } from "../store/app-store";
import { useSessionsStore } from "../store/sessions-store";

export function useDockBadgeSync(): number {
  const dockBadgeEnabled = useAppStore((state) => state.dockBadgeEnabled);
  const tabCount = useSessionsStore((state) => state.tabs.length);
  const badgeCount = dockBadgeEnabled && isTauriRuntime() ? tabCount : 0;

  useEffect(() => {
    void setDockBadge(badgeCount);
  }, [badgeCount]);

  return badgeCount;
}
