// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SandboxHandoff } from "./SandboxHandoff";

afterEach(cleanup);

it("copies only the preview, reports missing evidence, and clears it on cancel", async () => {
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  render(<SandboxHandoff active />);
  const prepare = screen.getByRole("button", { name: "Prepare handoff" });
  fireEvent.click(prepare);
  fireEvent.change(screen.getByRole("textbox", { name: "Task" }), { target: { value: "Review the release" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Blocker or next action" }), { target: { value: "Needs a Mac check" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview handoff" }));
  expect(writeText).not.toHaveBeenCalled();
  const preview = screen.getByRole("textbox", { name: "Handoff preview" }) as HTMLTextAreaElement;
  expect(preview.value).toContain("Tests run: Unreported");
  expect(preview.value).toContain("Blocker or next action: Needs a Mac check");
  fireEvent.click(screen.getByRole("button", { name: "Copy handoff" }));
  expect(writeText).toHaveBeenCalledExactlyOnceWith(preview.value);
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Handoff copied."));
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(prepare);
  expect((screen.getByRole("textbox", { name: "Task" }) as HTMLInputElement).value).toBe("");
  expect(writeText).toHaveBeenCalledOnce();
});
