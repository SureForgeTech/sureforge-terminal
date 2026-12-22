// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const STORAGE_KEY = "terminal-workspace-app";

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  vi.resetModules();
});

async function launchCheckSetting(native: boolean) {
  vi.resetModules();
  if (native) {
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn() });
  }
  const { useAppStore } = await import("./app-store");
  return useAppStore.getState().autoUpdateCheckOnLaunch;
}

async function offlineModeSetting(native: boolean) {
  vi.resetModules();
  if (native) {
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn() });
  }
  const { useAppStore } = await import("./app-store");
  return useAppStore.getState().offlineMode;
}

it("checks for updates on launch in a new Mac install", async () => {
  expect(await launchCheckSetting(true)).toBe(true);
});

it("does not check on launch in browser preview", async () => {
  expect(await launchCheckSetting(false)).toBe(false);
});

it("keeps the launch check off for an install that saved it off", async () => {
  window.localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ state: { autoUpdateCheckOnLaunch: false }, version: 6 })
  );
  expect(await launchCheckSetting(true)).toBe(false);
});

it("#753: starts with Offline mode off in a new Mac install", async () => {
  expect(await offlineModeSetting(true)).toBe(false);
});

it("#753: defaults a saved version-6 payload without Offline mode to off", async () => {
  window.localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ state: { autoUpdateCheckOnLaunch: true }, version: 6 })
  );
  expect(await offlineModeSetting(true)).toBe(false);
});

it("#753: keeps a saved Offline mode selection across a store reload", async () => {
  window.localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ state: { offlineMode: true }, version: 6 })
  );
  expect(await offlineModeSetting(true)).toBe(true);
  expect(await offlineModeSetting(true)).toBe(true);
});

it("#753: setting Offline mode preserves unrelated update state", async () => {
  vi.resetModules();
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn() });
  const { useAppStore } = await import("./app-store");
  const updateResult = { available: true, version: "9.9.9" };
  useAppStore.setState({
    autoUpdateCheckOnLaunch: true,
    updateResult,
    dismissedUpdateVersion: "1.2.3",
  });

  useAppStore.getState().setOfflineMode(true);

  expect(useAppStore.getState().offlineMode).toBe(true);
  expect(useAppStore.getState().autoUpdateCheckOnLaunch).toBe(true);
  expect(useAppStore.getState().updateResult).toBe(updateResult);
  expect(useAppStore.getState().dismissedUpdateVersion).toBe("1.2.3");
});
