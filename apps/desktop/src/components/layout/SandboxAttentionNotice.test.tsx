// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openSandboxConversation } from "../../lib/open-sandbox-conversation";
import { useSandboxSessionsStore } from "../../store/sandbox-sessions-store";
import { useSessionsStore } from "../../store/sessions-store";
import { SandboxAttentionNotice } from "./SandboxAttentionNotice";

const session = { sessionId: "ses_first1", title: "Fix login", directory: "/workspace/a", repository: null, branch: null };

beforeEach(() => {
  useSessionsStore.setState({ tabs: [], panes: {}, activeTabId: undefined });
  useSandboxSessionsStore.getState().reset();
  useSandboxSessionsStore.setState({ sessions: [session], waiting: [{ sessionId: "ses_first1", kind: "permission" }] });
});
afterEach(() => {
  cleanup();
  useSandboxSessionsStore.getState().reset();
});

const show = () => render(<MemoryRouter><SandboxAttentionNotice /></MemoryRouter>);

it("opens a stopped conversation again rather than only showing its tab", () => {
  const stopped = openSandboxConversation(session)!;
  const { tabs, setPaneState } = useSessionsStore.getState();
  tabs[0]!.paneIds.forEach((id) => setPaneState(id, "disconnected"));
  show();
  fireEvent.click(screen.getByRole("button", { name: "Fix login needs your permission" }));
  const after = useSessionsStore.getState().tabs;
  expect(after).toHaveLength(1);
  expect(after[0]!.id).not.toBe(stopped);
});

it("opens the list when several conversations wait", () => {
  useSandboxSessionsStore.setState({
    waiting: [{ sessionId: "ses_first1", kind: "permission" }, { sessionId: "ses_second", kind: "question" }],
  });
  show();
  fireEvent.click(screen.getByRole("button", { name: "2 agent sessions need you" }));
  expect(useSandboxSessionsStore.getState().listOpen).toBe(true);
  expect(useSessionsStore.getState().tabs).toHaveLength(0);
});
