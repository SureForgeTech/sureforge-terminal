import { useEffect } from "react";
import { unlistedSessionIds } from "../lib/sandbox-attention";
import { sandboxProtocol } from "../lib/sandbox-targets";
import { useSandboxSessionsStore } from "../store/sandbox-sessions-store";
import { useSessionsStore } from "../store/sessions-store";

export const ATTENTION_CHECK_MS = 60_000;
/** Sooner while something is waiting, so an answered request clears quickly. */
export const ATTENTION_RECHECK_MS = 20_000;

/**
 * Asks the Sandbox which conversations wait for the person. It has no event
 * stream, so this repeats, also in the background where the Dock badge
 * matters, but only while an agent runs in a tab or the list is open.
 */
export function useSandboxAttention() {
  const installed = useSandboxSessionsStore((state) => state.installed);
  const listOpen = useSandboxSessionsStore((state) => state.listOpen);
  const agentRunning = useSessionsStore((state) =>
    Object.values(state.panes).some(
      (pane) =>
        pane.connectionState === "connected" &&
        ["sandbox-session", "sandbox-open"].includes(sandboxProtocol(pane.hostId) ?? "")
    )
  );
  const active = installed && (listOpen || agentRunning);

  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const unlisted = new Set<string>();
    const check = async () => {
      const { checkWaiting, refresh } = useSandboxSessionsStore.getState();
      const status = await checkWaiting();
      if (stopped || status === undefined || status === "outdated" || status === "notInstalled") return;
      const { waiting } = useSandboxSessionsStore.getState();
      const missing = () => unlistedSessionIds(waiting, useSandboxSessionsStore.getState().sessions);
      // The answer names conversations by ID only; the list has the rest. It
      // holds the newest ones, so an ID it lacks is looked up once.
      if (missing().some((id) => !unlisted.has(id))) {
        // A list already on its way may be older than the conversation.
        const shared = useSandboxSessionsStore.getState().loading;
        await refresh();
        if (!shared && useSandboxSessionsStore.getState().status === "ok") missing().forEach((id) => unlisted.add(id));
      }
      if (stopped) return;
      timer = setTimeout(() => void check(), waiting.length ? ATTENTION_RECHECK_MS : ATTENTION_CHECK_MS);
    };
    void check();
    return () => {
      stopped = true;
      clearTimeout(timer);
      // Nothing keeps the answer current any more, so do not keep showing it.
      useSandboxSessionsStore.getState().clearWaiting();
    };
  }, [active]);
}
