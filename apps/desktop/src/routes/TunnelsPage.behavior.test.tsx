// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLocalForward, deleteLocalForward, listLocalForwards } from "../lib/api";
import { useHostsStore } from "../store/hosts-store";
import { useSessionsStore } from "../store/sessions-store";
import { createLocalShellHostRecord, sampleHosts } from "../types/host";
import { createSessionPane, createSessionTab, type SessionPane } from "../types/session";
import { TunnelsPage } from "./TunnelsPage";

vi.mock("../lib/api", () => ({
  createLocalForward: vi.fn(),
  deleteLocalForward: vi.fn(),
  listLocalForwards: vi.fn(),
}));

function connectedPane(host: Parameters<typeof createSessionPane>[0], backendSessionId: string, connectionState: SessionPane["connectionState"] = "connected") {
  return {
    ...createSessionPane(host),
    backendSessionId,
    connectionState,
  };
}

beforeEach(() => {
  vi.mocked(listLocalForwards).mockReset().mockResolvedValue({ forwards: [] });
  vi.mocked(createLocalForward).mockReset();
  vi.mocked(deleteLocalForward).mockReset().mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  useSessionsStore.setState({ tabs: [], panes: {} });
  useHostsStore.setState({ hosts: [] });
});

it("guides to Hosts and hides Add tunnel when no connected SSH session is eligible", async () => {
  const [disconnectedHost] = sampleHosts;
  const localHost = createLocalShellHostRecord();
  const disconnected = connectedPane(disconnectedHost, "disconnected", "disconnected");
  const local = connectedPane(localHost, "local");
  useHostsStore.setState({ hosts: [disconnectedHost, localHost] });
  useSessionsStore.setState({
    tabs: [
      createSessionTab(disconnectedHost, disconnected),
      createSessionTab(localHost, local),
    ],
    panes: { [disconnected.id]: disconnected, [local.id]: local },
  });

  render(<MemoryRouter><TunnelsPage /></MemoryRouter>);

  const connectLink = screen.getByRole("link", { name: "Connect an SSH host" });
  expect(connectLink.getAttribute("href")).toBe("/hosts");
  expect(screen.queryByRole("button", { name: "Add tunnel" })).toBeNull();
  expect(await screen.findByText("No active tunnels")).toBeTruthy();
});

it("preselects a single session, creates a forward, refreshes the list and restores focus", async () => {
  const [host] = sampleHosts;
  const pane = connectedPane(host, "session-a");
  useHostsStore.setState({ hosts: [host] });
  useSessionsStore.setState({
    tabs: [createSessionTab(host, pane)],
    panes: { [pane.id]: pane },
  });
  vi.mocked(createLocalForward).mockImplementation(async (request) => {
    const forward = { ...request, id: "forward-a", createdAt: "2026-12-22T00:00:00.000Z", exposedToNetwork: false };
    vi.mocked(listLocalForwards).mockImplementation(async (sessionId) => ({
      forwards: sessionId === request.sessionId ? [forward] : [],
    }));
    return forward;
  });

  render(<MemoryRouter><TunnelsPage /></MemoryRouter>);
  await waitFor(() =>
    expect(listLocalForwards).toHaveBeenCalledWith("session-a")
  );

  const trigger = screen.getByRole("button", { name: "Add tunnel" });
  fireEvent.click(trigger);
  const picker = screen.getByRole("combobox", { name: "Connected SSH session" }) as HTMLSelectElement;
  expect(picker.value).toBe("session-a");
  expect(document.activeElement).toBe(picker);
  expect(screen.getByText("Port forwards")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Create local forward" }));

  expect(await screen.findByTestId("tunnel-row")).toBeTruthy();
  expect(createLocalForward).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: "session-a", localPort: 15432, remotePort: 5432 })
  );
  expect(listLocalForwards).toHaveBeenCalledWith("session-a");

  fireEvent.keyDown(window, { key: "Escape" });
  expect(document.activeElement).toBe(trigger);
});

it("refreshes Tunnels after stopping a forward inside the modal", async () => {
  const [host] = sampleHosts;
  const pane = connectedPane(host, "session-a");
  const existing = {
    id: "forward-existing",
    sessionId: "session-a",
    direction: "local" as const,
    localHost: "127.0.0.1",
    localPort: 15432,
    remoteHost: "127.0.0.1",
    remotePort: 5432,
    createdAt: "2026-12-22T00:00:00.000Z",
    exposedToNetwork: false,
  };
  const forwards = [existing];
  useHostsStore.setState({ hosts: [host] });
  useSessionsStore.setState({
    tabs: [createSessionTab(host, pane)],
    panes: { [pane.id]: pane },
  });
  vi.mocked(listLocalForwards).mockImplementation(async () => ({ forwards: [...forwards] }));
  vi.mocked(deleteLocalForward).mockImplementation(async (forwardId) => {
    const index = forwards.findIndex((forward) => forward.id === forwardId);
    if (index >= 0) forwards.splice(index, 1);
    return { ok: true };
  });

  render(<MemoryRouter><TunnelsPage /></MemoryRouter>);
  expect(await screen.findByTestId("tunnel-row")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Add tunnel" }));
  const dialog = screen.getByRole("dialog", { name: "Add tunnel" });
  fireEvent.click(await within(dialog).findByRole("button", { name: "Stop" }));

  await waitFor(() => expect(screen.queryByTestId("tunnel-row")).toBeNull());
  expect(deleteLocalForward).toHaveBeenCalledWith("forward-existing");
});

it("marks a forward that is published beyond this machine", async () => {
  const [host] = sampleHosts;
  const pane = connectedPane(host, "session-a");
  useHostsStore.setState({ hosts: [host] });
  useSessionsStore.setState({
    tabs: [createSessionTab(host, pane)],
    panes: { [pane.id]: pane },
  });
  vi.mocked(listLocalForwards).mockImplementation(async () => ({
    forwards: [
      {
        id: "forward-exposed",
        sessionId: "session-a",
        direction: "local" as const,
        localHost: "0.0.0.0",
        localPort: 15432,
        remoteHost: "127.0.0.1",
        remotePort: 5432,
        createdAt: "2026-12-22T00:00:00.000Z",
        exposedToNetwork: true,
      },
    ],
  }));

  render(<MemoryRouter><TunnelsPage /></MemoryRouter>);

  // The Tunnels page lists the same forwards as the port forward panel, so
  // a forward that is published beyond this machine is marked here too.
  const row = await screen.findByTestId("tunnel-row");
  expect(within(row).getByText("Exposed to the network")).toBeTruthy();
  expect(row.textContent).toContain("0.0.0.0:15432");
});

it("identifies split panes and same-name tabs by tab and pane position", async () => {
  const [firstHost, secondHost] = sampleHosts;
  const localHost = createLocalShellHostRecord();
  const first = connectedPane(firstHost, "session-a");
  const second = connectedPane(secondHost, "session-b");
  const sameName = connectedPane(firstHost, "session-c");
  const local = connectedPane(localHost, "local");

  const splitTab = createSessionTab(firstHost, first, "Production Gateway");
  splitTab.paneIds.push(second.id);
  const sameNameTab = createSessionTab(firstHost, sameName, "Production Gateway");

  useHostsStore.setState({ hosts: [firstHost, secondHost, localHost] });
  useSessionsStore.setState({
    tabs: [splitTab, sameNameTab, createSessionTab(localHost, local)],
    panes: {
      [first.id]: first,
      [second.id]: second,
      [sameName.id]: sameName,
      [local.id]: local,
    },
  });
  vi.mocked(createLocalForward).mockImplementation(async (request) => {
    const forward = { ...request, id: "forward-b", createdAt: "2026-12-22T00:00:00.000Z", exposedToNetwork: false };
    vi.mocked(listLocalForwards).mockImplementation(async (sessionId) => ({
      forwards: sessionId === request.sessionId ? [forward] : [],
    }));
    return forward;
  });

  render(<MemoryRouter><TunnelsPage /></MemoryRouter>);
  fireEvent.click(screen.getByRole("button", { name: "Add tunnel" }));

  const picker = screen.getByRole("combobox", { name: "Connected SSH session" }) as HTMLSelectElement;
  expect(picker.value).toBe("");
  expect(screen.queryByRole("button", { name: "Create local forward" })).toBeNull();
  expect(screen.queryByRole("option", { name: /Local Shell/ })).toBeNull();
  expect(screen.getByRole("option", { name: "Production Gateway · Tab 1 · Pane 1" })).toBeTruthy();
  expect(
    screen.getByRole("option", { name: "Production Gateway (Billing API) · Tab 1 · Pane 2" })
  ).toBeTruthy();
  expect(screen.getByRole("option", { name: "Production Gateway · Tab 2" })).toBeTruthy();

  fireEvent.change(picker, { target: { value: "session-b" } });
  fireEvent.click(screen.getByRole("button", { name: "Create local forward" }));

  const row = await screen.findByTestId("tunnel-row");
  expect(row.textContent).toContain("Billing API");
  expect(createLocalForward).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: "session-b" })
  );
});
