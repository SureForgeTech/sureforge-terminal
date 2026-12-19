// @vitest-environment happy-dom
//
// UX-1: a connect failure must reach the screen.
//
// The connect-error store and the banner component have their own tests, but
// neither proves the thing this change exists to guarantee: that the app
// shell shows the banner. Rendering the banner on its own would still pass
// with the banner removed from the shell — which is the original defect, a
// host that is down producing no on-screen output at all.
//
// So this renders the real AppShell and asserts the reported failure appears
// in it. Everything with a side effect (the sidebar, the command palette, the
// auto-update check, the dock badge, session restore) is mocked; the banner,
// its store, and the shell's own render path are real.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "../../store/app-store";
import { useSessionsStore } from "../../store/sessions-store";
import { createLocalShellHostRecord } from "../../types/host";
import { createSessionPane, createSessionTab } from "../../types/session";
import { setDockBadge } from "../../lib/dock-badge";
import { useConnectErrorStore } from "../../store/connect-error-store";
import type { BackendStatusResponse } from "../../lib/backend-contract";
import * as backendRuntime from "../../lib/backend-runtime";

vi.mock("./Sidebar", () => ({ Sidebar: () => null }));
vi.mock("./CommandPaletteDialog", () => ({ CommandPaletteDialog: () => null }));
vi.mock("../common/FirstRunTour", () => ({ FirstRunTour: () => null }));
vi.mock("../common/KeyboardCheatsheet", () => ({
  KeyboardCheatsheet: () => null,
}));
vi.mock("../common/UpdateAvailableBanner", () => ({
  UpdateAvailableBanner: () => null,
}));
vi.mock("../terminal/SessionRestoreManager", () => ({
  SessionRestoreManager: () => null,
}));
vi.mock("../../hooks/useAutoUpdateCheck", () => ({
  useAutoUpdateCheck: () => undefined,
}));
vi.mock("../../lib/dock-badge", () => ({ setDockBadge: vi.fn() }));

async function renderAppShell() {
  const { AppShell } = await import("./AppShell");
  return render(
    <MemoryRouter>
      <AppShell />
    </MemoryRouter>,
  );
}

function setDemoMode(enabled: boolean) {
  useAppStore.setState({ ...useAppStore.getState(), demoModeEnabled: enabled });
}

describe("AppShell", () => {
  it("imports successfully", async () => {
    const mod = await import("./AppShell");
    expect(mod).toBeDefined();
  });

  beforeEach(() => {
    // The shell renders the preview banner, which probes the backend. Left
    // real, that probe opened a socket to happy-dom's default document URL
    // (http://localhost:3000) on every render: the suite printed eight
    // "connect ECONNREFUSED" errors that the app then swallowed, so a genuine
    // failure on the same path would have been just as silent. The shell's
    // own behaviour does not depend on the probe, so it is answered here —
    // the same way PreviewBanner.test.tsx does it.
    vi.spyOn(backendRuntime, "probeBackendStatus").mockResolvedValue({
      ok: true,
    } satisfies BackendStatusResponse);
    useConnectErrorStore.getState().clearConnectError();
    setDemoMode(false);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useConnectErrorStore.getState().clearConnectError();
    setDemoMode(false);
  });

  it("badges only tabs waiting for sign-in and opens the pane that needs action", async () => {
    const workspace = useSessionsStore.getState();
    const badgeEnabled = useAppStore.getState().dockBadgeEnabled;
    const host = createLocalShellHostRecord();
    const active = { ...createSessionPane(host), connectionState: "connected" as const };
    const pending = { ...createSessionPane(host), connectionState: "pendingSecrets" as const };
    const secondPending = { ...createSessionPane(host), connectionState: "pendingSecrets" as const };
    const regularTab = createSessionTab(host, active);
    const pendingTab = {
      ...createSessionTab(host, secondPending),
      paneIds: [pending.id, secondPending.id],
    };
    vi.mocked(setDockBadge).mockClear();
    useAppStore.getState().setDockBadgeEnabled(true);
    useSessionsStore.setState({
      tabs: [regularTab, pendingTab],
      panes: { [active.id]: active, [pending.id]: pending, [secondPending.id]: secondPending },
      activeTabId: regularTab.id,
    });

    try {
      await renderAppShell();
      expect(setDockBadge).toHaveBeenLastCalledWith(1);
      fireEvent.click(screen.getByRole("button", { name: "1 tab needs sign-in" }));
      expect(useSessionsStore.getState().activeTabId).toBe(pendingTab.id);
      expect(useSessionsStore.getState().tabs.find((tab) => tab.id === pendingTab.id)?.activePaneId).toBe(pending.id);

      act(() => useAppStore.getState().setDockBadgeEnabled(false));
      expect(setDockBadge).toHaveBeenLastCalledWith(0);
      expect(screen.getByRole("button", { name: "1 tab needs sign-in" })).toBeDefined();

      act(() => {
        useAppStore.getState().setDockBadgeEnabled(true);
        useSessionsStore.setState({ tabs: [regularTab], panes: { [active.id]: active }, activeTabId: regularTab.id });
      });
      expect(setDockBadge).toHaveBeenLastCalledWith(0);
      expect(screen.queryByRole("button", { name: /needs sign-in/ })).toBeNull();
    } finally {
      cleanup();
      useSessionsStore.setState(workspace);
      useAppStore.getState().setDockBadgeEnabled(badgeEnabled);
    }
  });

  it("shows a reported connect failure in the shell", async () => {
    useConnectErrorStore
      .getState()
      .setConnectError(
        "Could not reach example.internal:22. Check that the host is reachable and try again.",
      );

    await renderAppShell();

    const banner = screen.getByRole("alert");
    expect(banner.textContent).toContain(
      "Could not reach example.internal:22.",
    );
  });

  it("shows nothing when there is no connect failure", async () => {
    await renderAppShell();

    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the shell usable when the backend probe fails", async () => {
    // The probe failure used to reach the console as a swallowed connection
    // error. Now it is answered: the preview banner reports the unreachable
    // backend and the shell around it still renders.
    vi.spyOn(backendRuntime, "probeBackendStatus").mockRejectedValue(
      new backendRuntime.BackendProbeError("unreachable", "Failed to fetch"),
    );

    await renderAppShell();

    await waitFor(() => {
      expect(
        screen
          .getAllByRole("alert")
          .some((alert) =>
            alert.textContent?.includes("Backend server unreachable"),
          ),
      ).toBe(true);
    });
  });

  it("shows the demo-mode banner in the shell when demo mode is on", async () => {
    // The banner's own test proves it renders; only the shell can prove it is
    // MOUNTED, which is the difference between "demo mode is indicated" and
    // "the user is told the output they are reading is fabricated".
    setDemoMode(true);

    await renderAppShell();

    expect(screen.queryByRole("status", { name: "Demo mode" })).not.toBeNull();
  });

  it("shows no demo-mode banner when demo mode is off", async () => {
    await renderAppShell();

    expect(screen.queryByRole("status", { name: "Demo mode" })).toBeNull();
  });
});
