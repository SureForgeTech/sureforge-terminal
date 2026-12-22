// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PasteConfirmation } from "./PasteConfirmation";

afterEach(cleanup);

const risky = {
  text: "echo one\necho two\u001b[D",
  reasons: [
    "control-characters",
    "line-break-without-bracketed-paste",
    "line-break-broadcast",
  ] as const,
};

describe("PasteConfirmation", () => {
  it("renders nothing without a held paste", () => {
    render(
      <PasteConfirmation request={null} broadcastReceivers={0} onConfirm={vi.fn()} onCancel={vi.fn()} />
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows every reason, the counts, the broadcast reach and a visible preview", () => {
    render(
      <PasteConfirmation
        request={{ text: risky.text, reasons: [...risky.reasons] }}
        broadcastReceivers={2}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />
    );

    const dialog = screen.getByRole("dialog", { name: "Paste this text?" });
    expect(dialog.textContent).toContain("control characters");
    expect(dialog.textContent).toContain("bracketed paste");
    expect(dialog.textContent).toContain("Broadcast is on");
    expect(dialog.textContent).toContain("2 lines, 20 characters");
    expect(dialog.textContent).toContain("also sent to 2 other sessions");
    // The escape character is shown as a picture, not acted on.
    expect(screen.getByLabelText("Text to paste").textContent).toBe(
      "echo one\necho two␛[D"
    );
  });

  it("pastes or cancels only when the person chooses", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <PasteConfirmation
        request={{ text: "one\ntwo", reasons: ["line-break-without-bracketed-paste"] }}
        broadcastReceivers={0}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Paste" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
