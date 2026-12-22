// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const updateMock = vi.hoisted(() => ({ checkForUpdates: vi.fn() }));
vi.mock("../lib/auto-update", () => ({ checkForUpdates: updateMock.checkForUpdates }));

import type { UpdateCheckResult } from "../lib/auto-update";
import { useAppStore } from "../store/app-store";
import { useAutoUpdateCheck } from "./useAutoUpdateCheck";

let finishLaunchCheck: (result: UpdateCheckResult) => void;

beforeEach(() => {
  useAppStore.setState({ autoUpdateCheckOnLaunch: true, offlineMode: false, updateResult: null, dismissedUpdateVersion: null });
  updateMock.checkForUpdates.mockImplementation(
    () => new Promise((resolve) => { finishLaunchCheck = resolve; })
  );
  renderHook(() => useAutoUpdateCheck());
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ offlineMode: false });
});

it("stores what the launch check finds", async () => {
  await act(async () => finishLaunchCheck({ available: true, version: "9.9.9" }));
  expect(useAppStore.getState().updateResult).toEqual({ available: true, version: "9.9.9" });
});

it("keeps a newer result from Settings when the launch check finishes late", async () => {
  const requested = { available: true, version: "9.9.9" };
  useAppStore.getState().setRequestedUpdateResult(requested);
  await act(async () => finishLaunchCheck({ available: false }));
  expect(useAppStore.getState().updateResult).toBe(requested);
});

it("#753: does not start the launch check while Offline mode is on", () => {
  updateMock.checkForUpdates.mockClear();
  useAppStore.setState({ offlineMode: true });
  renderHook(() => useAutoUpdateCheck());

  expect(useAppStore.getState().autoUpdateCheckOnLaunch).toBe(true);
  expect(updateMock.checkForUpdates).not.toHaveBeenCalled();
});
