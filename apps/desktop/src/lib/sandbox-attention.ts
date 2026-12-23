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

/** Waiting conversations the list does not contain; it holds the newest ones. */
export function unlistedSessionIds(waiting: SandboxWaitingSession[], sessions: SandboxSessionSummary[]) {
  const known = new Set(sessions.map(({ sessionId }) => sessionId));
  return waitingSessionIds(waiting).filter((id) => !known.has(id));
}

/** The guest chooses the title, so it is kept apart from the reason. */
export function describeWaiting(waiting: SandboxWaitingSession[], sessions: SandboxSessionSummary[]) {
  const ids = waitingSessionIds(waiting);
  const only = ids.length === 1 ? ids[0] : undefined;
  if (!only) return { subject: `${ids.length} agent sessions`, reason: "need you" };
  const session = sessions.find(({ sessionId }) => sessionId === only);
  return {
    subject: session ? conversationTitle(session.title) : "An agent session",
    reason: waitingReason(waiting, only),
  };
}
