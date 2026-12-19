import { demoWorkspace, sameRecord, withoutUntouchedSamples } from "../lib/demo-workspace";
import { hadNativeStoreReadFailure } from "../lib/persistence";
import { migrateHostsToIdentities } from "../lib/identity-migration";
import { LOCAL_SHELL_HOST_ID, sampleHosts, type HostRecord } from "../types/host";
import { sampleIdentities, type IdentityRecord } from "../types/identity";
import { sampleKeys, type KeyRecord } from "../types/key";
import { useHostsStore } from "./hosts-store";
import { useIdentitiesStore } from "./identities-store";
import { useKeysStore } from "./keys-store";
import { useKnownHostsStore } from "./known-hosts-store";
import { useSnippetsStore } from "./snippets-store";
import { removeSessionPane, useSessionsStore } from "./sessions-store";

// These fields can change from opening a sample or visiting Snippets. Keep
// all other fields in the comparison so user edits stop automatic removal.
function matchesSampleHost(host: HostRecord, sample: HostRecord, identityId = sample.identityId) {
  if (host.id === LOCAL_SHELL_HOST_ID) {
    // Older builds exported only the legacy variable in the built-in record.
    const legacy = { ...sample, environment: { TERMSNIP_SHELL_MODE: "native" } };
    return sameRecord(host, sample) || sameRecord(host, legacy);
  }
  return sameRecord(host, {
    ...sample,
    identityId,
    lastConnectedAt: host.lastConnectedAt,
    snippetCount: host.snippetCount,
  });
}

function matchesDerivedSampleIdentity(identity: IdentityRecord, sample: HostRecord) {
  const [generated] = migrateHostsToIdentities({
    hosts: [sample],
    keys: sampleKeys,
    existingIdentities: [],
    generateId: () => identity.id,
    now: () => identity.createdAt,
  }).identitiesToAdd;
  return generated !== undefined && sameRecord(identity, generated);
}

export function reconcileLegacyDemoInventory(
  hosts: HostRecord[],
  identities: IdentityRecord[],
  keys: KeyRecord[],
  protectedHostIds: ReadonlySet<string> = new Set()
) {
  const sampleById = new Map(sampleHosts.map((host) => [host.id, host]));
  const identityById = new Map(identities.map((identity) => [identity.id, identity]));
  const removableHosts = new Set<string>();
  const derivedIdentityByHost = new Map<string, string>();
  for (const host of hosts) {
    const sample = sampleById.get(host.id);
    if (!sample || protectedHostIds.has(host.id)) continue;
    if (matchesSampleHost(host, sample)) {
      removableHosts.add(host.id);
      continue;
    }
    const linkedIdentity = host.identityId ? identityById.get(host.identityId) : undefined;
    if (!sample.identityId && linkedIdentity && matchesSampleHost(host, sample, linkedIdentity.id)
        && matchesDerivedSampleIdentity(linkedIdentity, sample)) {
      removableHosts.add(host.id);
      derivedIdentityByHost.set(host.id, linkedIdentity.id);
    }
  }

  // A retained host can use a sample as an explicitly chosen jump host.
  const byId = new Map(hosts.map((host) => [host.id, host]));
  for (const host of hosts) {
    if (removableHosts.has(host.id)) continue;
    let jumpId = host.jumpHostId;
    while (jumpId && removableHosts.delete(jumpId)) {
      jumpId = byId.get(jumpId)?.jumpHostId;
    }
  }

  const retainedHosts = hosts.filter((host) => !removableHosts.has(host.id));
  const inUseIdentities = new Set(retainedHosts.map((host) => host.identityId));
  const derivedToRemove = new Set(
    [...derivedIdentityByHost].filter(([hostId]) => removableHosts.has(hostId)).map(([, identityId]) => identityId)
  );
  const cleanedIdentities = withoutUntouchedSamples(
    identities.filter((identity) => inUseIdentities.has(identity.id) || !derivedToRemove.has(identity.id)),
    sampleIdentities.filter((identity) => !inUseIdentities.has(identity.id))
  );

  const keyPathsInUse = new Set(
    [...retainedHosts, ...cleanedIdentities].map((entry) => entry.privateKeyPath?.trim()).filter(Boolean)
  );
  const keyIdsInUse = new Set(cleanedIdentities.map((identity) => identity.keyId));
  const cleanedKeys = withoutUntouchedSamples(keys, sampleKeys.filter(
    (key) => !keyIdsInUse.has(key.id) && !keyPathsInUse.has(key.privateKeyPath.trim())
  ));

  return { hosts: retainedHosts, identities: cleanedIdentities, keys: cleanedKeys, removedHostIds: removableHosts };
}

export async function prepareWorkspace() {
  // Native inventory stores let startup own the initial read so the legacy
  // browser-to-native copy cannot run twice against the same empty store.
  const stores = [
    useHostsStore, useIdentitiesStore, useSessionsStore, useKeysStore, useKnownHostsStore, useSnippetsStore,
  ];
  await Promise.all(stores.map((store) => {
    if (!store.persist.hasHydrated()) return store.persist.rehydrate();
  }));

  // A failed read means we cannot safely tell whether a stored host is still
  // referenced. Leave the profile intact and let the workspace open.
  if (stores.some((store) => !store.persist.hasHydrated()) || hadNativeStoreReadFailure([
    "terminal-workspace-hosts", "terminal-workspace-identities", "terminal-workspace-keys",
    "terminal-workspace-known-hosts", "terminal-workspace-snippets",
  ])) return;

  if (!demoWorkspace) {
    const hosts = useHostsStore.getState().hosts;
    const identities = useIdentitiesStore.getState().identities;
    const keys = useKeysStore.getState().keys;
    const sessions = useSessionsStore.getState();
    const protectedHostIds = new Set([
      ...Object.values(sessions.panes).filter((pane) => pane.transport === "ssh" && pane.reconnectOnRestore)
        .map((pane) => pane.hostId),
      ...sessions.commandHistory.filter((entry) => entry.transport === "ssh").map((entry) => entry.hostId),
      ...useSnippetsStore.getState().snippets.flatMap((snippet) => snippet.targetHostIds ?? []),
    ]);
    // The removed demo pins never count as evidence. A saved genuine approval
    // also protects a host whose last real SSH tab is already closed.
    const trustedHosts = useKnownHostsStore.getState().knownHosts;
    for (const host of hosts) {
      if (host.protocol === "ssh" && trustedHosts.some(
        (trusted) => trusted.port === host.port && trusted.hostname.toLowerCase() === host.hostname.toLowerCase()
      )) {
        protectedHostIds.add(host.id);
      }
    }
    const cleaned = reconcileLegacyDemoInventory(hosts, identities, keys, protectedHostIds);

    // A saved demo pane cannot be resumed against a live host, even if the
    // host itself is a real entry that we kept.
    const removedPaneIds = new Set(Object.values(sessions.panes)
      .filter((pane) => pane.transport === "mock" || cleaned.removedHostIds.has(pane.hostId))
      .map((pane) => pane.id));
    if (removedPaneIds.size > 0) {
      let remaining = sessions;
      for (const tab of sessions.tabs) {
        for (const paneId of tab.paneIds) {
          if (removedPaneIds.has(paneId)) {
            remaining = { ...remaining, ...removeSessionPane(remaining, tab.id, paneId) };
          }
        }
      }
      const retainedById = new Map(cleaned.hosts.map((host) => [host.id, host]));
      const tabs = remaining.tabs.map((tab) => {
        if (!cleaned.removedHostIds.has(tab.hostId)) return tab;
        const activePane = remaining.panes[tab.activePaneId];
        const host = activePane && retainedById.get(activePane.hostId);
        return host ? { ...tab, hostId: host.id, title: host.label } : tab;
      });
      useSessionsStore.setState({ tabs, panes: remaining.panes, activeTabId: remaining.activeTabId });
    }

    const commandHistory = sessions.commandHistory.filter((entry) => entry.transport !== "mock");
    if (commandHistory.length !== sessions.commandHistory.length) useSessionsStore.setState({ commandHistory });
    // Finish writing the cleanup before identity backfill writes either
    // inventory again. Native storage saves each store's whole state.
    if (cleaned.removedHostIds.size > 0) await useHostsStore.setState({ hosts: cleaned.hosts });

    if (cleaned.identities.length !== identities.length) {
      await useIdentitiesStore.setState({ identities: cleaned.identities });
    }
    if (cleaned.keys.length !== keys.length) {
      await useKeysStore.setState({ keys: cleaned.keys });
    }
  }

  await useIdentitiesStore.getState().ensureMigrated();
}
