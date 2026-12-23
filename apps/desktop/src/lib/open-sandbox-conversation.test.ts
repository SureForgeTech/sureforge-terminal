import { beforeEach, expect, it } from "vitest";
import { useSessionsStore } from "../store/sessions-store";
import { openSandboxConversation } from "./open-sandbox-conversation";

const session = { sessionId: "ses_first1", title: "Fix", directory: "/workspace/a", repository: null, branch: null };
const tabs = () => useSessionsStore.getState().tabs;
const setState = (state: "connected" | "disconnected") =>
  tabs().forEach((tab) => tab.paneIds.forEach((id) => useSessionsStore.getState().setPaneState(id, state)));

beforeEach(() => useSessionsStore.setState({ tabs: [], panes: {}, activeTabId: undefined }));

it("reaches a stopped conversation by opening it afresh, but never replaces a running one", () => {
  const first = openSandboxConversation(session);
  setState("connected");
  expect(openSandboxConversation(session, { running: true })).toBe(first);

  setState("disconnected");
  // From the list, a stopped tab is only selected; the person resumes it.
  expect(openSandboxConversation(session)).toBe(first);
  const second = openSandboxConversation(session, { running: true });
  expect(second).not.toBe(first);
  expect(tabs().map(({ id }) => id)).toEqual([second]);
});

it("replaces a stopped tab for another folder, and opens nothing without a folder", () => {
  const first = openSandboxConversation(session);
  setState("disconnected");
  const moved = openSandboxConversation({ ...session, directory: "/workspace/b" });
  expect(moved).not.toBe(first);
  expect(tabs()).toMatchObject([{ sandboxConversation: { directory: "/workspace/b" } }]);
  expect(openSandboxConversation({ ...session, sessionId: "ses_other1", directory: null })).toBeUndefined();
  expect(tabs()).toHaveLength(1);
});
