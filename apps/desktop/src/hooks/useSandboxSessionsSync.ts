import { useEffect, useSyncExternalStore } from "react";
import { useSandboxSessionsStore } from "../store/sandbox-sessions-store";
import { useSessionsStore } from "../store/sessions-store";

function subscribeToVisibility(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/**
 * Finds out once whether Sandbox is installed, and keeps the workspace details
 * current while a running conversation is on screen. Nothing is asked of the
 * Sandbox otherwise: not at launch, on another page, or in a hidden window.
 */
export function useSandboxSessionsSync(sessionsVisible: boolean) {
  const windowVisible = useSyncExternalStore(subscribeToVisibility, () => document.visibilityState === "visible");
  const installed = useSandboxSessionsStore((state) => state.installed);
  const needsAnswer = useSandboxSessionsStore((state) => state.status !== "ok" || state.stale);
  const detectInstalled = useSandboxSessionsStore((state) => state.detectInstalled);
  const refresh = useSandboxSessionsStore((state) => state.refresh);
  const runningConversation = useSessionsStore((state) => {
    const tab = state.tabs.find(({ id }) => id === state.activeTabId);
    return tab?.sandboxConversation && tab.paneIds.some((id) => state.panes[id]?.connectionState === "connected")
      ? tab.id
      : undefined;
  });
  const watching = installed && sessionsVisible && windowVisible ? runningConversation : undefined;

  useEffect(() => {
    void detectInstalled();
  }, [detectInstalled]);

  // A failed check is not repeated on its own; connecting again, coming back
  // to the tab or Refresh asks once more.
  useEffect(() => {
    if (watching && needsAnswer) void refresh();
  }, [needsAnswer, refresh, watching]);
}
