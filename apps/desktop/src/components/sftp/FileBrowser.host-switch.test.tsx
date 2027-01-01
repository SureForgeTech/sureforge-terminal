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
  vi.mocked(api.deleteRemoteEntry).mockResolvedValue({ ok: true });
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

it("takes the previous host's listing and selection off the screen when the host changes", async () => {
  // The new host's listing never answers, so nothing but the switch itself
  // can take the previous host's listing and selection off the screen.
  vi.mocked(api.listRemoteDirectory).mockImplementation(async (connection: unknown, path: string) => {
    if ((connection as { hostId?: string }).hostId === "host-b") {
      return new Promise(() => {});
    }
    return {
      path,
      entries: [{ name: "deploy.log", path: `${path}/deploy.log`, kind: "file" as const, size: 12 }],
    };
  });

  const view = render(<FileBrowser host={hostA} />);
  await screen.findByRole("button", { name: /deploy\.log/ });
  fireEvent.click(screen.getByRole("button", { name: /deploy\.log/ }));

  // The user picks a different remote host.
  view.rerender(<FileBrowser host={hostB} />);

  // The listing that was on screen belonged to the previous host.
  expect(screen.queryByRole("button", { name: /deploy\.log/ })).toBeNull();

  // So did the selection: nothing chosen there may be acted on for the new
  // host.
  const deleteButton = screen.getByRole("button", { name: "Delete" }) as HTMLButtonElement;
  expect(deleteButton.disabled).toBe(true);
});

it("closes an open delete confirmation when the host changes", async () => {
  const view = render(<FileBrowser host={hostA} />);
  await screen.findByRole("button", { name: /deploy\.log/ });
  fireEvent.click(screen.getByRole("button", { name: /deploy\.log/ }));

  // The user asks to delete the file on the first host.
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  await screen.findByRole("dialog");

  // The user picks a different remote host.
  view.rerender(<FileBrowser host={hostB} />);

  // The confirmation belonged to the host it was opened against.
  expect(screen.queryByRole("dialog")).toBeNull();

  // And it never runs the previous host's path against the new host.
  await vi.waitFor(() => {
    for (const call of vi.mocked(api.deleteRemoteEntry).mock.calls) {
      expect(call[1]).not.toBe("/a/deploy.log");
    }
  });
});

it("closes an open rename prompt when the host changes", async () => {
  const view = render(<FileBrowser host={hostA} />);
  await screen.findByRole("button", { name: /deploy\.log/ });
  fireEvent.click(screen.getByRole("button", { name: /deploy\.log/ }));

  // The user asks to rename the file on the first host.
  fireEvent.click(screen.getByRole("button", { name: "Rename" }));
  await screen.findByRole("dialog");

  // The user picks a different remote host.
  view.rerender(<FileBrowser host={hostB} />);

  // The prompt belonged to the host it was opened against.
  expect(screen.queryByRole("dialog")).toBeNull();

  // And it never renames the previous host's path on the new host.
  await vi.waitFor(() => {
    for (const call of vi.mocked(api.renameRemoteEntry).mock.calls) {
      expect(call[1]).not.toBe("/a/deploy.log");
    }
  });
});

it("does not commit an answer for a host that is no longer on screen", async () => {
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

  // The same host record with another id: the browser is looking at a
  // different host now, and no listing for it has started yet, so the
  // request guard alone cannot tell the two answers apart.
  const host = { ...hostA };
  const view = render(<FileBrowser host={host} />);
  await vi.waitFor(() => expect(api.listRemoteDirectory).toHaveBeenCalledTimes(1));

  host.id = "host-c";
  view.rerender(<FileBrowser host={host} />);

  // The answer from the host that is no longer on screen arrives.
  await act(async () => {
    releaseHostA({
      path: "/a",
      entries: [{ name: "deploy.log", path: "/a/deploy.log", kind: "file", size: 12 }],
    });
  });

  // It commits nothing: the listing on screen belongs to the host that is
  // on screen.
  expect(screen.queryByRole("button", { name: /deploy\.log/ })).toBeNull();
});
