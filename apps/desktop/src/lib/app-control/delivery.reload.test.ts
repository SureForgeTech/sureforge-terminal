// #768: a request that was already handled must not come back when the renderer
// reloads. This drives the real receiver, gate and stores against a stand-in
// for the native inbox, which outlives the page the way the native one does.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPane, SessionTab } from "../../types/session";

vi.mock("../launch-host-session", () => ({
  launchHostSession: vi.fn(),
}));
vi.mock("./navigation", () => ({
  navigateToSessionTab: vi.fn(),
}));

import {
  APP_CONTROL_DIALOG_SPACING_MS,
  resetAppControlStoreForTests,
  useAppControlStore,
} from "../../store/app-control-store";
import { useAppStore } from "../../store/app-store";
import { useSessionsStore } from "../../store/sessions-store";
import {
  createAppControlReceiver,
  type AppControlReceiver,
  type AppControlUrlPayload,
} from "./delivery";
import { navigateToSessionTab } from "./navigation";

const focusUrl = "terminal-workspace://v1/focus?tab=tab-logs";

/** `AppControlInbox` and `forward_app_control_url` in src-tauri/src/main.rs. */
function nativeShell() {
  let nextId = 0;
  let inbox: AppControlUrlPayload[] = [];
  let listener: ((payload: AppControlUrlPayload) => void) | undefined;
  return {
    open(url: string) {
      nextId += 1;
      const payload = { id: nextId, url };
      inbox.push(payload);
      listener?.(payload);
    },
    source: {
      listen: async (handler: (payload: AppControlUrlPayload) => void) => {
        listener = handler;
        return () => {
          listener = undefined;
        };
      },
      drain: async () => {
        const queued = inbox;
        inbox = [];
        return queued;
      },
    },
  };
}

let receiver: AppControlReceiver | undefined;

async function startRenderer(native: ReturnType<typeof nativeShell>) {
  receiver = createAppControlReceiver(native.source);
  await receiver.start();
}

/** A reload loses everything the page held in memory; the native inbox stays. */
async function reloadRenderer(native: ReturnType<typeof nativeShell>) {
  await vi.advanceTimersByTimeAsync(APP_CONTROL_DIALOG_SPACING_MS);
  receiver?.stop();
  resetAppControlStoreForTests();
  await startRenderer(native);
}

function pendingRequest() {
  return useAppControlStore.getState().pending;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  resetAppControlStoreForTests();
  useAppStore.setState({ appControlEnabled: true });
  useSessionsStore.setState({
    tabs: [{ id: "tab-logs", title: "Deploy logs", hostId: "host-a", paneIds: ["pane-logs"] } as SessionTab],
    panes: { "pane-logs": { id: "pane-logs", hostId: "host-a", connectionState: "connected" } as SessionPane },
    activeTabId: undefined,
  });
});

afterEach(() => {
  receiver?.stop();
  receiver = undefined;
  resetAppControlStoreForTests();
  useAppStore.setState({ appControlEnabled: false });
  vi.useRealTimers();
});

describe("app-control requests across a renderer reload (#768)", () => {
  it("does not ask again for a request that was allowed", async () => {
    const native = nativeShell();
    await startRenderer(native);
    native.open(focusUrl);
    useAppControlStore.getState().approvePendingRequest();
    await vi.advanceTimersByTimeAsync(0);
    expect(navigateToSessionTab).toHaveBeenCalledTimes(1);

    await reloadRenderer(native);
    expect(pendingRequest()).toBeNull();
    expect(navigateToSessionTab).toHaveBeenCalledTimes(1);
  });

  it("does not ask again for a request that was cancelled", async () => {
    const native = nativeShell();
    await startRenderer(native);
    native.open(focusUrl);
    expect(pendingRequest()).not.toBeNull();
    useAppControlStore.getState().cancelPendingRequest();

    await reloadRenderer(native);
    expect(pendingRequest()).toBeNull();
  });

  it("does not ask for a request that was ignored while the setting was off", async () => {
    useAppStore.setState({ appControlEnabled: false });
    const native = nativeShell();
    await startRenderer(native);
    native.open(focusUrl);
    expect(pendingRequest()).toBeNull();

    useAppStore.setState({ appControlEnabled: true });
    await reloadRenderer(native);
    expect(pendingRequest()).toBeNull();
  });

  it("asks once for a request that arrived before the first start", async () => {
    const native = nativeShell();
    native.open(focusUrl);
    await startRenderer(native);
    expect(pendingRequest()?.kind).toBe("focus");
    useAppControlStore.getState().cancelPendingRequest();

    await reloadRenderer(native);
    expect(pendingRequest()).toBeNull();
  });

  it("still asks for a new request after the reload", async () => {
    const native = nativeShell();
    await startRenderer(native);
    native.open(focusUrl);
    useAppControlStore.getState().cancelPendingRequest();
    await reloadRenderer(native);

    native.open(focusUrl);
    expect(pendingRequest()?.kind).toBe("focus");
  });
});
