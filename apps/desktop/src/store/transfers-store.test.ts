import { expect, it } from "vitest";
import { useTransfersStore } from "./transfers-store";
import { createTransferItem } from "../types/transfer";

it("imports successfully", async () => {
  const mod = await import("./transfers-store");
  expect(mod).toBeDefined();
});
it("clears a failed transfer when the user presses Clear done", () => {
  const initial = useTransfersStore.getState();
  const completed = createTransferItem({
    hostId: "host-a", hostLabel: "Alpha", direction: "upload", name: "a.txt", remotePath: "/a/a.txt",
  });
  const failed = createTransferItem({
    hostId: "host-a", hostLabel: "Alpha", direction: "upload", name: "b.txt", remotePath: "/a/b.txt",
  });
  const running = createTransferItem({
    hostId: "host-a", hostLabel: "Alpha", direction: "upload", name: "c.txt", remotePath: "/a/c.txt",
  });

  // A failed transfer is terminal — it is done — and the queue could not
  // empty itself of them.
  useTransfersStore.setState({
    queue: [
      { ...completed, status: "completed" },
      { ...failed, status: "failed", errorMessage: "the connection dropped" },
      { ...running, status: "running" },
    ],
  });

  useTransfersStore.getState().clearCompleted();

  // The finished transfers go; the one still moving stays.
  expect(useTransfersStore.getState().queue.map((item) => item.name)).toEqual(["c.txt"]);
  useTransfersStore.setState(initial);
});
