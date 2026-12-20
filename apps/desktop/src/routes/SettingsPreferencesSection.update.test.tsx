// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const updateMock = vi.hoisted(() => ({ checkForUpdates: vi.fn() }));

vi.mock("../lib/auto-update", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/auto-update")>()),
  checkForUpdates: updateMock.checkForUpdates,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { UpdateAvailableBanner } from "../components/common/UpdateAvailableBanner";
import { useAppStore } from "../store/app-store";
import { SettingsPreferencesSection } from "./SettingsPreferencesSection";

beforeEach(() => {
  useAppStore.setState({ updateResult: null, dismissedUpdateVersion: null });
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
    updateMock.checkForUpdates.mockResolvedValue({ available: true, version: "9.9.9" });
    checkFromSettings();

    expect(await screen.findByRole("button", { name: "Install and restart" })).toBeTruthy();
    expect(screen.getByText("Update 9.9.9 available.")).toBeTruthy();
  });

  it("offers an update the user dismissed earlier", async () => {
    useAppStore.setState({ dismissedUpdateVersion: "9.9.9" });
    updateMock.checkForUpdates.mockResolvedValue({ available: true, version: "9.9.9" });
    checkFromSettings();

    expect(await screen.findByRole("button", { name: "Install and restart" })).toBeTruthy();
  });

  it("offers no install button when the app is current", async () => {
    updateMock.checkForUpdates.mockResolvedValue({ available: false });
    checkFromSettings();

    expect(await screen.findByText("You’re on the latest version.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Install and restart" })).toBeNull();
  });
});
