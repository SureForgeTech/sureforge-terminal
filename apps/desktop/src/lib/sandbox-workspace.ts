import type { SandboxSessionSummary } from "./backend-contract";
import { plainText, type SandboxConversation } from "./sandbox-conversations";

export type SandboxWorkspace =
  /** Nothing the Sandbox reported applies to this tab. */
  | { state: "unknown"; reason: string }
  /** The conversation reports another folder than the one this tab opened. */
  | { state: "mismatch"; directory: string }
  | {
      state: "confirmed" | "stale";
      directory: string;
      repository?: string;
      branch?: string;
      opencodeVersion?: string;
    };

interface LastAnswer {
  sessions: SandboxSessionSummary[];
  opencodeVersion: string | null;
  checkedAt?: string;
  stale: boolean;
}

const named = (value: string | null) => (value ? plainText(value) || undefined : undefined);

export function describeSandboxWorkspace(
  conversation: SandboxConversation | undefined,
  answer: LastAnswer
): SandboxWorkspace {
  if (!conversation) {
    return { state: "unknown", reason: "This tab is not tied to one conversation." };
  }
  if (!answer.checkedAt) {
    return { state: "unknown", reason: "Sandbox has not reported it yet." };
  }
  const session = answer.sessions.find(({ sessionId }) => sessionId === conversation.sessionId);
  if (!session?.directory) {
    return { state: "unknown", reason: "Sandbox did not report this conversation's folder." };
  }
  if (session.directory !== conversation.directory) {
    return { state: "mismatch", directory: plainText(session.directory) };
  }
  return {
    state: answer.stale ? "stale" : "confirmed",
    directory: plainText(session.directory),
    repository: named(session.repository),
    branch: named(session.branch),
    opencodeVersion: named(answer.opencodeVersion),
  };
}
