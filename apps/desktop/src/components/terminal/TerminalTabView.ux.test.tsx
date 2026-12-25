// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionPane, SessionTab } from "../../types/session";
import { sampleHosts } from "../../types/host";
import { TerminalTabView } from "./TerminalTabView";

const tabs: SessionTab[] = [
  {
    id: "tab-production",
    title: "Production",
    hostId: sampleHosts[0].id,
    paneIds: ["pane-production"],
    activePaneId: "pane-production",
    splitDirection: "vertical",
    createdAt: "",
    updatedAt: "",
  },
  {
    id: "tab-staging",
    title: "Staging",
    hostId: sampleHosts[1].id,
    paneIds: ["pane-staging"],
    activePaneId: "pane-staging",
    splitDirection: "vertical",
    createdAt: "",
    updatedAt: "",
  },
];

const panes: Record<string, SessionPane> = {
  "pane-production": {
    id: "pane-production",
    hostId: sampleHosts[0].id,
    title: "Production",
    connectionState: "connected",
    transport: "ssh",
    queuedCommands: [],
    reconnectOnRestore: false,
    persistOutputPreview: true,
    createdAt: "",
    updatedAt: "",
  },
  "pane-staging": {
    id: "pane-staging",
    hostId: sampleHosts[1].id,
    title: "Staging",
    connectionState: "disconnected",
    connectionError: "Reconnect stopped after repeated failures.",
    transport: "ssh",
    queuedCommands: [],
    reconnectOnRestore: false,
    persistOutputPreview: true,
    createdAt: "",
    updatedAt: "",
  },
};

function renderTabs() {
  const handlers = { onSelect: vi.fn(), onClose: vi.fn() };
  render(
    <TerminalTabView
      tabs={tabs}
      panes={panes}
      idPrefix="terminal-tab"
      panelId="terminal-panel-active"
      activeTabId={tabs[0].id}
      {...handlers}
    />
  );
  return handlers;
}

describe("TerminalTabView accessibility and navigation", () => {
  afterEach(cleanup);

  it("exposes selected tabs and their linked terminal panels", () => {
    renderTabs();

    expect(screen.getByRole("tablist", { name: "Terminal sessions" })).toBeDefined();
    const production = screen.getByRole("tab", { name: /Production/ });
    const staging = screen.getByRole("tab", { name: /Staging/ });
    expect(production.getAttribute("aria-selected")).toBe("true");
    expect(production.getAttribute("id")).toBe("terminal-tab-tab-production");
    expect(production.getAttribute("aria-controls")).toBe("terminal-panel-active");
    expect(production.getAttribute("tabindex")).toBe("0");
    expect(production.getAttribute("aria-label")).toBe("Production");
    const productionDescription = document.getElementById(
      production.getAttribute("aria-describedby") ?? ""
    );
    expect(productionDescription?.textContent).toContain("Connected");
    expect(staging.getAttribute("aria-selected")).toBe("false");
    expect(staging.getAttribute("tabindex")).toBe("-1");
    expect(staging.getAttribute("aria-label")).toBe("Staging");
    const stagingDescription = document.getElementById(
      staging.getAttribute("aria-describedby") ?? ""
    );
    expect(stagingDescription?.textContent).toContain("Reconnect stopped after repeated failures");
  });

  it("moves focus and selection with arrows, Home and End", () => {
    const { onSelect } = renderTabs();
    const production = screen.getByRole("tab", { name: /Production/ });
    const staging = screen.getByRole("tab", { name: /Staging/ });

    fireEvent.keyDown(production, { key: "ArrowRight" });
    expect(onSelect).toHaveBeenLastCalledWith("tab-staging");
    expect(document.activeElement).toBe(staging);

    fireEvent.keyDown(staging, { key: "Home" });
    expect(onSelect).toHaveBeenLastCalledWith("tab-production");
    expect(document.activeElement).toBe(production);

    fireEvent.keyDown(production, { key: "End" });
    expect(onSelect).toHaveBeenLastCalledWith("tab-staging");
    expect(document.activeElement).toBe(staging);
  });

  it("brings the selected tab into view, because the strip has no scroll bar", () => {
    const scrolled: Array<string | null> = [];
    const spy = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      scrolled.push(this.textContent);
    });
    renderTabs();
    expect(scrolled).toEqual([expect.stringContaining("Production")]);
    spy.mockRestore();
  });

  it("leaves the keyboard where it is when a tab is right-clicked", () => {
    renderTabs();
    const production = screen.getByRole("tab", { name: /Production/ });
    // fireEvent returns false when the default, moving the focus, was prevented.
    expect(fireEvent.mouseDown(production, { button: 2 })).toBe(false);
    expect(fireEvent.mouseDown(production, { button: 0, ctrlKey: true })).toBe(false);
    expect(fireEvent.mouseDown(production, { button: 0 })).toBe(true);
  });

  it("reports a mouse pick, so the terminal can take the keyboard, but not a keyboard one", async () => {
    const onPointerSelect = vi.fn();
    render(
      <TerminalTabView
        tabs={tabs}
        panes={panes}
        idPrefix="terminal-tab"
        panelId="terminal-panel-active"
        activeTabId={tabs[0].id}
        onSelect={vi.fn()}
        onPointerSelect={onPointerSelect}
        onClose={vi.fn()}
      />
    );
    const staging = screen.getByRole("tab", { name: /Staging/ });
    const nextFrame = () => new Promise((resolve) => window.requestAnimationFrame(resolve));

    fireEvent.click(staging, { detail: 0 });
    await nextFrame();
    expect(onPointerSelect).not.toHaveBeenCalled();

    fireEvent.click(staging, { detail: 1 });
    await nextFrame();
    expect(onPointerSelect).toHaveBeenCalledOnce();
  });

  it("says in words when a tab is not connected", () => {
    renderTabs();
    expect(screen.getByRole("tab", { name: /Staging/ }).textContent).toContain("disconnected");
  });

  it("closes a tab through a separate host-labelled button without selecting it", () => {
    const { onClose, onSelect } = renderTabs();

    fireEvent.click(screen.getByRole("button", { name: "Close Production" }));

    expect(onClose).toHaveBeenCalledWith("tab-production");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("badges a tab with an app-control notice as requested by another app", () => {
    render(
      <TerminalTabView
        tabs={tabs}
        panes={panes}
        notices={{ "tab-staging": { text: "Build finished" } }}
        idPrefix="terminal-tab"
        panelId="terminal-panel-active"
        activeTabId={tabs[0].id}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />
    );

    const staging = screen.getByRole("tab", { name: /Staging/ });
    expect(staging.textContent).toContain("Notice");
    const stagingDescription = document.getElementById(
      staging.getAttribute("aria-describedby") ?? ""
    );
    expect(stagingDescription?.textContent).toContain("Notice requested by another app");

    const production = screen.getByRole("tab", { name: /Production/ });
    expect(production.textContent).not.toContain("Notice");
    expect(
      document.getElementById(production.getAttribute("aria-describedby") ?? "")?.textContent
    ).not.toContain("another app");
  });
});
