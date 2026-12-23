import type { SandboxSessionSummary, SandboxWaitingSession } from "./backend-contract";
import { conversationTitle } from "./sandbox-conversations";

const reasons = {
  permission: "needs your permission",
  question: "has a question for you",
  input: "needs your input",
};

/** Why this conversation is waiting, or `undefined` when it is not. */
export function waitingReason(waiting: SandboxWaitingSession[], sessionId: string) {
  const kinds = waiting.filter((entry) => entry.sessionId === sessionId).map(({ kind }) => kind);
  const first = (["permission", "question", "input"] as const).find((kind) => kinds.includes(kind));
  return first && reasons[first];
}

export function waitingSessionIds(waiting: SandboxWaitingSession[]) {
  return [...new Set(waiting.map(({ sessionId }) => sessionId))];
}

export function describeWaiting(waiting: SandboxWaitingSession[], sessions: SandboxSessionSummary[]) {
  const ids = waitingSessionIds(waiting);
  const only = ids.length === 1 ? ids[0] : undefined;
  if (!only) return `${ids.length} agent sessions need you`;
  const session = sessions.find(({ sessionId }) => sessionId === only);
  return `${session ? conversationTitle(session.title) : "An agent session"} ${waitingReason(waiting, only)}`;
}
