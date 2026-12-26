import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../types/host";
import type { SessionPane, SessionTab } from "../../types/session";

vi.mock("../launch-host-session", () => ({
  launchHostSession: vi.fn(),
}));
vi.mock("./navigation", () => ({
  navigateToSessionTab: vi.fn(),
}));

import { useAppControlStore, APP_CONTROL_DIALOG_SPACING_MS, APP_CONTROL_DIALOG_TIMEOUT_MS, resetAppControlStoreForTests } from "../../store/app-control-store";
import { useAppStore } from "../../store/app-store";
import { useHostsStore } from "../../store/hosts-store";
import { useSessionsStore } from "../../store/sessions-store";
import { useToastStore } from "../../store/toast-store";
import { launchHostSession } from "../launch-host-session";
import { focusTab, openTab, showNotice } from "./channel";
import { navigateToSessionTab } from "./navigation";

const host: HostRecord = {
  id: "host-build",
  label: "Build box",
  protocol: "ssh",
  hostname: "build.example",
  username: "dev",
  port: 22,
  authMethod: "none",
  privateKeyPath: "",
  group: "Work",
  tags: [],
  note: "",
  favorite: false,
  keyLabel: "",
  hostKeyPolicy: "requireTrusted",
  agentForwarding: false,
  environment: {},
  sftpRoot: "/home/dev",
  snippetCount: 0,
  forwardingCount: 0,
  createdAt: "2026-12-22T00:00:00.000Z",
  updatedAt: "2026-12-22T00:00:00.000Z",
};

function makeTab(id: string, title: string, hostId = host.id): SessionTab {
  return {
    id,
    title,
    hostId,
    paneIds: [`pane-${id}`],
    activePaneId: `pane-${id}`,
    splitDirection: "vertical",
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
  };
}

function makePane(id: string, hostId = host.id, connectionState: SessionPane["connectionState"] = "connected"): SessionPane {
  return {
    id,
    hostId,
    title: host.label,
    connectionState,
    transport: "ssh",
    queuedCommands: [],
    reconnectOnRestore: false,
    persistOutputPreview: false,
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
  };
}

const focusUrl = "terminal-workspace://v1/focus?tab=tab-logs";
const noticeUrl = "terminal-workspace://v1/notice?tab=tab-logs&text=Build%20finished";

function resetAll() {
  resetAppControlStoreForTests();
  useAppStore.setState({ appControlEnabled: false });
  useHostsStore.setState({ hosts: [host] });
  useSessionsStore.setState({
    tabs: [],
    panes: {},
    activeTabId: undefined,
    commandHistory: [],
  });
  useToastStore.setState({ toasts: [] });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-22T12:00:00.000Z"));
  vi.clearAllMocks();
  resetAll();
});

afterEach(() => {
  resetAppControlStoreForTests();
  vi.useRealTimers();
});

describe("app-control gate", () => {
  it("ignores every request with no dialog and no action while the setting is off", async () => {
    await expect(openTab("terminal-workspace://v1/open?target=host-build")).resolves.toEqual({
      status: "disabled",
    });
    await expect(focusTab(focusUrl)).resolves.toEqual({ status: "disabled" });
    await expect(showNotice(noticeUrl)).resolves.toEqual({ status: "disabled" });

    expect(useAppControlStore.getState().pending).toBeNull();
    expect(useSessionsStore.getState().tabs).toEqual([]);
    expect(useAppControlStore.getState().notices).toEqual({});
    expect(launchHostSession).not.toHaveBeenCalled();
    expect(navigateToSessionTab).not.toHaveBeenCalled();
  });

  it("performs nothing before Allow and does nothing on Cancel", async () => {
    useAppStore.setState({ appControlEnabled: true });
    useSessionsStore.setState({
      tabs: [makeTab("tab-logs", "Deploy logs"), makeTab("tab-other", "Other")],
      panes: {
        "pane-tab-logs": makePane("pane-tab-logs"),
        "pane-tab-other": makePane("pane-tab-other"),
      },
      activeTabId: "tab-other",
    });

    const request = focusTab(focusUrl);
    const pending = useAppControlStore.getState().pending;
    expect(pending).not.toBeNull();
    expect(pending?.kind).toBe("focus");
    expect(pending?.actionSentence).toContain("focusing this tab");
    expect(pending?.fields).toEqual([
      { label: "Tab", value: "Deploy logs" },
      { label: "Host", value: "Build box" },
      { label: "Address", value: "dev@build.example:22" },
      { label: "Protocol", value: "SSH" },
    ]);
    // No state change before the person approves.
    expect(useSessionsStore.getState().activeTabId).toBe("tab-other");
    expect(navigateToSessionTab).not.toHaveBeenCalled();

    useAppControlStore.getState().cancelPendingRequest();
    await expect(request).resolves.toEqual({ status: "cancelled" });
    expect(useSessionsStore.getState().activeTabId).toBe("tab-other");
    expect(navigateToSessionTab).not.toHaveBeenCalled();
    expect(useAppControlStore.getState().pending).toBeNull();
  });

  it("allows openTab once, then asks again for the same request after the cooldown", async () => {
    useAppStore.setState({ appControlEnabled: true });
    vi.mocked(launchHostSession).mockResolvedValue({ ok: true, tabId: "new-tab" });

    const request = openTab("terminal-workspace://v1/open?target=host-build");
    const pending = useAppControlStore.getState().pending;
    expect(pending?.actionSentence).toContain("open a new tab and start a connection");
    expect(pending?.fields).toContainEqual({ label: "Address", value: "dev@build.example:22" });
    expect(launchHostSession).not.toHaveBeenCalled();

    useAppControlStore.getState().approvePendingRequest();
    await expect(request).resolves.toEqual({ status: "performed" });
    expect(launchHostSession).toHaveBeenCalledTimes(1);
    expect(launchHostSession).toHaveBeenCalledWith(host);
    expect(navigateToSessionTab).toHaveBeenCalledTimes(1);
    expect(navigateToSessionTab).toHaveBeenCalledWith("new-tab");

    // Approving the already-cleared prompt again is a no-op.
    useAppControlStore.getState().approvePendingRequest();
    expect(launchHostSession).toHaveBeenCalledTimes(1);

    // The same request inside the 10-second spacing window is dropped.
    await expect(openTab("terminal-workspace://v1/open?target=host-build")).resolves.toEqual({
      status: "dropped",
    });
    expect(launchHostSession).toHaveBeenCalledTimes(1);

    // After the cooldown it opens a fresh prompt and asks again.
    vi.advanceTimersByTime(APP_CONTROL_DIALOG_SPACING_MS);
    const second = openTab("terminal-workspace://v1/open?target=host-build");
    expect(useAppControlStore.getState().pending).not.toBeNull();
    useAppControlStore.getState().cancelPendingRequest();
    await expect(second).resolves.toEqual({ status: "cancelled" });
    expect(launchHostSession).toHaveBeenCalledTimes(1);
  });

  describe("the text a person approves for open (#768)", () => {
    const openUrl = "terminal-workspace://v1/open?target=host-build";
    const switches = "If a tab for it is open, Terminal will switch to that tab";
    const connects = "If not, Terminal will open a new tab and start a connection.";

    beforeEach(() => {
      useAppStore.setState({ appControlEnabled: true });
      // What a launch does to the tabs once the host is trusted.
      vi.mocked(launchHostSession).mockImplementation(async (target) => ({
        ok: true,
        tabId: useSessionsStore.getState().openSession(target),
      }));
      useSessionsStore.setState({
        tabs: [makeTab("tab-logs", "Deploy logs"), makeTab("tab-other", "Other", "host-other")],
        panes: {
          "pane-tab-logs": makePane("pane-tab-logs"),
          "pane-tab-other": makePane("pane-tab-other", "host-other"),
        },
        activeTabId: "tab-other",
      });
    });

    it("holds when the target's last live tab closes while the dialog is open", async () => {
      const request = openTab(openUrl);
      const sentence = useAppControlStore.getState().pending?.actionSentence;
      useSessionsStore.getState().closeTab("tab-logs");
      // The text under review does not change, so it must already say this.
      expect(useAppControlStore.getState().pending?.actionSentence).toBe(sentence);
      expect(sentence).toContain(connects);

      useAppControlStore.getState().approvePendingRequest();
      await expect(request).resolves.toEqual({ status: "performed" });
      const { tabs, panes, activeTabId } = useSessionsStore.getState();
      const opened = tabs.find((tab) => tab.hostId === host.id);
      expect(opened?.id).not.toBe("tab-logs");
      expect(activeTabId).toBe(opened?.id);
      expect(panes[opened!.activePaneId]?.connectionState).toBe("connecting");
    });

    it.each(["before the request", "while the dialog is open"])(
      "holds when the target's tab disconnected %s",
      async (when) => {
        const disconnect = () =>
          useSessionsStore.getState().setPaneState("pane-tab-logs", "disconnected");
        if (when === "before the request") disconnect();
        const request = openTab(openUrl);
        if (when === "while the dialog is open") disconnect();
        const sentence = useAppControlStore.getState().pending?.actionSentence;
        expect(sentence).toContain(switches);
        expect(sentence).toContain("a disconnected session may reconnect");

        useAppControlStore.getState().approvePendingRequest();
        await expect(request).resolves.toEqual({ status: "performed" });
        const { tabs, activeTabId } = useSessionsStore.getState();
        expect(tabs.map((tab) => tab.id)).toEqual(["tab-logs", "tab-other"]);
        expect(activeTabId).toBe("tab-logs");
      }
    );
  });

  it("allows focus to select and navigate, and reports a tab that disappeared before Allow", async () => {
    useAppStore.setState({ appControlEnabled: true });
    useSessionsStore.setState({
      tabs: [makeTab("tab-logs", "Deploy logs"), makeTab("tab-other", "Other")],
      panes: {
        "pane-tab-logs": makePane("pane-tab-logs"),
        "pane-tab-other": makePane("pane-tab-other"),
      },
      activeTabId: "tab-other",
    });

    const request = focusTab(focusUrl);
    useAppControlStore.getState().approvePendingRequest();
    await expect(request).resolves.toEqual({ status: "performed" });
    expect(useSessionsStore.getState().activeTabId).toBe("tab-logs");
    expect(navigateToSessionTab).toHaveBeenCalledWith("tab-logs");

    vi.advanceTimersByTime(APP_CONTROL_DIALOG_SPACING_MS);
    vi.mocked(navigateToSessionTab).mockClear();
    const vanished = focusTab(focusUrl);
    // Close the tab while the confirmation is open.
    useSessionsStore.setState({ tabs: [makeTab("tab-other", "Other")] });
    useAppControlStore.getState().approvePendingRequest();
    await expect(vanished).resolves.toEqual({ status: "unknown-tab" });
    expect(navigateToSessionTab).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts[useToastStore.getState().toasts.length - 1]?.message).toContain("no longer open");
  });

  it("allows showNotice to store escaped notice text only after Allow", async () => {
    useAppStore.setState({ appControlEnabled: true });
    useSessionsStore.setState({
      tabs: [makeTab("tab-logs", "Deploy logs")],
      panes: { "pane-tab-logs": makePane("pane-tab-logs") },
    });

    const raw = "terminal-workspace://v1/notice?tab=tab-logs&text=%3Cb%3Ehi%3C%2Fb%3E%20caf%C3%A9";
    const request = showNotice(raw);
    const pending = useAppControlStore.getState().pending;
    expect(pending?.noticeText).toBe("<b>hi</b> caf\\u{00E9}");
    // The raw URL is printable ASCII here, so it stays as sent; non-ASCII
    // and backslashes in a raw request are escaped by the same display rule.
    expect(pending?.rawDisplay).toBe(raw);
    expect(useAppControlStore.getState().notices).toEqual({});

    useAppControlStore.getState().approvePendingRequest();
    await expect(request).resolves.toEqual({ status: "performed" });
    expect(useAppControlStore.getState().notices["tab-logs"]?.text).toBe(
      "<b>hi</b> caf\\u{00E9}"
    );
  });

  it("reports unknown targets and unknown tabs without showing a dialog", async () => {
    useAppStore.setState({ appControlEnabled: true });

    await expect(openTab("terminal-workspace://v1/open?target=deleted-host")).resolves.toEqual({
      status: "unknown-target",
    });
    expect(useAppControlStore.getState().pending).toBeNull();
    expect(launchHostSession).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts[useToastStore.getState().toasts.length - 1]?.message).toContain("unknown target");

    await expect(focusTab("terminal-workspace://v1/focus?tab=missing")).resolves.toEqual({
      status: "unknown-tab",
    });
    await expect(showNotice("terminal-workspace://v1/notice?tab=missing&text=hi")).resolves.toEqual({
      status: "unknown-tab",
    });
    expect(useAppControlStore.getState().pending).toBeNull();
    expect(useToastStore.getState().toasts[useToastStore.getState().toasts.length - 1]?.message).toContain("no longer open");
  });

  it("rejects malformed requests without a dialog or an action", async () => {
    useAppStore.setState({ appControlEnabled: true });

    await expect(openTab("terminal-workspace://v1/open")).resolves.toEqual({ status: "rejected" });
    await expect(focusTab("terminal-workspace://v2/focus?tab=tab-logs")).resolves.toEqual({
      status: "rejected",
    });
    // A URL parsed for one verb is refused by another channel function.
    await expect(openTab("terminal-workspace://v1/focus?tab=tab-logs")).resolves.toEqual({
      status: "rejected",
    });
    expect(useAppControlStore.getState().pending).toBeNull();
    expect(launchHostSession).not.toHaveBeenCalled();
  });

  it("drops newer requests while one prompt is pending and counts them without showing details", async () => {
    useAppStore.setState({ appControlEnabled: true });
    useSessionsStore.setState({
      tabs: [makeTab("tab-logs", "Deploy logs")],
      panes: { "pane-tab-logs": makePane("pane-tab-logs") },
    });

    const first = focusTab(focusUrl);
    const snapshot = useAppControlStore.getState().pending;
    expect(snapshot?.kind).toBe("focus");

    const second = showNotice(noticeUrl);
    await expect(second).resolves.toEqual({ status: "dropped" });
    expect(useAppControlStore.getState().pending).toEqual(snapshot);
    expect(useAppControlStore.getState().droppedCount).toBe(1);

    const third = openTab("terminal-workspace://v1/open?target=host-build");
    await expect(third).resolves.toEqual({ status: "dropped" });
    expect(useAppControlStore.getState().pending).toEqual(snapshot);
    expect(useAppControlStore.getState().droppedCount).toBe(2);
    expect(useAppControlStore.getState().notices).toEqual({});

    useAppControlStore.getState().cancelPendingRequest();
    await expect(first).resolves.toEqual({ status: "cancelled" });
    expect(useAppControlStore.getState().droppedCount).toBe(2);
  });

  it("times out an ignored prompt to Cancel and performs nothing", async () => {
    useAppStore.setState({ appControlEnabled: true });
    useSessionsStore.setState({
      tabs: [makeTab("tab-logs", "Deploy logs")],
      panes: { "pane-tab-logs": makePane("pane-tab-logs") },
      activeTabId: "tab-other",
    });

    const request = focusTab(focusUrl);
    expect(useAppControlStore.getState().pending).not.toBeNull();
    vi.advanceTimersByTime(APP_CONTROL_DIALOG_TIMEOUT_MS - 1);
    expect(useAppControlStore.getState().pending).not.toBeNull();

    vi.advanceTimersByTime(1);
    await expect(request).resolves.toEqual({ status: "cancelled" });
    expect(useAppControlStore.getState().pending).toBeNull();
    expect(useSessionsStore.getState().activeTabId).toBe("tab-other");
    expect(navigateToSessionTab).not.toHaveBeenCalled();
  });

  it("cancels a pending prompt when the setting is turned off", async () => {
    useAppStore.setState({ appControlEnabled: true });
    useSessionsStore.setState({
      tabs: [makeTab("tab-logs", "Deploy logs")],
      panes: { "pane-tab-logs": makePane("pane-tab-logs") },
    });

    const request = focusTab(focusUrl);
    expect(useAppControlStore.getState().pending).not.toBeNull();

    useAppStore.getState().setAppControlEnabled(false);
    await expect(request).resolves.toEqual({ status: "cancelled" });
    expect(useAppControlStore.getState().pending).toBeNull();

    vi.advanceTimersByTime(APP_CONTROL_DIALOG_SPACING_MS * 2);
    await expect(focusTab(focusUrl)).resolves.toEqual({ status: "disabled" });
    expect(useAppControlStore.getState().pending).toBeNull();
    expect(navigateToSessionTab).not.toHaveBeenCalled();
  });

  it("resolves a Sandbox target the same way as a saved host", async () => {
    useAppStore.setState({ appControlEnabled: true });
    vi.mocked(launchHostSession).mockResolvedValue({ ok: true, tabId: "sandbox-tab" });

    const request = openTab("terminal-workspace://v1/open?target=sandbox-open");
    const pending = useAppControlStore.getState().pending;
    expect(pending?.fields).toContainEqual({ label: "Label", value: "Sandbox \\u{00B7} OpenCode" });
    expect(pending?.fields).toContainEqual({ label: "Address", value: "Native login shell" });
    expect(pending?.fields).toContainEqual({ label: "Protocol", value: "Local shell" });
    useAppControlStore.getState().cancelPendingRequest();
    await expect(request).resolves.toEqual({ status: "cancelled" });
    expect(launchHostSession).not.toHaveBeenCalled();
  });
});
