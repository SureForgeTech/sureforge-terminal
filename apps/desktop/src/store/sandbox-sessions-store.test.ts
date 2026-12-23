// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SANDBOX_DETAILS_FRESH_MS, useSandboxSessionsStore } from "./sandbox-sessions-store";

const invoke = vi.fn();
const session = { sessionId: "ses_first1", title: "Fix", directory: "/workspace/a", repository: null, branch: null };
const ok = { status: "ok", opencodeVersion: "2.5.1", sessions: [session] };

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(window, { __TAURI_INTERNALS__: { invoke } });
  useSandboxSessionsStore.getState().reset();
});
afterEach(() => {
  useSandboxSessionsStore.getState().reset();
  vi.useRealTimers();
  invoke.mockReset();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

it("asks the Sandbox once however many places want an answer", async () => {
  invoke.mockResolvedValue(ok);
  const { refresh } = useSandboxSessionsStore.getState();
  await Promise.all([refresh(), refresh()]);
  expect(invoke).toHaveBeenCalledOnce();
  expect(useSandboxSessionsStore.getState()).toMatchObject({ status: "ok", loading: false, stale: false, sessions: [session] });
  await refresh();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("marks the last answer out of date with time, or when a later check fails", async () => {
  invoke.mockResolvedValueOnce(ok);
  await useSandboxSessionsStore.getState().refresh();
  vi.advanceTimersByTime(SANDBOX_DETAILS_FRESH_MS);
  expect(useSandboxSessionsStore.getState().stale).toBe(true);

  invoke.mockResolvedValueOnce(ok);
  await useSandboxSessionsStore.getState().refresh();
  expect(useSandboxSessionsStore.getState().stale).toBe(false);

  invoke.mockResolvedValueOnce({ status: "unavailable", opencodeVersion: null, sessions: [] });
  await useSandboxSessionsStore.getState().refresh();
  expect(useSandboxSessionsStore.getState()).toMatchObject({ status: "unavailable", stale: true, sessions: [session] });
});

it("restores only a saved reference that names its own tab", async () => {
  const { useSessionsStore } = await import("./sessions-store");
  const merge = useSessionsStore.persist.getOptions().merge!;
  const saved = { provider: "opencode", sessionId: "ses_first1", directory: "/workspace/a", title: "Fix" };
  const restore = (hostId: string, sandboxConversation: unknown) => {
    const tab = { id: "t", title: "Fix", hostId, paneIds: [], activePaneId: "p", sandboxConversation };
    return (merge({ tabs: [tab], panes: {} }, useSessionsStore.getState()) as { tabs: Array<{ sandboxConversation?: unknown }> })
      .tabs[0]?.sandboxConversation;
  };
  expect(restore("sandbox-session:ses_first1", saved)).toEqual(saved);
  expect(restore("sandbox-session:ses_other1", saved)).toBeUndefined();
  expect(restore("sandbox-session:ses_first1", { ...saved, directory: "relative" })).toBeUndefined();
});
