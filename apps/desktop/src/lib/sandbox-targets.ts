import { createLocalShellHostRecord, type HostRecord } from "../types/host";

const actions = [
  { id: "sandbox-open", label: "Sandbox · OpenCode" },
  { id: "sandbox-cursor", label: "Sandbox · Cursor" },
  { id: "sandbox-cursor-login", label: "Sandbox · Cursor sign-in" },
  { id: "sandbox-check", label: "Sandbox · Health check" },
] as const;

/** A tab for one exact conversation: this prefix, then the conversation's ID. */
export const SANDBOX_CONVERSATION_PREFIX = "sandbox-session:";

export type SandboxProtocol = (typeof actions)[number]["id"] | "sandbox-session";

export const sandboxTargets: ReadonlyArray<{
  host: HostRecord;
}> = actions.map(({ id, label }) => ({
  host: {
    ...createLocalShellHostRecord(),
    id,
    label,
    hostname: "Sandbox",
    environment: {},
  },
}));

export function sandboxProtocol(hostId: string): SandboxProtocol | undefined {
  if (hostId === "sandbox-session" || hostId.startsWith(SANDBOX_CONVERSATION_PREFIX)) {
    return "sandbox-session";
  }
  return actions.find(({ id }) => id === hostId)?.id;
}
