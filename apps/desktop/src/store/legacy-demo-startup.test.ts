import { afterEach, expect, it, vi } from "vitest";
import { sampleHosts } from "../types/host";

afterEach(() => {
  vi.doUnmock("../lib/backend-runtime");
  vi.unstubAllGlobals();
});

it("waits for a single native inventory migration before accepting new saves", async () => {
  const name = "terminal-workspace-hosts";
  const existing = { ...sampleHosts[2], id: "existing-host", hostname: "existing.example" };
  const newHost = { ...existing, id: "new-host", hostname: "new.example" };
  const native = new Map<string, string>();
  const browser = new Map([[name, JSON.stringify({ state: { hosts: [existing] }, version: 2 })]]);
  let finishFirstWrite!: () => void;
  const firstWrite = new Promise<void>((resolve) => { finishFirstWrite = resolve; });
  let hostReads = 0;
  let heldWrite = false;
  vi.stubGlobal("window", { localStorage: {
    getItem: (key: string) => browser.get(key) ?? null,
    setItem: (key: string, value: string) => browser.set(key, value),
  } });
  vi.doMock("../lib/backend-runtime", async (importOriginal) => ({
    ...await importOriginal<typeof import("../lib/backend-runtime")>(),
    isTauriRuntime: () => true,
    async invokeTauriCommand(command: string, args?: { request: { store: string; payload: string } }) {
      if (command.endsWith("read_deletions")) return [];
      if (!args) throw new Error(command);
      const { store, payload } = args.request;
      if (command.endsWith("read_store")) {
        if (store === name) hostReads++;
        return native.get(store) ?? null;
      }
      if (!command.endsWith("write_store")) throw new Error(command);
      if (store === name && !heldWrite) {
        heldWrite = true;
        await firstWrite;
      }
      native.set(store, payload);
    },
  }));

  const { prepareWorkspace } = await import("./legacy-demo-inventory");
  const { useHostsStore } = await import("./hosts-store");
  let opened = false;
  const startup = prepareWorkspace().then(() => { opened = true; });
  try {
    await vi.waitFor(() => expect(heldWrite).toBe(true));
    expect(hostReads).toBe(1);
    expect(opened).toBe(false);
  } finally {
    finishFirstWrite();
    await startup;
  }
  await useHostsStore.setState({ hosts: [...useHostsStore.getState().hosts, newHost] });
  const saved = JSON.parse(native.get(name)!).state.hosts as typeof existing[];
  expect(saved.map((host) => host.id)).toEqual([existing.id, newHost.id]);
});
