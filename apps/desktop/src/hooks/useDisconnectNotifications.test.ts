// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDisconnectNotifications } from "./useDisconnectNotifications";
import { fireNotification } from "../lib/notifications";
import { useAppStore } from "../store/app-store";
import { useSessionsStore } from "../store/sessions-store";
import { createSessionPane, createSessionTab } from "../types/session";
import { sampleHosts } from "../types/host";

vi.mock("../lib/notifications", () => ({
  fireNotification: vi.fn(async () => true),
}));

const baseAppState = useAppStore.getState();
const baseSessionState = useSessionsStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
  // Background: window not focused, so the active-pane suppression never
  // hides the transition under test.
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  useAppStore.setState({ ...baseAppState, notificationsEnabled: true });
});

afterEach(() => {
  cleanup();
  useAppStore.setState(baseAppState);
  useSessionsStore.setState(baseSessionState);
  vi.restoreAllMocks();
});

describe("useDisconnectNotifications", () => {
  it("imports successfully", async () => {
    const mod = await import("./useDisconnectNotifications");
    expect(mod).toBeDefined();
  });

  it("fires one notification for one drop even though retries cycle connecting -> error", () => {
    const pane = createSessionPane(sampleHosts[0]);
    const tab = createSessionTab(sampleHosts[0], pane);
    useSessionsStore.setState({
      ...baseSessionState,
      tabs: [tab],
      activeTabId: "some-other-tab", // pane is on a background tab
      panes: { [pane.id]: { ...pane, connectionState: "connected" } },
    });

    renderHook(() => useDisconnectNotifications());
    expect(fireNotification).not.toHaveBeenCalled();

    // The drop: connected -> disconnected, retry scheduled.
    act(() => useSessionsStore.getState().setPaneState(pane.id, "disconnected", "interrupted"));
    expect(fireNotification).toHaveBeenCalledTimes(1);

    // Retry attempt 1 starts...
    act(() => useSessionsStore.getState().setPaneState(pane.id, "connecting"));
    expect(fireNotification).toHaveBeenCalledTimes(1);

    // ...and fails: connecting -> error. Same single drop, no second notice.
    act(() => useSessionsStore.getState().setPaneState(pane.id, "error", "connect failed"));
    expect(fireNotification).toHaveBeenCalledTimes(1);
  });

  it("notifies again after the pane reconnects and a new drop happens", () => {
    const pane = createSessionPane(sampleHosts[0]);
    const tab = createSessionTab(sampleHosts[0], pane);
    useSessionsStore.setState({
      ...baseSessionState,
      tabs: [tab],
      activeTabId: "some-other-tab",
      panes: { [pane.id]: { ...pane, connectionState: "connected" } },
    });

    renderHook(() => useDisconnectNotifications());

    act(() => useSessionsStore.getState().setPaneState(pane.id, "disconnected", "interrupted"));
    act(() => useSessionsStore.getState().setPaneState(pane.id, "connecting"));
    act(() => useSessionsStore.getState().setPaneState(pane.id, "error", "connect failed"));
    expect(fireNotification).toHaveBeenCalledTimes(1);

    // Recovery, then a genuinely new drop must notify again.
    act(() => useSessionsStore.getState().setPaneState(pane.id, "connected"));
    act(() => useSessionsStore.getState().setPaneState(pane.id, "disconnected", "interrupted again"));
    expect(fireNotification).toHaveBeenCalledTimes(2);
  });

  it("notifies when a background tab's first connection attempt fails", () => {
    const pane = createSessionPane(sampleHosts[0]);
    const tab = createSessionTab(sampleHosts[0], pane);
    // A new pane starts at "connecting" and never reaches "connected": in a
    // tab the user is not looking at, this failure has no other reporter.
    useSessionsStore.setState({
      ...baseSessionState,
      tabs: [tab],
      activeTabId: "some-other-tab",
      panes: { [pane.id]: { ...pane, connectionState: "connecting" } },
    });

    renderHook(() => useDisconnectNotifications());
    expect(fireNotification).not.toHaveBeenCalled();

    act(() => useSessionsStore.getState().setPaneState(pane.id, "error", "connect failed"));
    expect(fireNotification).toHaveBeenCalledTimes(1);

    // The retry loop cycles connecting -> error; that is still one failure
    // streak, so it stays at one notice until the pane connects.
    act(() => useSessionsStore.getState().setPaneState(pane.id, "connecting"));
    act(() => useSessionsStore.getState().setPaneState(pane.id, "error", "connect failed"));
    expect(fireNotification).toHaveBeenCalledTimes(1);
  });
});
