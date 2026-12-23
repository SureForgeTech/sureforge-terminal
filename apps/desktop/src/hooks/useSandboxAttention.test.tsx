// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SandboxWaitingResponse } from "../lib/backend-contract";
import { sandboxConversationHost } from "../lib/sandbox-conversations";
import { useSandboxSessionsStore } from "../store/sandbox-sessions-store";
import { useSessionsStore } from "../store/sessions-store";
import { ATTENTION_CHECK_MS, ATTENTION_RECHECK_MS, useSandboxAttention } from "./useSandboxAttention";

const invoke = vi.fn();
let waiting: SandboxWaitingResponse;
const session = { sessionId: "ses_first1", title: "Fix", directory: "/workspace/a", repository: null, branch: null };
const count = (name: string) => invoke.mock.calls.filter(([command]) => command === `terminal_workspace_sandbox_${name}`).length;
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const shown = () => useSandboxSessionsStore.getState().waiting;

beforeEach(() => {
  vi.useFakeTimers();
  waiting = { status: "ok", waiting: [] };
  invoke.mockImplementation(async (command: string) =>
    command === "terminal_workspace_sandbox_waiting" ? waiting : { status: "ok", opencodeVersion: null, sessions: [session] }
  );
  Object.assign(window, { __TAURI_INTERNALS__: { invoke } });
  useSandboxSessionsStore.getState().reset();
  useSandboxSessionsStore.setState({ installed: true });
  useSessionsStore.setState({ tabs: [], panes: {}, activeTabId: undefined });
});
afterEach(() => {
  cleanup();
  useSandboxSessionsStore.getState().reset();
  vi.useRealTimers();
  invoke.mockReset();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

function runAgent() {
  const store = useSessionsStore.getState();
  store.openSession(sandboxConversationHost({ provider: "opencode", sessionId: "ses_busy01", directory: "/workspace/b", title: "" }));
  const paneId = useSessionsStore.getState().tabs[0]!.activePaneId;
  store.setPaneState(paneId, "connected");
  return () => act(() => store.setPaneState(paneId, "disconnected"));
}

it("asks nothing until an agent runs or the list is open", async () => {
  renderHook(() => useSandboxAttention());
  await settle(ATTENTION_CHECK_MS * 3);
  expect(count("waiting")).toBe(0);
  act(() => useSandboxSessionsStore.getState().setListOpen(true));
  await settle();
  expect(count("waiting")).toBe(1);
  act(() => useSandboxSessionsStore.getState().setListOpen(false));
  await settle(ATTENTION_CHECK_MS * 3);
  expect(count("waiting")).toBe(1);
});

it("shows a request, keeps it through a failed check, and clears it once resolved", async () => {
  runAgent();
  renderHook(() => useSandboxAttention());
  await settle();
  expect(shown()).toEqual([]);
  expect(count("sessions")).toBe(0);

  waiting = { status: "ok", waiting: [{ sessionId: "ses_first1", kind: "permission" }] };
  await settle(ATTENTION_CHECK_MS);
  expect(shown()).toHaveLength(1);
  // The list is read once for the name, not on every check.
  expect(count("sessions")).toBe(1);

  waiting = { status: "unavailable", waiting: [] };
  await settle(ATTENTION_RECHECK_MS);
  expect(shown()).toHaveLength(1);

  waiting = { status: "ok", waiting: [] };
  await settle(ATTENTION_RECHECK_MS);
  expect(shown()).toEqual([]);
  expect(count("sessions")).toBe(1);
});

it("stops, and clears the notice, when the last agent stops", async () => {
  waiting = { status: "ok", waiting: [{ sessionId: "ses_first1", kind: "question" }] };
  const stop = runAgent();
  renderHook(() => useSandboxAttention());
  await settle();
  expect(shown()).toHaveLength(1);
  stop();
  expect(shown()).toEqual([]);
  const before = count("waiting");
  await settle(ATTENTION_CHECK_MS * 3);
  expect(count("waiting")).toBe(before);
});

it("does not keep asking a Sandbox that is too old to answer", async () => {
  waiting = { status: "outdated", waiting: [] };
  runAgent();
  renderHook(() => useSandboxAttention());
  await settle(ATTENTION_CHECK_MS * 5);
  expect(count("waiting")).toBe(1);
});

it("ignores an answer that arrives after the last agent stopped", async () => {
  let answer: (reply: SandboxWaitingResponse) => void = () => undefined;
  invoke.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  const stop = runAgent();
  renderHook(() => useSandboxAttention());
  await settle();
  stop();
  answer({ status: "ok", waiting: [{ sessionId: "ses_first1", kind: "permission" }] });
  await settle(ATTENTION_CHECK_MS * 5);
  expect(shown()).toEqual([]);
  expect(count("waiting")).toBe(1);
});

it("never runs two checks at once, and only the latest one counts", async () => {
  const answers: Array<(reply: SandboxWaitingResponse) => void> = [];
  invoke.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
  renderHook(() => useSandboxAttention());
  const { setListOpen } = useSandboxSessionsStore.getState();
  for (const open of [true, false, true, false, true]) {
    act(() => setListOpen(open));
    await settle();
  }
  expect(answers).toHaveLength(1);
  answers[0]!({ status: "ok", waiting: [{ sessionId: "ses_first1", kind: "permission" }] });
  await settle();
  expect(answers).toHaveLength(2);
  expect(shown()).toEqual([]);
  answers[1]!({ status: "ok", waiting: [] });
  await settle();
  expect(shown()).toEqual([]);
});

it("looks up a conversation the list does not contain only once", async () => {
  waiting = { status: "ok", waiting: [{ sessionId: "ses_older1", kind: "question" }] };
  runAgent();
  renderHook(() => useSandboxAttention());
  await settle(ATTENTION_RECHECK_MS * 10);
  expect(count("waiting")).toBeGreaterThan(5);
  expect(count("sessions")).toBe(1);
  expect(shown()).toHaveLength(1);
});
