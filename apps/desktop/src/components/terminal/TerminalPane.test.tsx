// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TerminalPane } from "./TerminalPane";
import { type HostRecord } from "../../types/host";
import { type SessionPane } from "../../types/session";

describe("TerminalPane error notice (#515)", () => {
  afterEach(cleanup);

  const mockHost: HostRecord = {
    id: "host-1",
    label: "Production Server",
    hostname: "prod.internal",
    port: 22,
    username: "root",
    protocol: "ssh",
    authMethod: "password",
    privateKeyPath: "",
    hostKeyPolicy: "allowUnknown",
    agentForwarding: false,
    environment: {},
  };

  const basePane: SessionPane = {
    id: "pane-1",
    hostId: "host-1",
    title: "Terminal 1",
    connectionState: "error",
    connectionError: "SSH session transport failed.",
    transport: "native",
    queuedCommands: [],
    reconnectOnRestore: false,
    persistOutputPreview: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  it("renders dismissible notice in pane header when error occurs, and allows dismissing", () => {
    const renderPane = (pane: SessionPane) => (
      <MemoryRouter>
        <TerminalPane
          host={mockHost}
          pane={pane}
          active={true}
          onActivate={vi.fn()}
          onSplit={vi.fn()}
          onClose={vi.fn()}
        />
      </MemoryRouter>
    );
    const { rerender } = render(renderPane(basePane));

    expect(screen.getByText("Connection failed: SSH session transport failed.")).toBeDefined();
    expect(screen.getByRole("link", { name: "Edit host" }).getAttribute("href")).toBe(
      "/hosts?edit=host-1"
    );
    const dismissButton = screen.getByRole("button", { name: "Dismiss error notice" });
    expect(dismissButton).toBeDefined();

    // Click dismiss -> notice is hidden
    fireEvent.click(dismissButton);
    expect(screen.queryByText("Connection failed: SSH session transport failed.")).toBeNull();

    // Leaves error state (e.g. connecting)
    rerender(
      renderPane({ ...basePane, connectionState: "connecting", connectionError: undefined })
    );

    // Fails again with the same error -> notice reappears!
    rerender(renderPane(basePane));

    expect(screen.getByText("Connection failed: SSH session transport failed.")).toBeDefined();
  });
});
