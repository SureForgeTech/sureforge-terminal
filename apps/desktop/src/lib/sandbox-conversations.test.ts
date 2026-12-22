import { describe, expect, it } from "vitest";
import { buildBackendConnection } from "./connections";
import { conversationFromSummary, parseSandboxConversation, sandboxConversationHost } from "./sandbox-conversations";
import { sandboxProtocol } from "./sandbox-targets";
import { describeSandboxWorkspace } from "./sandbox-workspace";

const saved = { provider: "opencode", sessionId: "ses_first1", directory: "/workspace/a", title: "Fix" } as const;
const reported = { sessionId: "ses_first1", title: "Fix", directory: "/workspace/a", repository: "owner/name", branch: "main" };
const answer = { sessions: [reported], opencodeVersion: "2.5.1", checkedAt: "2026-12-22T00:00:00Z", stale: false };

describe("Sandbox conversations", () => {
  it.each([
    undefined,
    "ses_first1",
    { ...saved, provider: "grok" },
    { ...saved, sessionId: "--help" },
    { ...saved, sessionId: "ses_first1 x" },
    { ...saved, directory: "workspace" },
    { ...saved, directory: "/work\u202espace" },
    { ...saved, directory: null },
  ])("refuses an unusable saved reference %#", (value) => {
    expect(parseSandboxConversation(value)).toBeUndefined();
  });

  it("sends only the ID and folder to the launcher", () => {
    const host = sandboxConversationHost(conversationFromSummary(reported)!);
    expect(sandboxProtocol(host.id)).toBe("sandbox-session");
    expect(buildBackendConnection(host, [])).toMatchObject({
      protocol: "sandbox-session",
      password: "",
      username: "",
      sandboxConversation: { sessionId: "ses_first1", directory: "/workspace/a" },
    });
  });

  it("strips characters that could disguise a name", () => {
    expect(sandboxConversationHost({ ...saved, title: "a\u202eb\u0007" }).label).toBe("ab");
    expect(sandboxConversationHost({ ...saved, title: "" }).label).toBe("Untitled conversation");
  });
});

describe("Sandbox workspace", () => {
  it("shows what the Sandbox confirmed for this conversation", () => {
    expect(describeSandboxWorkspace(saved, answer)).toEqual({
      state: "confirmed",
      directory: "/workspace/a",
      repository: "owner/name",
      branch: "main",
      opencodeVersion: "2.5.1",
    });
  });

  it("does not mix up two folders of one repository", () => {
    const other = { ...reported, sessionId: "ses_second", directory: "/workspace/b", branch: "fix" };
    const both = { ...answer, sessions: [other, reported] };
    expect(describeSandboxWorkspace(saved, both)).toMatchObject({ directory: "/workspace/a", branch: "main" });
    expect(describeSandboxWorkspace({ ...saved, sessionId: "ses_second", directory: "/workspace/b" }, both)).toMatchObject({
      directory: "/workspace/b",
      branch: "fix",
    });
  });

  it("says unknown, stale or mismatched rather than guessing", () => {
    expect(describeSandboxWorkspace(undefined, answer).state).toBe("unknown");
    expect(describeSandboxWorkspace(saved, { ...answer, checkedAt: undefined }).state).toBe("unknown");
    expect(describeSandboxWorkspace(saved, { ...answer, sessions: [] }).state).toBe("unknown");
    expect(describeSandboxWorkspace(saved, { ...answer, stale: true }).state).toBe("stale");
    expect(describeSandboxWorkspace(saved, { ...answer, sessions: [{ ...reported, directory: "/workspace/b" }] })).toEqual({
      state: "mismatch",
      directory: "/workspace/b",
    });
    expect(
      describeSandboxWorkspace(saved, { ...answer, opencodeVersion: null, sessions: [{ ...reported, repository: null, branch: null }] })
    ).toEqual({ state: "confirmed", directory: "/workspace/a", repository: undefined, branch: undefined, opencodeVersion: undefined });
  });
});
