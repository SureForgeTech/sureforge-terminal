import { createLocalShellHostRecord, type HostRecord } from "../types/host";

const actions = [
  { id: "sandbox-open", label: "Sandbox · OpenCode" },
  { id: "sandbox-cursor", label: "Sandbox · Cursor" },
  { id: "sandbox-cursor-login", label: "Sandbox · Cursor sign-in" },
  { id: "sandbox-check", label: "Sandbox · Health check" },
] as const;

export type SandboxProtocol = (typeof actions)[number]["id"];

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
  return actions.find(({ id }) => id === hostId)?.id;
}
