import { describe, expect, it } from "vitest";
import { sampleHosts } from "../types/host";
import { sampleIdentities } from "../types/identity";
import { sampleKeys } from "../types/key";
import { sampleKnownHosts } from "../types/known-host";
import { sampleSnippets } from "../types/snippet";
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
    const hosts = useHostsStore.persist.getOptions().merge?.(
      { hosts: [reorderedSample, editedHost, newHost] }, useHostsStore.getInitialState()
    )?.hosts;
    expect(hosts?.map((host) => host.id)).toEqual(expect.arrayContaining([editedHost.id, newHost.id]));
    expect(hosts).toHaveLength(2);

    const editedIdentity = { ...sampleIdentities[0], label: "My identity" };
    const editedKey = { ...sampleKeys[0], label: "My key" };
    const editedSnippet = { ...sampleSnippets[0], label: "My command" };
    const newTrust = { ...sampleKnownHosts[0], updatedAt: "2026-12-01T00:00:00Z" };
    expect(useIdentitiesStore.persist.getOptions().merge?.(
      { identities: [editedIdentity, sampleIdentities[1]] }, useIdentitiesStore.getInitialState()
    )?.identities).toEqual([editedIdentity]);
    expect(useKeysStore.persist.getOptions().merge?.(
      { keys: [editedKey, sampleKeys[1]] }, useKeysStore.getInitialState()
    )?.keys).toEqual([editedKey]);
    expect(useSnippetsStore.persist.getOptions().merge?.(
      { snippets: [editedSnippet, sampleSnippets[1]] }, useSnippetsStore.getInitialState()
    )?.snippets).toEqual([editedSnippet]);
    expect(useKnownHostsStore.persist.getOptions().merge?.(
      { knownHosts: [newTrust, sampleKnownHosts[1]] }, useKnownHostsStore.getInitialState()
    )?.knownHosts).toEqual([newTrust]);
  });
});
