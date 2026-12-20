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
