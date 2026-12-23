// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sandboxConversationHost } from "../lib/sandbox-conversations";
import { SANDBOX_DETAILS_FRESH_MS, useSandboxSessionsStore } from "../store/sandbox-sessions-store";
import { useSessionsStore } from "../store/sessions-store";
import { useSandboxSessionsSync } from "./useSandboxSessionsSync";

const invoke = vi.fn();
let reply = { status: "ok", opencodeVersion: null, sessions: [] };
const checks = () => invoke.mock.calls.filter(([command]) => command === "terminal_workspace_sandbox_sessions").length;
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  reply = { status: "ok", opencodeVersion: null, sessions: [] };
  invoke.mockImplementation(async (command: string) => (command === "terminal_workspace_sandbox_installed" ? true : reply));
  Object.assign(window, { __TAURI_INTERNALS__: { invoke } });
  useSandboxSessionsStore.getState().reset();
  useSessionsStore.setState({ tabs: [], panes: {}, activeTabId: undefined });
});
afterEach(() => {
  cleanup();
  useSandboxSessionsStore.getState().reset();
  vi.useRealTimers();
  invoke.mockReset();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

function openConversation() {
  const store = useSessionsStore.getState();
  const tabId = store.openSession(
    sandboxConversationHost({ provider: "opencode", sessionId: "ses_first1", directory: "/workspace/a", title: "" })
  );
  const paneId = useSessionsStore.getState().tabs.find(({ id }) => id === tabId)!.activePaneId;
  return (state: "connected" | "disconnected") => act(() => store.setPaneState(paneId, state));
}

it("asks only while a running conversation is on screen", async () => {
  const setState = openConversation();
  setState("disconnected");
  const { rerender } = renderHook(({ visible }) => useSandboxSessionsSync(visible), { initialProps: { visible: true } });
  await settle(SANDBOX_DETAILS_FRESH_MS * 3);
  expect(checks()).toBe(0);

  setState("connected");
  await settle();
  expect(checks()).toBe(1);
  await settle(SANDBOX_DETAILS_FRESH_MS);
  expect(checks()).toBe(2);

  rerender({ visible: false });
  await settle(SANDBOX_DETAILS_FRESH_MS * 5);
  expect(checks()).toBe(2);
});

it("asks again when the conversation reconnects after a failed check", async () => {
  reply = { ...reply, status: "unavailable" };
  const setState = openConversation();
  renderHook(() => useSandboxSessionsSync(true));
  setState("connected");
  await settle(SANDBOX_DETAILS_FRESH_MS * 3);
  expect(checks()).toBe(1);

  reply = { ...reply, status: "ok" };
  setState("disconnected");
  setState("connected");
  await settle();
  expect(checks()).toBe(2);
  expect(useSandboxSessionsStore.getState().status).toBe("ok");
});
