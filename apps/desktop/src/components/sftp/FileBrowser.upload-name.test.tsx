// @vitest-environment happy-dom
//
// #186: an upload's remote path was built from a trimmed file name, so a
// file called "  report.txt" landed as "report.txt" — under a name the queue
// never showed, replacing whatever was there.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
vi.mock("../../lib/connections", () => ({ buildBackendConnection: vi.fn(() => ({})) }));

const host: HostRecord = {
  id: "test-host", label: "Test", hostname: "example.invalid", username: "test", port: 22,
  protocol: "ssh", authMethod: "none", privateKeyPath: "", group: "", tags: [], note: "",
  favorite: false, keyLabel: "", hostKeyPolicy: "requireTrusted", agentForwarding: false,
  environment: {}, sftpRoot: "/a", snippetCount: 0, forwardingCount: 0, createdAt: "", updatedAt: "",
};
const initial = useTransfersStore.getState();

beforeEach(() => {
  useTransfersStore.setState({ remotePathByHost: { [host.id]: "/a" }, queue: [] });
  vi.mocked(api.listRemoteDirectory).mockImplementation(async (_host, path) => ({
    path, entries: [{ name: "file.txt", path: `${path}/file.txt`, kind: "file" as const, size: 1 }],
  }));
  vi.mocked(api.uploadRemoteFile).mockResolvedValue({ ok: true, path: "/a/  report.txt" });
});

afterEach(() => {
  cleanup();
  useTransfersStore.setState(initial);
  vi.resetAllMocks();
});

it("uploads the file under the name the queue shows", async () => {
  const view = render(<FileBrowser host={host} />);
  await screen.findByRole("button", { name: /file\.txt/ });

  fireEvent.change(view.container.querySelector('input[type="file"]')!, {
    target: { files: [new File(["payload"], "  report.txt")] },
  });

  await vi.waitFor(() => expect(api.uploadRemoteFile).toHaveBeenCalled());
  // The spaces are part of the name: the file is written under the name the
  // user chose, not under a trimmed one.
  expect(vi.mocked(api.uploadRemoteFile).mock.calls[0][1]).toBe("/a/  report.txt");

  const queued = useTransfersStore.getState().queue;
  expect(queued[0]?.name).toBe("  report.txt");
  expect(queued[0]?.remotePath).toBe("/a/  report.txt");
});
