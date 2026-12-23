import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { findConversationTab, openSandboxConversation } from "../../lib/open-sandbox-conversation";
import { unlistedSessionIds, waitingReason } from "../../lib/sandbox-attention";
import { conversationTitle, plainText } from "../../lib/sandbox-conversations";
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
  const { sessions, waiting, status, loading, stale, checkedAt, opencodeVersion, refresh } = useSandboxSessionsStore();
  // Re-render when a tab opens, stops or closes; the lookup reads the store.
  useSessionsStore((state) => state.tabs);
  useSessionsStore((state) => state.panes);
  const unlistedCount = unlistedSessionIds(waiting, sessions).length;
  // Those that need the person come first; the rest keep their order.
  const ordered = [...sessions].sort(
    (left, right) =>
      Number(Boolean(waitingReason(waiting, right.sessionId))) - Number(Boolean(waitingReason(waiting, left.sessionId)))
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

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
      {!loading && unlistedCount ? (
        <p className="mb-3 text-sm text-amber-100">
          {unlistedCount === 1 ? "A conversation that is not in this list needs you." : `${unlistedCount} conversations that are not in this list need you.`}{" "}
          Open it from a Sandbox terminal.
        </p>
      ) : null}
      {sessions.length ? (
        <ul aria-label="Conversations" className="max-h-96 space-y-2 overflow-y-auto">
          {ordered.map((session) => {
            const { tab, conversation, outdated } = findConversationTab(session);
            const reason = waitingReason(waiting, session.sessionId);
            const title = conversationTitle(session.title);
            return (
              <li
                key={session.sessionId}
                className="flex items-center justify-between gap-3 rounded-control border border-slate-700 px-3 py-2"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-slate-100">{title}</p>
                  {reason ? <p className="text-xs font-medium text-amber-200">It {reason}</p> : null}
                  <p className="truncate text-xs text-slate-400">{describePlace(session)}</p>
                  <p className="truncate font-mono text-[11px] text-slate-400">
                    {conversation
                      ? conversation.directory
                      : session.directory
                        ? "Its folder name has hidden characters, so it cannot be opened from here"
                        : "Folder unknown, so it cannot be opened from here"}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label={`${tab && !outdated ? "Go to tab" : "Open"}: ${title}`}
                  disabled={!conversation && !tab}
                  onClick={() => {
                    const tabId = openSandboxConversation(session, { running: Boolean(reason) });
                    if (!tabId) return;
                    onClose();
                    navigate(`/sessions?tabId=${tabId}`);
                  }}
                  className="tw-workspace-action shrink-0"
                >
                  {tab && !outdated ? "Go to tab" : "Open"}
                </button>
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
