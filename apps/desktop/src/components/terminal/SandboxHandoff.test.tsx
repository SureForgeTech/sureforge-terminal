// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { formatSandboxHandoff, SandboxHandoff } from "./SandboxHandoff";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubClipboard(writeText: (text: string) => Promise<void>) {
  vi.stubGlobal("navigator", { clipboard: { writeText } });
}

function fillField(label: string, value: string) {
  fireEvent.change(screen.getByRole("textbox", { name: label }), { target: { value } });
}

it("shows every handoff field and marks a missing test result as unreported", () => {
  const content = formatSandboxHandoff({ task: "Review the release", next: "Needs a Mac check" });

  expect(content).toBe([
    "Task: Review the release",
    "Exact revision: Unknown",
    "Changed files: Unreported",
    "Tests run: Unreported",
    "Blocker or next action: Needs a Mac check",
  ].join("\n"));
});

it("requires a task and copies only the previewed text after a deliberate copy", async () => {
  const writeText = vi.fn(async () => undefined);
  stubClipboard(writeText);
  render(<SandboxHandoff />);

  fireEvent.click(screen.getByRole("button", { name: "Prepare handoff" }));
  expect(screen.getByRole("button", { name: "Preview handoff" })).toHaveProperty("disabled", true);
  fillField("Task", "  Review the release  ");
  fillField("Exact revision", "abc1234");
  fillField("Changed files", "apps/desktop/src/route.tsx");
  fillField("Blocker or next action", "Needs a Mac check");
  fireEvent.click(screen.getByRole("button", { name: "Preview handoff" }));

  expect(writeText).not.toHaveBeenCalled();
  const preview = screen.getByRole("textbox", { name: "Handoff preview" }) as HTMLTextAreaElement;
  expect(preview.value).toBe([
    "Task: Review the release",
    "Exact revision: abc1234",
    "Changed files: apps/desktop/src/route.tsx",
    "Tests run: Unreported",
    "Blocker or next action: Needs a Mac check",
  ].join("\n"));

  fireEvent.click(screen.getByRole("button", { name: "Copy handoff" }));
  expect(writeText).toHaveBeenCalledExactlyOnceWith(preview.value);
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Handoff copied."));
});

it("redacts secret-shaped values and never copies the unredacted draft", () => {
  const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined);
  stubClipboard(writeText);
  render(<SandboxHandoff />);

  fireEvent.click(screen.getByRole("button", { name: "Prepare handoff" }));
  fillField("Task", "Rotate credentials");
  fillField("Changed files", "Set OPENAI_API_KEY=plain-secret-value before verifying");
  fireEvent.click(screen.getByRole("button", { name: "Preview handoff" }));
  const preview = screen.getByRole("textbox", { name: "Handoff preview" }) as HTMLTextAreaElement;
  expect(preview.value).toContain("OPENAI_API_KEY=[redacted]");
  expect(preview.value).not.toContain("plain-secret-value");

  fireEvent.click(screen.getByRole("button", { name: "Copy handoff" }));
  expect(writeText).toHaveBeenCalledExactlyOnceWith(preview.value);
  expect(writeText.mock.calls[0]?.[0]).not.toContain("plain-secret-value");
});

it("cancelling or leaving the tab clears the draft and shares nothing", () => {
  const writeText = vi.fn(async () => undefined);
  stubClipboard(writeText);
  const { unmount } = render(<SandboxHandoff />);

  fireEvent.click(screen.getByRole("button", { name: "Prepare handoff" }));
  fillField("Task", "Unshared draft");
  fillField("Tests run", "npm run validate");
  fireEvent.click(screen.getByRole("button", { name: "Preview handoff" }));
  expect(writeText).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(writeText).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Prepare handoff" }));
  expect((screen.getByRole("textbox", { name: "Task" }) as HTMLInputElement).value).toBe("");
  expect((screen.getByRole("textbox", { name: "Tests run" }) as HTMLInputElement).value).toBe("");
  fillField("Task", "Another draft");
  fireEvent.click(screen.getByRole("button", { name: "Preview handoff" }));
  unmount();
  render(<SandboxHandoff />);
  fireEvent.click(screen.getByRole("button", { name: "Prepare handoff" }));
  expect((screen.getByRole("textbox", { name: "Task" }) as HTMLInputElement).value).toBe("");
  expect(screen.queryByRole("textbox", { name: "Handoff preview" })).toBeNull();
  expect(writeText).not.toHaveBeenCalled();
});

it("keeps the preview available when clipboard access is refused", async () => {
  stubClipboard(vi.fn(async () => Promise.reject(new Error("denied"))));
  render(<SandboxHandoff />);

  fireEvent.click(screen.getByRole("button", { name: "Prepare handoff" }));
  fillField("Task", "Handoff with blocked clipboard");
  fireEvent.click(screen.getByRole("button", { name: "Preview handoff" }));
  fireEvent.click(screen.getByRole("button", { name: "Copy handoff" }));

  await waitFor(() => expect(screen.getByRole("status").textContent).toBe(
    "Clipboard unavailable. You can select and copy the preview."
  ));
  expect(screen.getByRole("textbox", { name: "Handoff preview" })).toBeTruthy();
});
