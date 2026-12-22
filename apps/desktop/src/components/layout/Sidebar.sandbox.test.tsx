// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { launchHostSession } from "../../lib/launch-host-session";
import { sandboxTargets } from "../../lib/sandbox-targets";
import { useAppStore } from "../../store/app-store";
import { useSessionsStore } from "../../store/sessions-store";
import { Sidebar } from "./Sidebar";

vi.mock("../../lib/backend-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/backend-runtime")>()),
  isTauriRuntime: () => true,
  invokeTauriCommand: vi.fn().mockResolvedValue(null),
}));

vi.mock("../../lib/launch-host-session", () => ({
  launchHostSession: vi.fn(),
}));

beforeEach(() => {
  useAppStore.setState({ demoModeEnabled: false, sidebarSearch: "" });
  useSessionsStore.setState({ tabs: [], panes: {}, activeTabId: undefined });
  vi.mocked(launchHostSession).mockResolvedValue({ ok: true, tabId: "local-tab" });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderSidebar() {
  render(
    <MemoryRouter>
      <Sidebar hidden={false} onHide={vi.fn()} />
    </MemoryRouter>
  );
}

it("offers a plain local shell without showing the Sandbox launcher section", () => {
  renderSidebar();

  expect(screen.queryByRole("button", { name: "Sandbox", exact: true })).toBeNull();
  expect(screen.queryByRole("region", { name: "SureForge Sandbox" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^(OpenCode|Cursor|Sign in to Cursor|Check Sandbox)$/ })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Open local terminal" }));
  expect(launchHostSession).toHaveBeenCalledOnce();
  expect(launchHostSession).toHaveBeenCalledWith(expect.objectContaining({
    label: "Local Shell",
    protocol: "localShell",
  }));
});

it("still selects an existing Sandbox tab from Sessions", () => {
  const openSession = useSessionsStore.getState().openSession;
  const openCodeTab = openSession(sandboxTargets[0]!.host);
  const cursorTab = openSession(sandboxTargets[1]!.host);

  renderSidebar();
  expect(useSessionsStore.getState().activeTabId).toBe(cursorTab);
  fireEvent.click(screen.getByRole("button", { name: /Sandbox · OpenCode/ }));

  const { activeTabId, tabs } = useSessionsStore.getState();
  expect(activeTabId).toBe(openCodeTab);
  expect(tabs.map(({ id }) => id)).toEqual([openCodeTab, cursorTab]);
  expect(launchHostSession).not.toHaveBeenCalled();
});
