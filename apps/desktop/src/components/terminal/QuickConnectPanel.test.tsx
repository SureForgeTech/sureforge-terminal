// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sampleHosts } from "../../types/host";
import { QuickConnectPanel } from "./QuickConnectPanel";

describe("QuickConnectPanel", () => {
  afterEach(cleanup);

  it("labels search accessibly and reports the matching host count", () => {
    render(<QuickConnectPanel hosts={sampleHosts.slice(0, 2)} onConnect={vi.fn()} onNewTab={vi.fn()} />);

    expect(screen.getByRole("searchbox", { name: "Search hosts to connect" })).toBeDefined();
    expect(screen.getByRole("status").textContent).toContain("2 hosts");
    expect(screen.getByRole("button", { name: "Connect to Production Gateway" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Open Production Gateway in new tab" })).toBeDefined();
  });

  it("explains when results are capped", () => {
    const hosts = Array.from({ length: 10 }, (_, index) => ({
      ...sampleHosts[0],
      id: `host-${index}`,
      label: `Node ${index}`,
      hostname: `node-${index}.example.test`,
    }));
    render(<QuickConnectPanel hosts={hosts} onConnect={vi.fn()} onNewTab={vi.fn()} />);

    expect(screen.getByRole("status").textContent).toContain("Showing 6 of 10 hosts");
    expect(screen.getByText(/refine your search/i)).toBeDefined();
  });

  it("offers a one-click recovery when a query has no matches", () => {
    render(<QuickConnectPanel hosts={sampleHosts} onConnect={vi.fn()} onNewTab={vi.fn()} />);
    const search = screen.getByRole("searchbox", { name: "Search hosts to connect" });

    fireEvent.change(search, { target: { value: "no-such-host" } });
    expect(screen.getByRole("status").textContent).toContain("No matching hosts");
    fireEvent.click(screen.getByRole("button", { name: "Clear host search" }));

    expect((search as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("status").textContent).toContain("hosts");
  });
});
