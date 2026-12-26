import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./channel", () => ({
  openTab: vi.fn(),
  focusTab: vi.fn(),
  showNotice: vi.fn(),
}));

import { focusTab, openTab, showNotice } from "./channel";
import {
  createAppControlReceiver,
  dispatchAppControlUrl,
  type AppControlEventSource,
  type AppControlUrlPayload,
} from "./delivery";

function fakeSource() {
  let handler: ((payload: AppControlUrlPayload) => void) | undefined;
  let unlistened = false;
  let queued: AppControlUrlPayload[] = [];
  const source: AppControlEventSource = {
    listen: vi.fn(async (next) => {
      handler = next;
      return () => {
        unlistened = true;
        handler = undefined;
      };
    }),
    drain: vi.fn(async () => {
      const items = queued;
      queued = [];
      return items;
    }),
  };
  return {
    source,
    emit: (payload: unknown) => handler?.(payload as AppControlUrlPayload),
    queue: (payload: AppControlUrlPayload) => {
      queued = [...queued, payload];
    },
    isUnlistened: () => unlistened,
    hasHandler: () => handler !== undefined,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(openTab).mockResolvedValue({ status: "performed" });
  vi.mocked(focusTab).mockResolvedValue({ status: "performed" });
  vi.mocked(showNotice).mockResolvedValue({ status: "performed" });
});

describe("app-control delivery", () => {
  it("routes a live event to the channel function for its verb", async () => {
    const fake = fakeSource();
    const receiver = createAppControlReceiver(fake.source);
    await receiver.start();

    fake.emit({ id: 1, url: "terminal-workspace://v1/open?target=host-a" });
    fake.emit({ id: 2, url: "terminal-workspace://v1/focus?tab=tab-a" });
    fake.emit({ id: 3, url: "terminal-workspace://v1/notice?tab=tab-a&text=hi" });

    expect(openTab).toHaveBeenCalledWith("terminal-workspace://v1/open?target=host-a");
    expect(focusTab).toHaveBeenCalledWith("terminal-workspace://v1/focus?tab=tab-a");
    expect(showNotice).toHaveBeenCalledWith("terminal-workspace://v1/notice?tab=tab-a&text=hi");
    receiver.stop();
    expect(fake.isUnlistened()).toBe(true);
  });

  it("delivers URLs queued before the renderer started (cold launch)", async () => {
    const fake = fakeSource();
    fake.queue({ id: 1, url: "terminal-workspace://v1/focus?tab=tab-a" });
    const receiver = createAppControlReceiver(fake.source);
    await receiver.start();

    expect(fake.source.listen).toHaveBeenCalledTimes(1);
    expect(fake.source.drain).toHaveBeenCalledTimes(1);
    expect(focusTab).toHaveBeenCalledTimes(1);
    expect(focusTab).toHaveBeenCalledWith("terminal-workspace://v1/focus?tab=tab-a");
  });

  it("handles a URL received through both the live event and the inbox once", async () => {
    const fake = fakeSource();
    fake.queue({ id: 7, url: "terminal-workspace://v1/focus?tab=tab-a" });
    const receiver = createAppControlReceiver(fake.source);
    await receiver.start();
    fake.emit({ id: 7, url: "terminal-workspace://v1/focus?tab=tab-a" });

    expect(focusTab).toHaveBeenCalledTimes(1);
  });

  it("deduplicates a live event that arrives before the queued copy", async () => {
    const fake = fakeSource();
    const receiver = createAppControlReceiver(fake.source);
    await receiver.start();
    fake.emit({ id: 8, url: "terminal-workspace://v1/focus?tab=tab-a" });
    // A repeated id from any path is ignored.
    fake.emit({ id: 8, url: "terminal-workspace://v1/open?target=host-a" });
    expect(focusTab).toHaveBeenCalledTimes(1);
    expect(openTab).not.toHaveBeenCalled();
  });

  it("ignores malformed payloads and invalid URLs without calling a channel function", async () => {
    const fake = fakeSource();
    const receiver = createAppControlReceiver(fake.source);
    await receiver.start();

    fake.emit(null);
    fake.emit("not a payload");
    fake.emit({ id: "1", url: "terminal-workspace://v1/focus?tab=tab-a" });
    fake.emit({ id: 1.5, url: "terminal-workspace://v1/focus?tab=tab-a" });
    fake.emit({ id: -1, url: "terminal-workspace://v1/focus?tab=tab-a" });
    fake.emit({ id: 1, url: 42 });
    fake.emit({ id: 2, url: "terminal-workspace://v2/focus?tab=tab-a" });
    fake.emit({ id: 3, url: "http://example.test/focus" });

    expect(openTab).not.toHaveBeenCalled();
    expect(focusTab).not.toHaveBeenCalled();
    expect(showNotice).not.toHaveBeenCalled();
  });

  it("ignores events and queued URLs after stop", async () => {
    const fake = fakeSource();
    fake.queue({ id: 1, url: "terminal-workspace://v1/focus?tab=tab-a" });
    // Delay drain until after stop to verify a stopped receiver drops it.
    let releaseDrain: (items: AppControlUrlPayload[]) => void = () => {};
    fake.source.drain = vi.fn(
      () =>
        new Promise<AppControlUrlPayload[]>((resolve) => {
          releaseDrain = resolve;
        })
    );
    const receiver = createAppControlReceiver(fake.source);
    const starting = receiver.start();
    await vi.waitFor(() => expect(fake.source.drain).toHaveBeenCalled());
    receiver.stop();
    releaseDrain([{ id: 1, url: "terminal-workspace://v1/focus?tab=tab-a" }]);
    await starting;

    expect(focusTab).not.toHaveBeenCalled();
  });

  it("treats a non-array drain response as nothing to deliver", async () => {
    const fake = fakeSource();
    fake.source.drain = vi.fn(async () => undefined as unknown as AppControlUrlPayload[]);
    const receiver = createAppControlReceiver(fake.source);
    await expect(receiver.start()).resolves.toBeUndefined();

    fake.emit({ id: 1, url: "terminal-workspace://v1/focus?tab=tab-a" });
    expect(focusTab).toHaveBeenCalledTimes(1);
    receiver.stop();
  });

  it("empties the native inbox after a live event and delivers anything else in it (#768)", async () => {
    const fake = fakeSource();
    const receiver = createAppControlReceiver(fake.source);
    await receiver.start();
    fake.queue({ id: 1, url: "terminal-workspace://v1/focus?tab=tab-a" });
    fake.queue({ id: 2, url: "terminal-workspace://v1/open?target=host-a" });
    fake.emit({ id: 1, url: "terminal-workspace://v1/focus?tab=tab-a" });

    await vi.waitFor(() => expect(openTab).toHaveBeenCalledTimes(1));
    expect(focusTab).toHaveBeenCalledTimes(1);
    await expect(fake.source.drain()).resolves.toEqual([]);
    receiver.stop();
  });

  it("keeps working when the native inbox cannot be emptied", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fake = fakeSource();
    const receiver = createAppControlReceiver(fake.source);
    await receiver.start();
    fake.source.drain = vi.fn(async () => Promise.reject(new Error("no native shell")));
    fake.emit({ id: 1, url: "terminal-workspace://v1/focus?tab=tab-a" });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    fake.emit({ id: 2, url: "terminal-workspace://v1/focus?tab=tab-a" });

    expect(focusTab).toHaveBeenCalledTimes(2);
    receiver.stop();
  });

  it("does not subscribe twice when start is called twice", async () => {
    const fake = fakeSource();
    const receiver = createAppControlReceiver(fake.source);
    await receiver.start();
    await receiver.start();
    expect(fake.source.listen).toHaveBeenCalledTimes(1);
    expect(fake.source.drain).toHaveBeenCalledTimes(1);
  });

  it("dispatches one parsed URL to the matching channel function", async () => {
    await dispatchAppControlUrl("terminal-workspace://v1/open?target=host-a");
    await dispatchAppControlUrl("terminal-workspace://v1/focus?tab=tab-a");
    await dispatchAppControlUrl("terminal-workspace://v1/notice?tab=tab-a&text=hi");
    await expect(dispatchAppControlUrl("terminal-workspace://v1/nope?x=1")).resolves.toEqual({
      status: "rejected",
    });

    expect(openTab).toHaveBeenCalledTimes(1);
    expect(focusTab).toHaveBeenCalledTimes(1);
    expect(showNotice).toHaveBeenCalledTimes(1);
  });
});
