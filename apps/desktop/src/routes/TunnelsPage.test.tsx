// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { createLocalForward, listLocalForwards } from "../lib/api";
import { useHostsStore } from "../store/hosts-store";
import { useSessionsStore } from "../store/sessions-store";
import { createLocalShellHostRecord, sampleHosts } from "../types/host";
import { createSessionPane, createSessionTab, type SessionPane } from "../types/session";
import { TunnelsPage } from "./TunnelsPage";

vi.mock("../lib/api", () => ({
  createLocalForward: vi.fn(),
  deleteLocalForward: vi.fn(),
  listLocalForwards: vi.fn().mockResolvedValue({ forwards: [] }),
}));

afterEach(() => {
  cleanup();
  useSessionsStore.setState({ tabs: [], panes: {} });
  useHostsStore.setState({ hosts: [] });
});

it("creates a tunnel in the explicitly selected SSH pane and refreshes the list", async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  const [firstHost, secondHost] = sampleHosts;
  const localHost = createLocalShellHostRecord();
  const first: SessionPane = { ...createSessionPane(firstHost), backendSessionId: "first", connectionState: "connected" };
  const second: SessionPane = { ...createSessionPane(secondHost), backendSessionId: "second", connectionState: "connected" };
  const local: SessionPane = { ...createSessionPane(localHost), backendSessionId: "local", connectionState: "connected" };
  const tab = createSessionTab(firstHost, first, "Split host tab");
  tab.paneIds.push(second.id);
  useHostsStore.setState({ hosts: [firstHost, secondHost, localHost] });
  useSessionsStore.setState({
    tabs: [tab, createSessionTab(localHost, local)],
    panes: { [first.id]: first, [second.id]: second, [local.id]: local },
  });
  vi.mocked(createLocalForward).mockImplementation(async (request) => {
    const forward = { ...request, id: "example-tunnel", createdAt: "" };
    vi.mocked(listLocalForwards).mockImplementation(async (id) => ({
      forwards: id === request.sessionId ? [forward] : [],
    }));
    return forward;
  });

  render(<MemoryRouter><TunnelsPage /></MemoryRouter>);
  fireEvent.click(screen.getByRole("button", { name: "Add tunnel" }));
  const picker = screen.getByRole("combobox", { name: "Connected SSH session" });
  expect(screen.queryByRole("option", { name: /Local Shell/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Create local forward" })).toBeNull();
  fireEvent.change(picker, { target: { value: "second" } });
  fireEvent.click(screen.getByRole("button", { name: "Create local forward" }));

  expect(await screen.findByTestId("tunnel-row")).toBeTruthy();
  expect(createLocalForward).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "second" }));
});
