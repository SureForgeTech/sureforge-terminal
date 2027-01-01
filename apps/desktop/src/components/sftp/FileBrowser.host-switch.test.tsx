// @vitest-environment happy-dom
//
// #186: the SFTP file browser kept the previous host's listing and its
// selection, so Delete, Rename and Download handed the PREVIOUS host's
// remote path to the NEW host's connection — and an answer that arrived
// late from the previous host was committed into the new host's view.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FileBrowser } from "./FileBrowser";
import * as api from "../../lib/api";
import { useTransfersStore } from "../../store/transfers-store";
import type { HostRecord } from "../../types/host";

vi.mock("../../lib/api", () => ({
  listRemoteDirectory: vi.fn(), createRemoteDirectory: vi.fn(), renameRemoteEntry: vi.fn(),
  deleteRemoteEntry: vi.fn(), uploadRemoteFile: vi.fn(), downloadRemoteFile: vi.fn(),
}));
vi.mock("../../lib/runtime-secrets", () => ({ ensureRuntimeSecrets: vi.fn(async () => true) }));
vi.mock("../../lib/connections", () => ({
  buildBackendConnection: vi.fn((host: { id: string }) => ({ hostId: host.id })),
}));

function makeHost(id: string, label: string, sftpRoot: string): HostRecord {
  return {
    id, label, hostname: `${id}.invalid`, username: "test", port: 22, protocol: "ssh",
    authMethod: "none", privateKeyPath: "", group: "", tags: [], note: "", favorite: false,
    keyLabel: "", hostKeyPolicy: "requireTrusted", agentForwarding: false, environment: {},
    sftpRoot, snippetCount: 0, forwardingCount: 0, createdAt: "", updatedAt: "",
  };
}

const hostA = makeHost("host-a", "Alpha", "/a");
const hostB = makeHost("host-b", "Beta", "/b");
const initial = useTransfersStore.getState();

beforeEach(() => {
  useTransfersStore.setState({ remotePathByHost: { "host-a": "/a", "host-b": "/b" }, queue: [] });
  // Host A lists a file. Host B refuses the listing.
  vi.mocked(api.listRemoteDirectory).mockImplementation(async (connection: unknown, path: string) => {
    if ((connection as { hostId?: string }).hostId === "host-b") {
      throw new Error("host B refused the connection");
    }
    return {
      path,
      entries: [{ name: "deploy.log", path: `${path}/deploy.log`, kind: "file" as const, size: 12 }],
    };
  });
  vi.mocked(api.deleteRemoteEntry).mockResolvedValue({ ok: true, path: "/a/deploy.log" });
});

afterEach(() => {
  cleanup();
  useTransfersStore.setState(initial);
  vi.resetAllMocks();
});

it("never runs the previous host's remote path against the new host", async () => {
  const view = render(<FileBrowser host={hostA} />);
  await screen.findByRole("button", { name: /deploy\.log/ });
  fireEvent.click(screen.getByRole("button", { name: /deploy\.log/ }));

  // The user picks a different remote host.
  view.rerender(<FileBrowser host={hostB} />);

  // Host B's listing failed, so the error is shown.
  await screen.findByRole("alert");

  // Nothing chosen on host A is on screen any more.
  expect(screen.queryByRole("button", { name: /deploy\.log/ })).toBeNull();
  expect(screen.queryByText(/\/a\/deploy\.log/)).toBeNull();

  // The destructive action is not offered for the new host.
  const deleteButton = screen.getByRole("button", { name: "Delete" }) as HTMLButtonElement;
  expect(deleteButton.disabled).toBe(true);

  // And even if it is triggered, host A's path is never sent for host B.
  fireEvent.click(deleteButton);
  if (screen.queryByRole("dialog")) {
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
  }
  await vi.waitFor(() => {
    for (const call of vi.mocked(api.deleteRemoteEntry).mock.calls) {
      expect(call[1]).not.toBe("/a/deploy.log");
    }
  });
});

it("does not commit an answer that arrives after the host changed", async () => {
  let releaseHostA!: (value: {
    path: string;
    entries: Array<{ name: string; path: string; kind: "file"; size: number }>;
  }) => void;

  vi.mocked(api.listRemoteDirectory).mockImplementation(async (connection: unknown, path: string) => {
    if ((connection as { hostId?: string }).hostId === "host-a") {
      // Host A's listing is still in flight when the host changes.
      return new Promise((resolve) => {
        releaseHostA = resolve as never;
      });
    }
    return { path, entries: [] };
  });

  const view = render(<FileBrowser host={hostA} />);
  await vi.waitFor(() => expect(api.listRemoteDirectory).toHaveBeenCalledTimes(1));

  view.rerender(<FileBrowser host={hostB} />);
  await vi.waitFor(() => expect(api.listRemoteDirectory).toHaveBeenCalledTimes(2));

  // The answer from the previous host arrives late.
  await act(async () => {
    releaseHostA({
      path: "/a",
      entries: [{ name: "deploy.log", path: "/a/deploy.log", kind: "file", size: 12 }],
    });
  });

  expect(screen.queryByRole("button", { name: /deploy\.log/ })).toBeNull();
});
