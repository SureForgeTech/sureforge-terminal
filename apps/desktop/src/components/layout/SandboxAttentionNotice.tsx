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

  const open = () => {
    const only = ids.length === 1 ? sessions.find(({ sessionId }) => sessionId === ids[0]) : undefined;
    const tabId = only && openSandboxConversation(only, { running: true });
    if (tabId) navigate(`/sessions?tabId=${tabId}`);
    else setListOpen(true);
  };

  return (
    <span role="status" className="min-w-0">
      {ids.length ? (
        <button type="button" onClick={open} className="tw-workspace-action max-w-full truncate">
          {describeWaiting(waiting, sessions)}
        </button>
      ) : null}
    </span>
  );
}
