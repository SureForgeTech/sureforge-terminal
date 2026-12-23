import { useSessionsStore } from "../store/sessions-store";
import type { SessionTab } from "../types/session";
import type { SandboxSessionSummary } from "./backend-contract";
import { conversationFromSummary, conversationHostId, sandboxConversationHost } from "./sandbox-conversations";

const isStopped = (tab: SessionTab) => {
  const { panes } = useSessionsStore.getState();
  return tab.paneIds.every((id) => !["connected", "connecting"].includes(panes[id]?.connectionState ?? ""));
};

/**
 * The tab already showing this conversation, unless it is stopped and points
 * at another folder or at nothing usable: that one can only be refused again.
 */
export function findConversationTab(session: SandboxSessionSummary) {
  const tab = useSessionsStore.getState().tabs.find(({ hostId }) => hostId === conversationHostId(session.sessionId));
  const conversation = conversationFromSummary(session);
  if (!tab || !conversation) return { tab, conversation, outdated: false };
  return { tab, conversation, outdated: tab.sandboxConversation?.directory !== conversation.directory && isStopped(tab) };
}

/**
 * Selects the tab for exactly this conversation, opening it if needed, and
 * returns the tab's ID. `running` also replaces a stopped tab, for when the
 * person asked to reach the conversation itself rather than its tab.
 */
export function openSandboxConversation(session: SandboxSessionSummary, { running = false } = {}) {
  const { tab, conversation, outdated } = findConversationTab(session);
  const store = useSessionsStore.getState();
  if (tab && !outdated && !(running && conversation && isStopped(tab))) {
    store.selectTab(tab.id);
    return tab.id;
  }
  if (!conversation) return undefined;
  if (tab) store.closeTab(tab.id);
  return store.openSession(sandboxConversationHost(conversation));
}
