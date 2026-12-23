import { useNavigate } from "react-router-dom";
import { openSandboxConversation } from "../../lib/open-sandbox-conversation";
import { describeWaiting, waitingSessionIds } from "../../lib/sandbox-attention";
import { useSandboxSessionsStore } from "../../store/sandbox-sessions-store";

/** Says which agent session waits for the person, and goes straight to it. */
export function SandboxAttentionNotice() {
  const navigate = useNavigate();
  const waiting = useSandboxSessionsStore((state) => state.waiting);
  const sessions = useSandboxSessionsStore((state) => state.sessions);
  const setListOpen = useSandboxSessionsStore((state) => state.setListOpen);
  const ids = waitingSessionIds(waiting);
  const { subject, reason } = describeWaiting(waiting, sessions);

  const open = () => {
    const only = ids.length === 1 ? sessions.find(({ sessionId }) => sessionId === ids[0]) : undefined;
    const tabId = only && openSandboxConversation(only, { running: true });
    if (tabId) navigate(`/sessions?tabId=${tabId}`);
    else setListOpen(true);
  };

  return (
    <span role="status" className="min-w-0 shrink-[20]">
      {ids.length ? (
        <button
          type="button"
          onClick={open}
          title={`${subject} ${reason}`}
          className="tw-workspace-action flex max-w-full gap-1 overflow-hidden whitespace-nowrap"
        >
          {/* The title gives way; the reason keeps its width. */}
          <span className="min-w-0 max-w-40 truncate">{subject}</span>{" "}
          <span className="shrink-0">{reason}</span>
        </button>
      ) : null}
    </span>
  );
}
