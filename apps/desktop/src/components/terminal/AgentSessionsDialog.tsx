import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import {
  conversationFromSummary,
  conversationHostId,
  conversationTitle,
  plainText,
  sandboxConversationHost,
} from "../../lib/sandbox-conversations";
import type { SandboxSessionSummary } from "../../lib/backend-contract";
import { formatRelativeTime } from "../../lib/utils";
import { useSandboxSessionsStore } from "../../store/sandbox-sessions-store";
import { useSessionsStore } from "../../store/sessions-store";
import { Modal } from "../common/Modal";

const problem = {
  notInstalled: "SureForge Sandbox is not installed for this account.",
  outdated: "This version of SureForge Sandbox cannot reopen a conversation from here. Update Sandbox, then refresh.",
  unavailable: "Sandbox did not answer. Check that it is running, then refresh.",
};

function describePlace(session: SandboxSessionSummary) {
  const repository = session.repository ? plainText(session.repository) : "Repository unknown";
  const branch = session.branch ? plainText(session.branch) : "branch unknown";
  return `${repository} · ${branch}`;
}

/** Lists the conversations inside the Sandbox and opens one exactly. */
export function AgentSessionsDialog({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const { sessions, status, loading, stale, checkedAt, opencodeVersion, refresh } = useSandboxSessionsStore();
  const tabs = useSessionsStore((state) => state.tabs);
  const openSession = useSessionsStore((state) => state.openSession);
  const selectTab = useSessionsStore((state) => state.selectTab);
  const closeTab = useSessionsStore((state) => state.closeTab);
  const panes = useSessionsStore((state) => state.panes);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const show = (tabId: string) => {
    onClose();
    navigate(`/sessions?tabId=${tabId}`);
  };

  return (
    <Modal
      open
      title="Agent sessions"
      description="OpenCode conversations inside SureForge Sandbox."
      onClose={onClose}
      className="max-w-2xl"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p role="status" className="text-xs text-slate-400">
            {loading
              ? "Asking Sandbox. This can take up to half a minute."
              : checkedAt
                ? `${opencodeVersion ? `OpenCode ${plainText(opencodeVersion)} · ` : ""}${stale ? "Out of date, reported" : "Reported"} ${formatRelativeTime(checkedAt)}`
                : ""}
          </p>
          <button type="button" disabled={loading} onClick={() => void refresh()} className="tw-workspace-action">
            Refresh
          </button>
        </div>
      }
    >
      {!loading && status && status !== "ok" ? (
        <p role="alert" className="mb-3 text-sm text-amber-100">
          {problem[status]}
        </p>
      ) : null}
      {sessions.length ? (
        <ul aria-label="Conversations" className="max-h-96 space-y-2 overflow-y-auto">
          {sessions.map((session) => {
            const conversation = conversationFromSummary(session);
            const tab = tabs.find(({ hostId }) => hostId === conversationHostId(session.sessionId));
            // A tab that is not running and points at another folder, or at
            // nothing usable, can only be refused again: open a fresh one.
            const outdatedTab =
              tab &&
              conversation &&
              tab.sandboxConversation?.directory !== conversation.directory &&
              tab.paneIds.every((id) => !["connected", "connecting"].includes(panes[id]?.connectionState ?? ""))
                ? tab
                : undefined;
            const title = conversationTitle(session.title);
            return (
              <li
                key={session.sessionId}
                className="flex items-center justify-between gap-3 rounded-control border border-slate-700 px-3 py-2"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-slate-100">{title}</p>
                  <p className="truncate text-xs text-slate-400">{describePlace(session)}</p>
                  <p className="truncate font-mono text-[11px] text-slate-400">
                    {conversation
                      ? conversation.directory
                      : session.directory
                        ? "Its folder name has hidden characters, so it cannot be opened from here"
                        : "Folder unknown, so it cannot be opened from here"}
                  </p>
                </div>
                {tab && !outdatedTab ? (
                  <button
                    type="button"
                    aria-label={`Go to tab: ${title}`}
                    onClick={() => {
                      selectTab(tab.id);
                      show(tab.id);
                    }}
                    className="tw-workspace-action shrink-0"
                  >
                    Go to tab
                  </button>
                ) : (
                  <button
                    type="button"
                    aria-label={`Open: ${title}`}
                    disabled={!conversation}
                    onClick={() => {
                      if (!conversation) return;
                      if (outdatedTab) closeTab(outdatedTab.id);
                      show(openSession(sandboxConversationHost(conversation)));
                    }}
                    className="tw-workspace-action shrink-0"
                  >
                    Open
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      ) : status === "ok" ? (
        <p className="text-sm text-slate-400">No conversations yet. Start one from a Sandbox terminal.</p>
      ) : null}
    </Modal>
  );
}
