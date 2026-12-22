// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetAppControlStoreForTests,
  useAppControlStore,
  type AppControlPendingRequest,
} from "../../store/app-control-store";
import { AppControlDialog } from "./AppControlDialog";

function pendingRequest(overrides: Partial<AppControlPendingRequest> = {}): AppControlPendingRequest {
  return {
    id: "request-1",
    kind: "notice",
    actionSentence:
      "Allow showing a notice on this tab? The notice is informational and cannot run anything or change the session.",
    fields: [
      { label: "Tab", value: "Deploy logs" },
      { label: "Host", value: "Build box" },
      { label: "Address", value: "dev@build.example:22" },
      { label: "Protocol", value: "SSH" },
    ],
    noticeText: "Build finished",
    rawDisplay: "terminal-workspace://v1/notice?tab=tab-logs&text=Build%20finished",
    createdAt: 0,
    run: vi.fn(() => ({ status: "performed" as const })),
    resolve: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  resetAppControlStoreForTests();
});

afterEach(() => {
  cleanup();
  resetAppControlStoreForTests();
});

describe("AppControlDialog", () => {
  it("renders nothing without a pending request", () => {
    render(<AppControlDialog />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("names the request in fixed sentences with caller values in escaped monospace blocks", () => {
    useAppControlStore.setState({ pending: pendingRequest() });
    render(<AppControlDialog />);

    const dialog = screen.getByRole("dialog", { name: "Allow another app to control Terminal?" });
    expect(dialog).toBeTruthy();
    expect(screen.getByText(/Another app on this Mac sent the request below/)).toBeTruthy();
    expect(screen.getByText(/will do nothing unless you choose Allow/)).toBeTruthy();
    expect(screen.getByText(/Allow showing a notice on this tab/)).toBeTruthy();

    for (const [label, value] of [
      ["Tab", "Deploy logs"],
      ["Host", "Build box"],
      ["Address", "dev@build.example:22"],
      ["Protocol", "SSH"],
    ]) {
      expect(screen.getByText(label)).toBeTruthy();
      expect(screen.getByText(value)).toBeTruthy();
    }
    expect(screen.getByText("Notice text (requested by another app)")).toBeTruthy();
    expect(screen.getByText("Build finished")).toBeTruthy();
    expect(
      screen.getByText("terminal-workspace://v1/notice?tab=tab-logs&text=Build%20finished")
    ).toBeTruthy();

    // Cancel is focused by default so Enter never approves by accident.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
  });

  it("counts dropped requests without showing any of their details", () => {
    useAppControlStore.setState({ pending: pendingRequest(), droppedCount: 2 });
    render(<AppControlDialog />);
    expect(
      screen.getByText("2 newer requests were dropped while this prompt was open.")
    ).toBeTruthy();
  });

  it("Allow runs the pending action once and resolves it", () => {
    const request = pendingRequest();
    useAppControlStore.setState({ pending: request });
    render(<AppControlDialog />);

    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(useAppControlStore.getState().pending).toBeNull();
    return vi.waitFor(() => {
      expect(request.run).toHaveBeenCalledTimes(1);
      expect(request.resolve).toHaveBeenCalledWith({ status: "performed" });
    });
  });

  it("Cancel performs nothing", () => {
    const request = pendingRequest();
    useAppControlStore.setState({ pending: request });
    render(<AppControlDialog />);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(request.run).not.toHaveBeenCalled();
    expect(request.resolve).toHaveBeenCalledWith({ status: "cancelled" });
    expect(useAppControlStore.getState().pending).toBeNull();
  });

  it("Escape cancels the request", () => {
    const request = pendingRequest();
    useAppControlStore.setState({ pending: request });
    render(<AppControlDialog />);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(request.run).not.toHaveBeenCalled();
    expect(request.resolve).toHaveBeenCalledWith({ status: "cancelled" });
  });
});
