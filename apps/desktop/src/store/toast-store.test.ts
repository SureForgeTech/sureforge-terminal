// #186: the toast stack kept the last two toasts and the new one, so the
// oldest was dropped without a word — and an Undo toast was dropped like any
// other, taking the Undo button with it while the deletion could still be
// undone.
import { beforeEach, expect, it } from "vitest";
import { useToastStore } from "./toast-store";

beforeEach(() => {
  useToastStore.setState({ toasts: [] });
});

it("keeps an Undo toast on screen while other toasts arrive", () => {
  const undoToast = useToastStore.getState().pushToast({
    message: "Deleted host",
    durationMs: 60_000,
    action: { label: "Undo", run: () => {} },
  });
  useToastStore.getState().pushToast({
    message: "Deleted key",
    durationMs: 60_000,
    action: { label: "Undo", run: () => {} },
  });
  useToastStore.getState().pushToast({ message: "Snippet saved", durationMs: 60_000 });
  useToastStore.getState().pushToast({ message: "Connect failed", durationMs: 60_000 });

  const toasts = useToastStore.getState().toasts;
  expect(toasts.map((toast) => toast.id)).toContain(undoToast);
  // Both Undo toasts are still on screen, and the plain ones with them.
  expect(toasts).toHaveLength(4);
});

it("keeps at most three toasts without an action", () => {
  for (let index = 0; index < 5; index += 1) {
    useToastStore.getState().pushToast({ message: `plain ${index}`, durationMs: 60_000 });
  }

  expect(useToastStore.getState().toasts).toHaveLength(3);
});
