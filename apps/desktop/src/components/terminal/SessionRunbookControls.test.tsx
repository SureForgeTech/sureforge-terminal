// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { useRunbooksStore } from "../../store/runbooks-store";
import { useSessionsStore } from "../../store/sessions-store";
import { createLocalShellHostRecord } from "../../types/host";
import { createSessionPane, createSessionTab, type SessionPane } from "../../types/session";
import { SessionRunbookControls } from "./SessionRunbookControls";

afterEach(() => {
  cleanup();
  useRunbooksStore.setState({ runbooks: [] });
  useSessionsStore.setState({ tabs: [], panes: {}, activeTabId: undefined });
});

it("queues only the selected step in the visible pane and offers the following step", async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  const host = createLocalShellHostRecord();
  const first = createSessionPane(host);
  const second: SessionPane = { ...createSessionPane(host), connectionState: "connected" };
  const tab = createSessionTab(host, first);
  tab.paneIds.push(second.id);
  tab.activePaneId = second.id;
  useSessionsStore.setState({ tabs: [tab], panes: { [first.id]: first, [second.id]: second }, activeTabId: tab.id });
  const runbookId = useRunbooksStore.getState().createRunbook({ name: "Inspect session", steps: "pwd\nwhoami" });
  const close = vi.fn();

  render(<MemoryRouter><SessionRunbookControls runbookId={runbookId} onClose={close} /></MemoryRouter>);
  expect(screen.getByText("Step 1 of 2 · Local Shell · pane 2")).toBeTruthy();
  expect(useSessionsStore.getState().panes[second.id].queuedCommands).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Run next step" }));
  expect(useSessionsStore.getState().panes[first.id].queuedCommands).toHaveLength(0);
  expect(useSessionsStore.getState().panes[second.id].queuedCommands).toEqual([
    expect.objectContaining({ command: "pwd" }),
  ]);
  expect(screen.getByText("whoami")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toContain("Queued step 1");
  fireEvent.click(screen.getByRole("button", { name: "Close runbook" }));
  expect(close).toHaveBeenCalledOnce();
});
