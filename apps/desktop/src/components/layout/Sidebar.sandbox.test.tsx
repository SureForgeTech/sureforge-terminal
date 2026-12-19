// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../../store/app-store";
import { useSessionsStore } from "../../store/sessions-store";
import { Sidebar } from "./Sidebar";

const { native } = vi.hoisted(() => ({ native: vi.fn<() => boolean>() }));
vi.mock("../../lib/backend-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/backend-runtime")>()),
  isTauriRuntime: native,
}));

beforeEach(() => {
  native.mockReturnValue(true);
  useAppStore.setState({ demoModeEnabled: false, sidebarSearch: "" });
  useSessionsStore.setState({ tabs: [], panes: {}, activeTabId: undefined });
});
afterEach(cleanup);

function renderSidebar() {
  render(
    <MemoryRouter>
      <Sidebar hidden={false} onHide={vi.fn()} />
    </MemoryRouter>
  );
}

it("opens each fixed Sandbox action and focuses an existing tab on repeat", () => {
  renderSidebar();
  const sidebar = within(screen.getByRole("region", { name: "SureForge Sandbox" }));
  for (const [name, id] of [
    ["OpenCode", "sandbox-open"],
    ["Cursor", "sandbox-cursor"],
    ["Sign in to Cursor", "sandbox-cursor-login"],
    ["Check Sandbox", "sandbox-check"],
  ]) {
    fireEvent.click(sidebar.getByRole("button", { name }));
    const state = useSessionsStore.getState();
    expect(state.tabs.find(({ id }) => id === state.activeTabId)?.hostId).toBe(id);
  }

  fireEvent.click(sidebar.getByRole("button", { name: "OpenCode" }));
  const state = useSessionsStore.getState();
  expect(state.tabs).toHaveLength(4);
  expect(state.activeTabId).toBe(state.tabs[0]?.id);
  expect(state.panes[state.tabs[0]!.activePaneId]?.persistOutputPreview).toBe(false);
});

it.each(["browser", "demo"])("hides the native Sandbox launcher in %s mode", (mode) => {
  native.mockReturnValue(mode !== "browser");
  useAppStore.setState({ demoModeEnabled: mode === "demo" });
  renderSidebar();
  expect(screen.queryByRole("region", { name: "SureForge Sandbox" })).toBeNull();
});
