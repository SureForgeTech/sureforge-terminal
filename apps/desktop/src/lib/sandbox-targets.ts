import { createLocalShellHostRecord, type HostRecord } from "../types/host";

const actions = [
  { id: "sandbox-open", label: "Sandbox · OpenCode", button: "OpenCode" },
  { id: "sandbox-cursor", label: "Sandbox · Cursor", button: "Cursor" },
  { id: "sandbox-cursor-login", label: "Sandbox · Cursor sign-in", button: "Sign in to Cursor" },
  { id: "sandbox-check", label: "Sandbox · Health check", button: "Check Sandbox" },
] as const;

export type SandboxProtocol = (typeof actions)[number]["id"];

export const sandboxTargets: ReadonlyArray<{
  host: HostRecord;
  button: string;
}> = actions.map(({ id, label, button }) => ({
  button,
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
