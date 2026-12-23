// @vitest-environment happy-dom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setDockBadge } from "../lib/dock-badge";
import { useAppStore } from "../store/app-store";
import { useSandboxSessionsStore } from "../store/sandbox-sessions-store";
import { useSessionsStore } from "../store/sessions-store";
import { useDockBadgeSync } from "./useDockBadgeSync";

vi.mock("../lib/dock-badge", () => ({ setDockBadge: vi.fn() }));

beforeEach(() => {
  useSessionsStore.setState({ tabs: [], panes: {}, activeTabId: undefined });
  useSandboxSessionsStore.getState().reset();
  // One conversation with two requests is one thing to deal with.
  useSandboxSessionsStore.setState({
    waiting: [
      { sessionId: "ses_first1", kind: "permission" },
      { sessionId: "ses_first1", kind: "question" },
      { sessionId: "ses_second", kind: "input" },
    ],
  });
});
afterEach(() => {
  cleanup();
  useSandboxSessionsStore.getState().reset();
  vi.mocked(setDockBadge).mockReset();
});

it("counts each waiting conversation once, only when the badge is on", () => {
  useAppStore.setState({ dockBadgeEnabled: true });
  const { unmount } = renderHook(() => useDockBadgeSync());
  expect(setDockBadge).toHaveBeenLastCalledWith(2);
  unmount();
  useAppStore.setState({ dockBadgeEnabled: false });
  renderHook(() => useDockBadgeSync());
  expect(setDockBadge).toHaveBeenLastCalledWith(0);
});
