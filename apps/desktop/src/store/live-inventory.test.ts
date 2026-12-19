import { describe, expect, it, vi } from "vitest";
import { demoKnownHostEntry } from "../lib/demo-backend";
import { migrateHostsToIdentities } from "../lib/identity-migration";
import { sampleHosts } from "../types/host";
import { sampleIdentities } from "../types/identity";
import { sampleKeys } from "../types/key";
import { sampleKnownHosts } from "../types/known-host";
import { sampleSnippets } from "../types/snippet";
import { prepareWorkspace, reconcileLegacyDemoInventory } from "./legacy-demo-inventory";
import { useAppStore } from "./app-store";
import { useHostsStore } from "./hosts-store";
import { useIdentitiesStore } from "./identities-store";
import { useKeysStore } from "./keys-store";
import { useKnownHostsStore } from "./known-hosts-store";
import { useSnippetsStore } from "./snippets-store";

describe("live workspace inventory", () => {
  it("starts empty and ignores the previous shared demo switch", () => {
    expect(useHostsStore.getInitialState().hosts).toEqual([]);
    expect(useIdentitiesStore.getInitialState().identities).toEqual([]);
    expect(useKeysStore.getInitialState().keys).toEqual([]);
    expect(useKnownHostsStore.getInitialState().knownHosts).toEqual([]);
    expect(useSnippetsStore.getInitialState().snippets).toEqual([]);
    const current = useAppStore.getInitialState();
    const restored = useAppStore.persist.getOptions().merge?.({ demoModeEnabled: true }, current);
    expect(restored?.demoModeEnabled).toBe(false);
  });

  it("drops only exact legacy sample records and retains edits and new records", () => {
    const { id, ...sample } = sampleHosts[0];
    const reorderedSample = { ...sample, id };
    const editedHost = { ...sampleHosts[1], label: "My edited host" };
    const newHost = { ...sampleHosts[2], id: "custom-host" };
    const { hosts } = reconcileLegacyDemoInventory([reorderedSample, editedHost, newHost], [], []);
    expect(hosts.map((host) => host.id)).toEqual(expect.arrayContaining([editedHost.id, newHost.id]));
    expect(hosts).toHaveLength(2);

    const editedIdentity = { ...sampleIdentities[0], label: "My identity" };
    const editedKey = { ...sampleKeys[0], label: "My key" };
    const editedSnippet = { ...sampleSnippets[0], label: "My command" };
    const newTrust = { ...sampleKnownHosts[0], updatedAt: "2026-12-01T00:00:00Z" };
    expect(reconcileLegacyDemoInventory([], [editedIdentity, sampleIdentities[1]], []).identities)
      .toEqual([editedIdentity]);
    expect(reconcileLegacyDemoInventory([], [], [editedKey, sampleKeys[1]]).keys).toEqual([editedKey]);
    expect(useSnippetsStore.persist.getOptions().merge?.(
      { snippets: [editedSnippet, sampleSnippets[1]] }, useSnippetsStore.getInitialState()
    )?.snippets).toEqual([editedSnippet]);
    expect(useKnownHostsStore.persist.getOptions().merge?.(
      { knownHosts: [newTrust, sampleKnownHosts[1]] }, useKnownHostsStore.getInitialState()
    )?.knownHosts).toEqual([newTrust]);
  });

  it("drops opened samples and identities the old app generated without removing reused identities", () => {
    const sample = sampleHosts[2];
    const [derived] = migrateHostsToIdentities({
      hosts: [sample], existingIdentities: [], keys: sampleKeys,
      generateId: () => "derived-demo", now: () => "2026-12-01T00:00:00Z",
    }).identitiesToAdd;
    const opened = { ...sample, identityId: derived.id, snippetCount: 1, lastConnectedAt: "2026-12-02" };
    const local = { ...sampleHosts[3], lastConnectedAt: "2026-12-02" };
    const cleaned = reconcileLegacyDemoInventory([opened, local], [derived], []);
    expect(cleaned.hosts).toEqual([local]);
    expect(cleaned.identities).toEqual([]);
    const real = { ...opened, id: "custom-host", hostname: "custom.example" };
    expect(reconcileLegacyDemoInventory([opened, real], [derived], []).identities).toEqual([derived]);
    expect(reconcileLegacyDemoInventory([opened], [{ ...derived, label: "Edited" }], []).hosts).toEqual([opened]);
  });

  it("keeps built-in key records in use by retained hosts and identities", () => {
    const [key] = sampleKeys;
    const host = { ...sampleHosts[0], id: "real-host", identityId: undefined, privateKeyPath: key.privateKeyPath };
    expect(reconcileLegacyDemoInventory([host], [], sampleKeys).keys).toEqual([key]);

    const identity = { ...sampleIdentities[0], id: "real-identity", keyId: key.id, privateKeyPath: "" };
    expect(reconcileLegacyDemoInventory([], [identity], sampleKeys).keys).toEqual([key]);
  });

  it("preserves a sample-shaped host that had an actual SSH session", () => {
    const host = sampleHosts[0];
    const active = reconcileLegacyDemoInventory([host], sampleIdentities, sampleKeys, new Set([host.id]));
    expect(active.hosts).toEqual([host]);
    expect(active.identities.map((entry) => entry.id)).toContain(host.identityId);
    expect(active.keys.map((entry) => entry.privateKeyPath)).toContain(host.privateKeyPath);
  });

  it("waits for startup inventory cleanup to finish saving before releasing the workspace", async () => {
    await prepareWorkspace();
    useHostsStore.setState({ hosts: [sampleHosts[0]] });
    let finishSave!: () => void;
    const saved = new Promise<void>((resolve) => { finishSave = resolve; });
    const originalSetState = useHostsStore.setState;
    const cleanupWrite = vi.spyOn(useHostsStore, "setState").mockImplementationOnce((state) => {
      originalSetState(state);
      return saved;
    });
    let opened = false;
    const startup = prepareWorkspace().then(() => { opened = true; });
    try {
      await vi.waitFor(() => expect(cleanupWrite).toHaveBeenCalledOnce());
      expect(opened).toBe(false);
    } finally {
      finishSave();
      await startup;
      cleanupWrite.mockRestore();
      useHostsStore.setState({ hosts: [] });
    }
    expect(opened).toBe(true);
  });

  it("drops an exact generated demo trust record and keeps a changed key", () => {
    const generated = demoKnownHostEntry("example.invalid", 22);
    const record = { ...generated, id: "sample-trust", updatedAt: "2026-12-01", trustedAt: "2026-12-01" };
    const real = { ...record, id: "other-trust", publicKey: "a-different-key" };
    const restored = useKnownHostsStore.persist.getOptions().merge?.(
      { knownHosts: [record, real] }, useKnownHostsStore.getInitialState()
    );
    expect(restored?.knownHosts).toEqual([real]);
  });

});
