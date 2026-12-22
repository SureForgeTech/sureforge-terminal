// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const updateMock = vi.hoisted(() => ({
  checkForUpdates: vi.fn(),
  installUpdateAndRestart: vi.fn(),
}));

vi.mock("../lib/auto-update", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/auto-update")>()),
  checkForUpdates: updateMock.checkForUpdates,
  installUpdateAndRestart: updateMock.installUpdateAndRestart,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { UpdateAvailableBanner } from "../components/common/UpdateAvailableBanner";
import { useAppStore } from "../store/app-store";
import { SettingsPreferencesSection } from "./SettingsPreferencesSection";

beforeEach(() => {
  useAppStore.setState({
    autoUpdateCheckOnLaunch: false,
    offlineMode: false,
    updateResult: null,
    dismissedUpdateVersion: null,
  });
});

afterEach(cleanup);

function checkFromSettings() {
  render(
    <>
      <UpdateAvailableBanner />
      <SettingsPreferencesSection />
    </>
  );
  fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
}

describe("Settings > Check for updates", () => {
  it("offers the install button when an update is available", async () => {
    updateMock.checkForUpdates.mockImplementation(async () => ({ available: true, version: "9.9.9" }));
    checkFromSettings();

    expect(await screen.findByRole("button", { name: "Install and restart" })).toBeTruthy();
    expect(screen.getByText("Update 9.9.9 available.")).toBeTruthy();
  });

  it("offers an update the user dismissed earlier", async () => {
    useAppStore.setState({ dismissedUpdateVersion: "9.9.9" });
    updateMock.checkForUpdates.mockImplementation(async () => ({ available: true, version: "9.9.9" }));
    checkFromSettings();

    expect(await screen.findByRole("button", { name: "Install and restart" })).toBeTruthy();
  });

  const REFUSED = ["live-sessions:1", "Restarting will close 1 live SSH session. Install anyway?"] as const;
  const FAILED = ["network down", "Update 9.9.9 could not be installed: network down"] as const;

  it.each([
    [...REFUSED, true],
    [...REFUSED, false],
    [...FAILED, true],
    [...FAILED, false],
  ] as const)("starts fresh when checked again after %s (%s, dismissed: %s)", async (reason, warning, dismiss) => {
    updateMock.checkForUpdates.mockImplementation(async () => ({ available: true, version: "9.9.9" }));
    updateMock.installUpdateAndRestart.mockRejectedValue(new Error(reason));
    checkFromSettings();
    fireEvent.click(await screen.findByRole("button", { name: "Install and restart" }));
    await screen.findByText(warning);

    if (dismiss) {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(screen.queryByText(warning)).toBeNull();
    }
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    await waitFor(() => expect(screen.queryByText(warning)).toBeNull());

    const install = await screen.findByRole("button", { name: "Install and restart" });
    fireEvent.click(install);
    await screen.findByText(warning);
    // Never forced: the app has to count the sessions open now.
    expect(updateMock.installUpdateAndRestart.mock.calls).toEqual([[false], [false]]);
  });

  it.each([REFUSED, FAILED])("starts fresh when a hidden install ends with %s", async (reason, warning) => {
    let failInstall: (error: Error) => void = () => {};
    updateMock.checkForUpdates.mockImplementation(async () => ({ available: true, version: "9.9.9" }));
    updateMock.installUpdateAndRestart.mockImplementation(
      () => new Promise((_resolve, reject) => { failInstall = reject; })
    );
    checkFromSettings();
    fireEvent.click(await screen.findByRole("button", { name: "Install and restart" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await act(async () => failInstall(new Error(reason)));

    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    fireEvent.click(await screen.findByRole("button", { name: "Install and restart" }));
    expect(screen.queryByText(warning)).toBeNull();
    expect(updateMock.installUpdateAndRestart.mock.calls).toEqual([[false], [false]]);
  });

  it("keeps showing a running install, and the warning it ends with", async () => {
    let failInstall: (error: Error) => void = () => {};
    updateMock.checkForUpdates.mockImplementation(async () => ({ available: true, version: "9.9.9" }));
    updateMock.installUpdateAndRestart.mockImplementation(
      () => new Promise((_resolve, reject) => { failInstall = reject; })
    );
    checkFromSettings();
    fireEvent.click(await screen.findByRole("button", { name: "Install and restart" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));

    expect(await screen.findByText("Downloading update…")).toBeTruthy();
    await act(async () => failInstall(new Error(REFUSED[0])));
    expect(screen.getByText(REFUSED[1])).toBeTruthy();
  });

  it("offers no install button when the app is current", async () => {
    updateMock.checkForUpdates.mockResolvedValue({ available: false });
    checkFromSettings();

    expect(await screen.findByText("You’re on the latest version.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Install and restart" })).toBeNull();
  });

  it("#753: Offline mode disables update controls and hides an idle install offer", async () => {
    useAppStore.setState({ autoUpdateCheckOnLaunch: true });
    updateMock.checkForUpdates.mockResolvedValue({ available: true, version: "9.9.9" });
    checkFromSettings();
    expect(await screen.findByRole("button", { name: "Install and restart" })).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: "Offline mode" }));

    const launchCheck = screen.getByRole("checkbox", { name: "Check for updates on launch" });
    expect(launchCheck).toHaveProperty("disabled", true);
    expect(launchCheck).toHaveProperty("checked", true);
    expect(screen.getByRole("button", { name: "Check for updates" })).toHaveProperty("disabled", true);
    expect(screen.getByText("Not used while Offline mode is on.")).toBeTruthy();
    expect(screen.getByText("Unavailable while Offline mode is on.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Install and restart" })).toBeNull();
  });

  it("#753: changing Offline mode clears a leftover live-session warning", async () => {
    const warning = "Restarting will close 2 live SSH sessions. Install anyway?";
    updateMock.checkForUpdates.mockResolvedValue({ available: true, version: "9.9.9" });
    updateMock.installUpdateAndRestart.mockRejectedValue(new Error("live-sessions:2"));
    checkFromSettings();
    fireEvent.click(await screen.findByRole("button", { name: "Install and restart" }));
    expect(await screen.findByText(warning)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close sessions and install" })).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: "Offline mode" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Offline mode" }));

    expect(await screen.findByRole("button", { name: "Install and restart" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Close sessions and install" })).toBeNull();
    expect(screen.queryByText(warning)).toBeNull();
  });

  it("#753: Offline mode keeps an already running install visible", async () => {
    updateMock.checkForUpdates.mockResolvedValue({ available: true, version: "9.9.9" });
    updateMock.installUpdateAndRestart.mockImplementation(() => new Promise<void>(() => {}));
    checkFromSettings();
    expect(await screen.findByRole("button", { name: "Install and restart" })).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: "Offline mode" }));
    expect(screen.queryByRole("button", { name: "Install and restart" })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Offline mode" }));
    fireEvent.click(await screen.findByRole("button", { name: "Install and restart" }));
    expect(await screen.findByText("Downloading update…")).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: "Offline mode" }));

    expect(screen.getByText("Downloading update…")).toBeTruthy();
  });

  async function failInstallWhileOffline(reason: string) {
    let rejectInstall: (error: Error) => void = () => {};
    updateMock.checkForUpdates.mockResolvedValue({ available: true, version: "9.9.9" });
    updateMock.installUpdateAndRestart.mockImplementation(
      () => new Promise<void>((_resolve, reject) => { rejectInstall = reject; })
    );
    checkFromSettings();
    fireEvent.click(await screen.findByRole("button", { name: "Install and restart" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Offline mode" }));
    await act(async () => rejectInstall(new Error(reason)));
  }

  it("#753: shows why a running install failed under Offline mode, without an install button", async () => {
    await failInstallWhileOffline("disk full");

    expect(screen.getByText("Update 9.9.9 could not be installed: disk full")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Install and restart" })).toBeNull();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: "Offline mode" }));

    expect(screen.queryByText("Update 9.9.9 could not be installed: disk full")).toBeNull();
    expect(screen.getByRole("button", { name: "Install and restart" })).toHaveProperty("disabled", false);
  });

  it("#753: a live-session refusal under Offline mode leaves no forced install behind", async () => {
    await failInstallWhileOffline("live-sessions:2");

    expect(screen.queryByRole("status", { name: "Update available" })).toBeNull();

    fireEvent.click(screen.getByRole("checkbox", { name: "Offline mode" }));

    expect(screen.getByRole("button", { name: "Install and restart" })).toHaveProperty("disabled", false);
    expect(screen.queryByRole("button", { name: "Close sessions and install" })).toBeNull();
  });
});
