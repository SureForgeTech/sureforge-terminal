import { createLocalShellHostRecord, type HostRecord } from "../types/host";
import type { SandboxSessionSummary } from "./backend-contract";
import { SANDBOX_CONVERSATION_PREFIX } from "./sandbox-targets";

/**
 * Names one conversation inside the Sandbox, so a tab can come back to it
 * after Terminal restarts. It holds no credentials. The Sandbox owns the
 * conversation: its launcher checks the ID and the folder again before it
 * opens anything.
 */
export interface SandboxConversation {
  provider: "opencode";
  sessionId: string;
  directory: string;
  /** What the list called it when it was opened. For display only. */
  title: string;
}

const SESSION_ID = /^ses[A-Za-z0-9_-]{3,100}$/;
// The names come from inside the guest. Control and invisible formatting
// characters could make one read as another.
const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;

export function plainText(value: string) {
  return value.replace(INVISIBLE, "").trim();
}

export function parseSandboxConversation(value: unknown): SandboxConversation | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { provider, sessionId, directory, title } = value as Record<string, unknown>;
  if (
    provider !== "opencode" ||
    typeof sessionId !== "string" ||
    !SESSION_ID.test(sessionId) ||
    typeof directory !== "string" ||
    !directory.startsWith("/") ||
    directory.length > 4096 ||
    // A folder that cannot be shown truthfully is not offered.
    plainText(directory) !== directory
  ) {
    return undefined;
  }
  return { provider, sessionId, directory, title: typeof title === "string" ? title.slice(0, 300) : "" };
}

export function conversationTitle(title: string) {
  return plainText(title) || "Untitled conversation";
}

/** `undefined` when the Sandbox did not say which folder it uses. */
export function conversationFromSummary(session: SandboxSessionSummary): SandboxConversation | undefined {
  return parseSandboxConversation({ provider: "opencode", ...session });
}

export function conversationHostId(sessionId: string) {
  return `${SANDBOX_CONVERSATION_PREFIX}${sessionId}`;
}

// Tabs keep the same reference object for as long as they live, so each one
// yields one stable host record.
const hosts = new WeakMap<SandboxConversation, HostRecord>();

/** The session machinery works on hosts; this stands in for one conversation. */
export function sandboxConversationHost(conversation: SandboxConversation): HostRecord {
  const existing = hosts.get(conversation);
  if (existing) return existing;
  const host: HostRecord = {
    ...createLocalShellHostRecord(),
    id: conversationHostId(conversation.sessionId),
    label: conversationTitle(conversation.title),
    hostname: "Sandbox",
    environment: {},
    sandboxConversation: conversation,
  };
  hosts.set(conversation, host);
  return host;
}

/** For a saved tab whose reference can no longer be read. */
export function unreadableConversationHost(hostId: string, title: string): HostRecord {
  return {
    ...createLocalShellHostRecord(),
    id: hostId,
    label: title,
    hostname: "Sandbox",
    environment: {},
  };
}
