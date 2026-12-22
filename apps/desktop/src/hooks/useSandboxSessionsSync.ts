import { useEffect } from "react";
import { useSandboxSessionsStore } from "../store/sandbox-sessions-store";
import { useSessionsStore } from "../store/sessions-store";

/**
 * Finds out once whether Sandbox is installed, and keeps the workspace details
 * current while a tab for one conversation is in front. Nothing is asked of
 * the Sandbox otherwise.
 */
export function useSandboxSessionsSync() {
  const installed = useSandboxSessionsStore((state) => state.installed);
  const needsAnswer = useSandboxSessionsStore((state) => state.status === undefined || (state.stale && state.status === "ok"));
  const detectInstalled = useSandboxSessionsStore((state) => state.detectInstalled);
  const refresh = useSandboxSessionsStore((state) => state.refresh);
  const showsConversation = useSessionsStore((state) =>
    state.tabs.some((tab) => tab.id === state.activeTabId && tab.sandboxConversation)
  );

  useEffect(() => {
    void detectInstalled();
  }, [detectInstalled]);

  useEffect(() => {
    if (installed && showsConversation && needsAnswer) void refresh();
  }, [installed, needsAnswer, refresh, showsConversation]);
}
