// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FileBrowser } from "./FileBrowser";
import * as api from "../../lib/api";
import { useTransfersStore } from "../../store/transfers-store";
import type { HostRecord } from "../../types/host";

// The native listing reads a directory as text. A name the text cannot
// describe faithfully — a newline in it, a control character in it, the
// arrow of a link whose own name holds one — would send an action to
// another file, so the listing marks such an entry and the browser must
// offer no action on it.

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

const blockedReason =
  "The listing split this name across lines, so it cannot be addressed safely.";

const initial = useTransfersStore.getState();
beforeEach(() => {
  useTransfersStore.setState({ remotePathByHost: { [host.id]: "/a" }, queue: [] });
  vi.mocked(api.listRemoteDirectory).mockImplementation(async (_host, path) => ({
    path,
    entries: [
      { name: "file.txt", path: `${path}/file.txt`, kind: "file", size: 1 },
      {
        name: "two",
        path: `${path}/two`,
        kind: "file",
        size: 1,
        actionBlockedReason: blockedReason,
      },
    ],
  }));
});
afterEach(() => { cleanup(); useTransfersStore.setState(initial); vi.resetAllMocks(); });

it("offers no action on an entry the listing could not read, and says why", async () => {
  render(<FileBrowser host={host} />);
  const row = await screen.findByRole("button", { name: /two/ });

  fireEvent.click(row);
  // The reason is shown twice: on the row and in the details line.
  expect((await screen.findAllByText(/listing split this name across lines/)).length).toBeGreaterThan(0);

  for (const label of ["Delete", "Rename", "Download"]) {
    const button = screen.getByRole("button", { name: label }) as HTMLButtonElement;
    expect(button.disabled, label).toBe(true);
  }

  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  expect(api.deleteRemoteEntry).not.toHaveBeenCalled();
});

it("still offers actions on an entry the listing read faithfully", async () => {
  render(<FileBrowser host={host} />);
  const row = await screen.findByRole("button", { name: /file\.txt/ });

  fireEvent.click(row);
  for (const label of ["Delete", "Rename", "Download"]) {
    const button = screen.getByRole("button", { name: label }) as HTMLButtonElement;
    expect(button.disabled, label).toBe(false);
  }
});