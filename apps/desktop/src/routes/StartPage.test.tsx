// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isTauriRuntime } from "../lib/backend-runtime";
import { launchHostSession } from "../lib/launch-host-session";
import { useAppStore } from "../store/app-store";
import { useHostsStore } from "../store/hosts-store";
import { useSessionsStore } from "../store/sessions-store";
import { createLocalShellHostRecord } from "../types/host";
import { createSessionPane, createSessionTab } from "../types/session";
import { StartPage } from "./StartPage";

vi.mock("../lib/backend-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/backend-runtime")>()),
  isTauriRuntime: vi.fn(() => true),
  invokeTauriCommand: vi.fn().mockResolvedValue(null),
}));
vi.mock("../lib/launch-host-session", () => ({ launchHostSession: vi.fn() }));
vi.mock("../components/terminal/terminal-gpu-renderer", () => ({ preloadTerminalGpuRenderer: vi.fn() }));

beforeEach(() => {
  vi.mocked(isTauriRuntime).mockReturnValue(true);
  vi.mocked(launchHostSession).mockReset().mockResolvedValue({ ok: true, tabId: "first" });
  useAppStore.setState({ demoModeEnabled: false, openTerminalOnLaunch: true });
  useHostsStore.setState({ hosts: [] });
  useSessionsStore.setState({ tabs: [], panes: {}, activeTabId: undefined });
});
afterEach(cleanup);

function renderStart() {
  render(
    <MemoryRouter initialEntries={["/"]}>
      <Routes>
        <Route path="/" element={<StartPage />} />
        <Route path="/hosts" element={<p>Hosts page</p>} />
        <Route path="/sessions" element={<p>Sessions page</p>} />
      </Routes>
    </MemoryRouter>
  );
}

it("opens a local shell in the Mac app", async () => {
  renderStart();
  expect(await screen.findByText("Sessions page")).toBeTruthy();
  expect(launchHostSession).toHaveBeenCalledOnce();
  expect(launchHostSession).toHaveBeenCalledWith(
    expect.objectContaining({ protocol: "localShell" }),
    { newTab: false }
  );
});

it("goes back to the open tabs, with a shell in the front one, instead of adding one", async () => {
  const host = createLocalShellHostRecord();
  const pane = { ...createSessionPane(host), connectionState: "disconnected" as const };
  const tab = createSessionTab(host, pane);
  useSessionsStore.setState({ tabs: [tab], panes: { [pane.id]: pane }, activeTabId: tab.id });
  renderStart();
  expect(await screen.findByText("Sessions page")).toBeTruthy();
  expect(launchHostSession).not.toHaveBeenCalled();
  expect(useSessionsStore.getState().panes[pane.id]?.reconnectOnRestore).toBe(true);
  expect(useHostsStore.getState().hosts.map(({ id }) => id)).toEqual([host.id]);
});

it("shows the host list when the shell cannot open", async () => {
  vi.mocked(launchHostSession).mockResolvedValue({ ok: false, errorMessage: "no" });
  renderStart();
  expect(await screen.findByText("Hosts page")).toBeTruthy();
});

it.each([
  ["in the browser", () => vi.mocked(isTauriRuntime).mockReturnValue(false)],
  ["in the demo", () => useAppStore.setState({ demoModeEnabled: true })],
  ["when turned off in Settings", () => useAppStore.setState({ openTerminalOnLaunch: false })],
])("starts on the host list %s", (_name, arrange) => {
  arrange();
  renderStart();
  expect(screen.getByText("Hosts page")).toBeTruthy();
  expect(launchHostSession).not.toHaveBeenCalled();
});
