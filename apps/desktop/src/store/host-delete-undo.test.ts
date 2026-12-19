// UX-19: host delete is undoable within a window, and the Keychain wipe
// waits for that window's expiry so an Undo finds the credentials intact.

import { sampleHosts } from "../types/host";
import { sampleKeys } from "../types/key";
import { sampleSnippets } from "../types/snippet";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const nativeMocks = vi.hoisted(() => ({
  clearHostSecrets: vi.fn<(hostId: string) => Promise<void>>(async () => undefined),
}));

vi.mock("../lib/backend-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/backend-runtime")>()),
  isTauriRuntime: () => true,
}));

vi.mock("../lib/native-secrets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/native-secrets")>()),
  clearNativeHostSecrets: nativeMocks.clearHostSecrets,
}));

// Persist to memory so the forced "native" runtime does not try real storage IPC.
vi.mock("../lib/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/persistence")>()),
  createTermsnipStorage: () => ({
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  }),
  createTermsnipDeletionStorage: () => ({
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  }),
}));

import { deleteHostAndCascade, restoreHostDeletionLinks } from "./cascade-actions";
import { useConnectionSecretsStore } from "./connection-secrets-store";
import { useHostsStore } from "./hosts-store";
import { useKeysStore } from "./keys-store";
import { useSnippetsStore } from "./snippets-store";
import { useVaultSyncStore } from "./vault-sync-store";

const HOST_ID = "prod-gateway";
const KEY_ID = "key-prod-ed25519";
const SNIPPET_ID = "disk-scan";

const initial = {
  hosts: sampleHosts,
  keys: sampleKeys,
  snippets: sampleSnippets,
  deletions: useVaultSyncStore.getState().deletions,
};

describe("host delete undo", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    nativeMocks.clearHostSecrets.mockClear();
    useHostsStore.setState({
      hosts: initial.hosts,
      pendingDeletedHost: undefined,
      pendingSecretCleanupIds: [],
    });
    useKeysStore.setState({ keys: initial.keys });
    useSnippetsStore.setState({ snippets: initial.snippets });
    useVaultSyncStore.setState({ deletions: initial.deletions });
  });

  afterEach(() => {
    vi.advanceTimersByTime(60_000);
    vi.useRealTimers();
  });

  it("host delete removes it from the inventory and undo restores it", () => {
    const target = useHostsStore.getState().hosts.find((host) => host.id === HOST_ID);
    expect(target).toBeDefined();

    const links = deleteHostAndCascade(HOST_ID);
    expect(useHostsStore.getState().hosts.some((host) => host.id === HOST_ID)).toBe(false);

    const restored = useHostsStore.getState().restoreDeletedHost(HOST_ID);
    expect(restored?.id).toBe(HOST_ID);
    expect(useHostsStore.getState().hosts.find((host) => host.id === HOST_ID)).toEqual({
      ...target,
      updatedAt: expect.any(String),
    });
    expect(links.keyIds).toEqual(expect.arrayContaining([KEY_ID]));
    expect(links.snippetIds).toEqual(expect.arrayContaining([SNIPPET_ID]));
  });

  it("undo restores the key and snippet links the delete severed", () => {
    const keyBefore = useKeysStore.getState().keys.find((key) => key.id === KEY_ID);
    const snippetBefore = useSnippetsStore
      .getState()
      .snippets.find((snippet) => snippet.id === SNIPPET_ID);
    expect(keyBefore?.assignedHostIds).toContain(HOST_ID);
    expect(snippetBefore?.targetHostIds).toContain(HOST_ID);

    const links = deleteHostAndCascade(HOST_ID);
    expect(useKeysStore.getState().keys.find((key) => key.id === KEY_ID)?.assignedHostIds).not.toContain(
      HOST_ID
    );
    expect(
      useSnippetsStore.getState().snippets.find((snippet) => snippet.id === SNIPPET_ID)?.targetHostIds
    ).not.toContain(HOST_ID);

    restoreHostDeletionLinks(HOST_ID, links);
    expect(useKeysStore.getState().keys.find((key) => key.id === KEY_ID)?.assignedHostIds).toContain(
      HOST_ID
    );
    expect(
      useSnippetsStore.getState().snippets.find((snippet) => snippet.id === SNIPPET_ID)?.targetHostIds
    ).toContain(HOST_ID);
  });

  it("the Keychain wipe waits for the undo window to expire", () => {
    deleteHostAndCascade(HOST_ID);
    expect(nativeMocks.clearHostSecrets).not.toHaveBeenCalled();
    expect(useHostsStore.getState().pendingSecretCleanupIds).toEqual([HOST_ID]);

    vi.advanceTimersByTime(5_000);
    expect(nativeMocks.clearHostSecrets).toHaveBeenCalledWith(HOST_ID);
    expect(useHostsStore.getState().pendingSecretCleanupIds).toEqual([]);
  });

  it("undo inside the window cancels the Keychain wipe", () => {
    deleteHostAndCascade(HOST_ID);
    useHostsStore.getState().restoreDeletedHost(HOST_ID);
    expect(useHostsStore.getState().pendingSecretCleanupIds).toEqual([]);

    vi.advanceTimersByTime(10_000);
    expect(nativeMocks.clearHostSecrets).not.toHaveBeenCalled();
  });

  it("a wipe left by a quit inside the window runs at the next start", () => {
    // The persisted state after a quit: the host is gone, the wipe is still owed.
    useHostsStore.setState({
      hosts: useHostsStore.getState().hosts.filter((host) => host.id !== HOST_ID),
      pendingSecretCleanupIds: [HOST_ID],
    });

    useHostsStore.getState().reconcilePendingCleanups();
    expect(nativeMocks.clearHostSecrets).toHaveBeenCalledWith(HOST_ID);
    expect(useHostsStore.getState().pendingSecretCleanupIds).toEqual([]);
  });

  it("a wipe owed for a host that exists again is skipped", () => {
    // The host is back in the inventory, so its credentials are in use.
    useHostsStore.setState({ pendingSecretCleanupIds: [HOST_ID] });

    useHostsStore.getState().reconcilePendingCleanups();
    expect(nativeMocks.clearHostSecrets).not.toHaveBeenCalled();
    expect(useHostsStore.getState().pendingSecretCleanupIds).toEqual([]);
  });

  it("reconcile leaves a live undo window's own wipe alone", () => {
    deleteHostAndCascade(HOST_ID);
    useHostsStore.getState().reconcilePendingCleanups();
    expect(nativeMocks.clearHostSecrets).not.toHaveBeenCalled();
    expect(useHostsStore.getState().pendingSecretCleanupIds).toEqual([HOST_ID]);
  });

  it("ending the window early still wipes unless the inventory uses the host", () => {
    deleteHostAndCascade(HOST_ID);
    useHostsStore.getState().expirePendingDeletion();
    expect(nativeMocks.clearHostSecrets).toHaveBeenCalledWith(HOST_ID);
    expect(useHostsStore.getState().pendingDeletedHost).toBeUndefined();
    expect(useHostsStore.getState().pendingSecretCleanupIds).toEqual([]);

    // The window is gone, so the timer must not fire a second wipe.
    nativeMocks.clearHostSecrets.mockClear();
    vi.advanceTimersByTime(10_000);
    expect(nativeMocks.clearHostSecrets).not.toHaveBeenCalled();
  });

  it("ending the window early skips the wipe when the inventory still has the host", () => {
    deleteHostAndCascade(HOST_ID);
    // An import replaced the inventory with one that still has this host.
    useHostsStore.setState({ hosts: initial.hosts });
    useHostsStore.getState().expirePendingDeletion();
    expect(nativeMocks.clearHostSecrets).not.toHaveBeenCalled();
    expect(useHostsStore.getState().pendingSecretCleanupIds).toEqual([]);
  });

  it("a stale host Undo does not restore a newer deletion", () => {
    const otherId = useHostsStore
      .getState()
      .hosts.map((host) => host.id)
      .find((id) => id !== HOST_ID)!;
    deleteHostAndCascade(HOST_ID);
    deleteHostAndCascade(otherId);

    expect(useHostsStore.getState().restoreDeletedHost(HOST_ID)).toBeUndefined();
    expect(useHostsStore.getState().pendingDeletedHost?.id).toBe(otherId);
    expect(useHostsStore.getState().hosts.some((host) => host.id === otherId)).toBe(false);
  });

  it("undo clears the vault tombstone the delete wrote", () => {
    deleteHostAndCascade(HOST_ID);
    expect(
      useVaultSyncStore.getState().deletions.hosts.some((entry) => entry.id === HOST_ID)
    ).toBe(true);

    useHostsStore.getState().restoreDeletedHost(HOST_ID);
    expect(
      useVaultSyncStore.getState().deletions.hosts.some((entry) => entry.id === HOST_ID)
    ).toBe(false);
  });

  it("the in-memory credential copy is dropped at once", () => {
    useConnectionSecretsStore.setState({
      secretsByHostId: { [HOST_ID]: { password: "p", passphrase: "", updatedAt: "now" } },
    });

    deleteHostAndCascade(HOST_ID);
    expect(useConnectionSecretsStore.getState().secretsByHostId[HOST_ID]).toBeUndefined();
  });

  it("undo restores a host that was assigned to two keys", () => {
    // An imported configuration may list one host on two keys, so the restore
    // must put it back on both rather than only the last one.
    const otherKeyId = "key-second";
    useKeysStore.setState({
      keys: useKeysStore.getState().keys.map((key) =>
        key.id === KEY_ID ? { ...key, assignedHostIds: [...key.assignedHostIds, "other-host"] } : key
      ),
    });
    useKeysStore.setState({
      keys: [
        ...useKeysStore.getState().keys,
        {
          ...useKeysStore.getState().keys[0],
          id: otherKeyId,
          label: "Second key",
          assignedHostIds: [HOST_ID],
        },
      ],
    });

    const links = deleteHostAndCascade(HOST_ID);
    expect(links.keyIds).toEqual(expect.arrayContaining([KEY_ID, otherKeyId]));

    restoreHostDeletionLinks(HOST_ID, links);
    const assigned = useKeysStore
      .getState()
      .keys.filter((key) => key.assignedHostIds.includes(HOST_ID))
      .map((key) => key.id);
    expect(assigned).toEqual(expect.arrayContaining([KEY_ID, otherKeyId]));
  });
});
