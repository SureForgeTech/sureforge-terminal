import { sampleHosts } from "../types/host";
import type { HostRecord } from "../types/host";
import type { IdentityRecord } from "../types/identity";
import type { KeyRecord } from "../types/key";
import type { KnownHostRecord } from "../types/known-host";
import type { SnippetRecord } from "../types/snippet";
import { useConnectionSecretPromptStore } from "../store/connection-secret-prompt-store";
import { useConnectionSecretsStore, getHostConnectionSecrets, forgetCachedConnectionSecrets } from "../store/connection-secrets-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyImportedLocalConfigBundle,
  buildLocalConfigBundle,
  inspectImportedLocalConfigBundle,
  type LocalConfigBundle,
} from "./local-config";
import { useAppStore } from "../store/app-store";
import { useHostsStore } from "../store/hosts-store";
import { useIdentitiesStore } from "../store/identities-store";
import { useKeysStore } from "../store/keys-store";
import { useKnownHostsStore } from "../store/known-hosts-store";
import { useSessionsStore } from "../store/sessions-store";
import { useSnippetsStore } from "../store/snippets-store";
import { useTransfersStore } from "../store/transfers-store";
import {
  useVaultSyncStore,
  VAULT_TOMBSTONE_RETENTION_DAYS,
  type VaultDeletionMap,
} from "../store/vault-sync-store";

const baseHostState = useHostsStore.getState();
const baseKeyState = useKeysStore.getState();
const baseSnippetState = useSnippetsStore.getState();
const baseKnownHostState = useKnownHostsStore.getState();
const baseSessionState = useSessionsStore.getState();
const baseTransferState = useTransfersStore.getState();
const baseAppState = useAppStore.getState();
const baseVaultSyncState = useVaultSyncStore.getState();
const baseIdentitiesState = useIdentitiesStore.getState();

// Tombstone retention and the exported bundle timestamp are measured against
// the wall clock, so freeze time to a fixed instant just after the fixtures.
// Without this the "host-live" fixtures age past VAULT_TOMBSTONE_RETENTION_DAYS
// once real "now" advances ~90 days past their dates, and the assertions rot.
// See #162.
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-04-05T00:00:00.000Z"));
});

afterEach(() => {
  forgetCachedConnectionSecrets();
  useAppStore.setState(baseAppState);
  useHostsStore.setState(baseHostState);
  useKeysStore.setState(baseKeyState);
  useSnippetsStore.setState(baseSnippetState);
  useKnownHostsStore.setState(baseKnownHostState);
  useSessionsStore.setState(baseSessionState);
  useTransfersStore.setState(baseTransferState);
  useVaultSyncStore.setState(baseVaultSyncState);
  useIdentitiesStore.setState(baseIdentitiesState);
  vi.useRealTimers();
});

describe("local config", () => {
  it("forgets cached credentials when an import reuses a host ID for a different endpoint", async () => {
    useHostsStore.setState({ hosts: [...sampleHosts] });
    const bundle = buildLocalConfigBundle();
    const host = bundle.hosts[0];
    expect(host).toBeDefined();
    useConnectionSecretsStore.getState().setHostSecrets(host.id, { password: "old-password", passphrase: "" });
    const approval = useConnectionSecretPromptStore.getState().openPrompt({
      hostId: host.id, hostLabel: host.label, hostname: host.hostname, username: host.username,
      actionLabel: "Connect", needsPassword: true, needsPassphrase: false,
    });
    host.hostname = "replacement.invalid";
    applyImportedLocalConfigBundle(bundle);
    expect(getHostConnectionSecrets(host.id).password).toBe("");
    expect(await approval).toBe(false);
    expect(useConnectionSecretPromptStore.getState().pendingRequest).toBeUndefined();
  });

  it("exports the current durable config bundle", () => {
    const staleDeletedAt = new Date(
      Date.now() - (VAULT_TOMBSTONE_RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000
    ).toISOString();
    useVaultSyncStore.getState().replaceDeletions({
      hosts: [
        { id: "host-stale", deletedAt: staleDeletedAt },
        { id: "host-live", deletedAt: "2026-03-29T10:30:00.000Z" },
      ],
      keys: [],
      snippets: [],
      knownHosts: [],
      identities: [],
    });

    useHostsStore.setState({
      ...baseHostState,
      hosts: [
        {
          id: "host-a",
          label: "Host A",
          protocol: "ssh",
          hostname: "127.0.0.1",
          username: "deffenda",
          port: 22,
          authMethod: "privateKey",
          privateKeyPath: "/tmp/id_a",
          group: "Fixtures",
          tags: ["a"],
          note: "Fixture host",
          favorite: false,
          keyLabel: "Fixture Key",
          hostKeyPolicy: "allowUnknown",
          agentForwarding: false,
          environment: {},
          sftpRoot: "/tmp",
          snippetCount: 0,
          forwardingCount: 0,
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T10:00:00.000Z",
        },
      ],
    });

    const bundle = buildLocalConfigBundle();
    expect(bundle.app).toBe("terminal-workspace");
    expect(bundle.version).toBe(6);
    expect(bundle.vault.schema).toBe("local-first-vault");
    expect(bundle.vault.vaultId).toBe(baseAppState.vaultId);
    expect(bundle.vault.sourceDeviceId).toBe(baseAppState.deviceId);
    expect(bundle.vault.snapshotId).toBeTruthy();
    expect(bundle.vault.baseSnapshotId).toBeNull();
    expect(bundle.deletions).toEqual({
      hosts: [{ id: "host-live", deletedAt: "2026-03-29T10:30:00.000Z" }],
      keys: [],
      snippets: [],
      knownHosts: [],
      identities: [],
    });
    expect(bundle.hosts).toHaveLength(1);
    expect(bundle.hosts[0]?.id).toBe("host-a");
  });

  it("classifies sync lineage before import", () => {
    useAppStore.getState().setVaultId("vault-current");
    useAppStore.getState().setLastAppliedSnapshotId("snapshot-current");

    const analysis = inspectImportedLocalConfigBundle({
      app: "TermSnip",
      version: 2,
      exportedAt: "2026-03-29T10:00:00.000Z",
      vault: {
        schema: "local-first-vault",
        vaultId: "vault-current",
        sourceDeviceId: "device-remote",
        snapshotId: "snapshot-next",
        baseSnapshotId: "snapshot-current",
      },
      hosts: [],
      keys: [],
      snippets: [],
      knownHosts: [],
    });

    expect(analysis.strategy).toBe("fast_forward");
    expect(analysis.currentSnapshotId).toBe("snapshot-current");
    expect(analysis.importedSnapshotId).toBe("snapshot-next");
    expect(analysis.importedBaseSnapshotId).toBe("snapshot-current");
    expect(analysis.mergePlan).toMatchObject({
      applicable: true,
      hasConflicts: false,
    });
  });

  it("imports durable config and clears stale sessions", () => {
    useSessionsStore.setState({
      ...baseSessionState,
      activeTabId: "stale-tab",
      tabs: [
        {
          id: "stale-tab",
          title: "Stale",
          hostId: "stale-host",
          paneIds: ["stale-pane"],
          activePaneId: "stale-pane",
          splitDirection: "vertical",
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T10:00:00.000Z",
        },
      ],
      panes: {
        "stale-pane": {
          id: "stale-pane",
          hostId: "stale-host",
          title: "Stale",
          connectionState: "connected",
          transport: "ssh",
          queuedCommands: [],
          reconnectOnRestore: true,
          persistOutputPreview: true,
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T10:00:00.000Z",
        },
      },
    });

    const bundle: LocalConfigBundle = {
      app: "terminal-workspace",
      version: 6,
      identities: [],
      exportedAt: "2026-03-29T10:00:00.000Z",
      vault: {
        schema: "local-first-vault",
        vaultId: "vault-imported",
        sourceDeviceId: "device-remote",
        snapshotId: "snapshot-1",
        baseSnapshotId: "snapshot-root",
      },
      deletions: {
        hosts: [],
        keys: [],
        snippets: [],
        knownHosts: [],
        identities: [],
      },
      hosts: [
        {
          id: "host-b",
          label: "Host B",
          protocol: "ssh",
          hostname: "127.0.0.1",
          username: "deffenda",
          port: 2222,
          authMethod: "privateKey",
          privateKeyPath: "/tmp/id_b",
          group: "Imported",
          tags: ["imported"],
          note: "Imported host",
          favorite: true,
          keyLabel: "Imported Key",
          hostKeyPolicy: "allowUnknown",
          agentForwarding: true,
          environment: {
            APP_ENV: "imported",
          },
          sftpRoot: "/tmp",
          snippetCount: 0,
          forwardingCount: 0,
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T10:00:00.000Z",
          lastConnectedAt: "2026-03-29T10:00:00.000Z",
        },
      ],
      keys: [
        {
          id: "key-b",
          label: "Imported Key",
          algorithm: "ED25519",
          bits: 256,
          fingerprint: "SHA256:test",
          comment: "imported@test",
          privateKeyPath: "/tmp/id_b",
          publicKeyPath: "/tmp/id_b.pub",
          source: "imported",
          hasPassphrase: false,
          assignedHostIds: ["host-b", "missing-host"],
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T10:00:00.000Z",
        },
      ],
      snippets: [
        {
          id: "snippet-b",
          title: "Imported Snippet",
          description: "Imported",
          command: "echo imported",
          tags: ["imported"],
          targetHostIds: ["host-b", "missing-host"],
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T10:00:00.000Z",
        },
      ],
      knownHosts: [
        {
          id: "127.0.0.1:2222:ssh-ed25519",
          hostname: "127.0.0.1",
          port: 2222,
          algorithm: "ssh-ed25519",
          publicKey: "AAAAB3Nza...",
          fingerprint: "SHA256:test",
          trustedAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T10:00:00.000Z",
        },
      ],
    };

    const summary = applyImportedLocalConfigBundle(bundle);

    expect(summary).toEqual({
      hostCount: 1,
      keyCount: 1,
      snippetCount: 1,
      knownHostCount: 1,
      identityCount: 0,
      importStrategy: "adopt_vault",
      mode: "replace",
      conflictResolution: null,
      mergePlan: null,
      snapshotId: "snapshot-1",
      vaultId: "vault-imported",
    });
    expect(useHostsStore.getState().hosts[0]?.id).toBe("host-b");
    expect(useKeysStore.getState().keys[0]?.assignedHostIds).toEqual(["host-b"]);
    expect(useSnippetsStore.getState().snippets[0]?.targetHostIds).toEqual(["host-b"]);
    expect(useSessionsStore.getState().tabs).toEqual([]);
    expect(useSessionsStore.getState().activeTabId).toBeUndefined();
    expect(useTransfersStore.getState().activeHostId).toBe("host-b");
    expect(useAppStore.getState().vaultId).toBe("vault-imported");
    expect(useAppStore.getState().deviceId).toBe(baseAppState.deviceId);
    expect(useAppStore.getState().lastAppliedSnapshotId).toBe("snapshot-1");
  });

  it("merges non-conflicting local and imported records for the same vault", () => {
    useAppStore.getState().setVaultId("vault-current");
    useAppStore.getState().setLastAppliedSnapshotId("snapshot-current");
    useHostsStore.setState({
      ...baseHostState,
      hosts: [
        {
          id: "host-local",
          label: "Local Host",
          protocol: "ssh",
          hostname: "10.0.0.1",
          username: "ops",
          port: 22,
          authMethod: "privateKey",
          privateKeyPath: "/tmp/id_local",
          group: "Local",
          tags: ["local"],
          note: "Local only",
          favorite: false,
          keyLabel: "Local Key",
          hostKeyPolicy: "allowUnknown",
          agentForwarding: false,
          environment: {},
          sftpRoot: "/srv",
          snippetCount: 0,
          forwardingCount: 0,
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T10:00:00.000Z",
        },
      ],
    });

    const bundle: LocalConfigBundle = {
      app: "terminal-workspace",
      version: 6,
      identities: [],
      exportedAt: "2026-03-29T11:00:00.000Z",
      vault: {
        schema: "local-first-vault",
        vaultId: "vault-current",
        sourceDeviceId: "device-remote",
        snapshotId: "snapshot-next",
        baseSnapshotId: "snapshot-current",
      },
      deletions: {
        hosts: [],
        keys: [],
        snippets: [],
        knownHosts: [],
        identities: [],
      },
      hosts: [
        {
          id: "host-remote",
          label: "Remote Host",
          protocol: "ssh",
          hostname: "10.0.0.2",
          username: "deploy",
          port: 22,
          authMethod: "privateKey",
          privateKeyPath: "/tmp/id_remote",
          group: "Remote",
          tags: ["remote"],
          note: "Imported",
          favorite: true,
          keyLabel: "Remote Key",
          hostKeyPolicy: "allowUnknown",
          agentForwarding: true,
          environment: {
            APP_ENV: "staging",
          },
          sftpRoot: "/var/www",
          snippetCount: 0,
          forwardingCount: 0,
          createdAt: "2026-03-29T11:00:00.000Z",
          updatedAt: "2026-03-29T11:00:00.000Z",
        },
      ],
      keys: [],
      snippets: [],
      knownHosts: [],
    };

    const summary = applyImportedLocalConfigBundle(bundle, { mode: "merge" });

    expect(summary).toMatchObject({
      hostCount: 2,
      importStrategy: "fast_forward",
      mode: "merge",
      snapshotId: "snapshot-next",
    });
    expect(summary.mergePlan?.hosts).toEqual({
      added: 1,
      updated: 0,
      removed: 0,
      retainedLocal: 1,
      unchanged: 0,
      conflicts: 0,
      conflictingIds: [],
    });
    expect(useHostsStore.getState().hosts.map((host) => host.id)).toEqual([
      "host-remote",
      "host-local",
    ]);
    expect(useAppStore.getState().lastAppliedSnapshotId).toBe("snapshot-next");
  });

  it("keeps a locally deleted record deleted when a merge bundle still carries it", () => {
    useAppStore.getState().setVaultId("vault-current");
    useAppStore.getState().setLastAppliedSnapshotId("snapshot-current");
    // The host was deleted on this device after the bundle's copy was last
    // edited, leaving a local tombstone the merge must honor.
    useHostsStore.setState({ ...baseHostState, hosts: [] });
    useVaultSyncStore.getState().markDeleted("hosts", "host-x", "2026-03-29T12:00:00.000Z");

    const bundle: LocalConfigBundle = {
      app: "terminal-workspace",
      version: 6,
      identities: [],
      exportedAt: "2026-03-29T13:00:00.000Z",
      vault: {
        schema: "local-first-vault",
        vaultId: "vault-current",
        sourceDeviceId: "device-remote",
        snapshotId: "snapshot-next",
        baseSnapshotId: "snapshot-current",
      },
      deletions: {
        hosts: [],
        keys: [],
        snippets: [],
        knownHosts: [],
        identities: [],
      },
      hosts: [
        {
          id: "host-x",
          label: "Deleted locally",
          protocol: "ssh",
          hostname: "10.0.0.10",
          username: "ops",
          port: 22,
          authMethod: "privateKey",
          privateKeyPath: "/tmp/id_x",
          group: "Ops",
          tags: [],
          note: "",
          favorite: false,
          keyLabel: "Key X",
          hostKeyPolicy: "allowUnknown",
          agentForwarding: false,
          environment: {},
          sftpRoot: "/srv",
          snippetCount: 0,
          forwardingCount: 0,
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T10:30:00.000Z", // older than the local tombstone
        },
      ],
      keys: [],
      snippets: [],
      knownHosts: [],
    };

    const summary = applyImportedLocalConfigBundle(bundle, { mode: "merge" });

    expect(useHostsStore.getState().hosts).toEqual([]);
    // The tombstone survives so the deletion keeps propagating.
    expect(useVaultSyncStore.getState().deletions.hosts.map((entry) => entry.id)).toContain("host-x");
    expect(summary.hostCount).toBe(0);
    // The store already holds no record for host-x, so nothing is removed:
    // the tombstone only keeps the bundle's copy from coming back.
    expect(summary.mergePlan?.hosts).toMatchObject({ added: 0, removed: 0, unchanged: 1 });
  });

  it("resurrects a locally deleted record when the imported copy is newer than the deletion", () => {
    useAppStore.getState().setVaultId("vault-current");
    useAppStore.getState().setLastAppliedSnapshotId("snapshot-current");
    useHostsStore.setState({ ...baseHostState, hosts: [] });
    useVaultSyncStore.getState().markDeleted("hosts", "host-x", "2026-03-29T12:00:00.000Z");

    const bundle: LocalConfigBundle = {
      app: "terminal-workspace",
      version: 6,
      identities: [],
      exportedAt: "2026-03-29T13:00:00.000Z",
      vault: {
        schema: "local-first-vault",
        vaultId: "vault-current",
        sourceDeviceId: "device-remote",
        snapshotId: "snapshot-next",
        baseSnapshotId: "snapshot-current",
      },
      deletions: {
        hosts: [],
        keys: [],
        snippets: [],
        knownHosts: [],
        identities: [],
      },
      hosts: [
        {
          id: "host-x",
          label: "Edited remotely after deletion",
          protocol: "ssh",
          hostname: "10.0.0.10",
          username: "ops",
          port: 22,
          authMethod: "privateKey",
          privateKeyPath: "/tmp/id_x",
          group: "Ops",
          tags: [],
          note: "",
          favorite: false,
          keyLabel: "Key X",
          hostKeyPolicy: "allowUnknown",
          agentForwarding: false,
          environment: {},
          sftpRoot: "/srv",
          snippetCount: 0,
          forwardingCount: 0,
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T12:30:00.000Z", // newer than the local tombstone
        },
      ],
      keys: [],
      snippets: [],
      knownHosts: [],
    };

    const summary = applyImportedLocalConfigBundle(bundle, { mode: "merge" });

    expect(useHostsStore.getState().hosts.map((host) => host.id)).toEqual(["host-x"]);
    expect(summary.hostCount).toBe(1);
    expect(summary.mergePlan?.hosts).toMatchObject({ added: 0, updated: 1 });
  });

  it("allows same-vault merge conflicts to resolve toward local or imported records", () => {
    useAppStore.getState().setVaultId("vault-current");
    useAppStore.getState().setLastAppliedSnapshotId("snapshot-current");
    useHostsStore.setState({
      ...baseHostState,
      hosts: [
        {
          id: "host-shared",
          label: "Local Label",
          protocol: "ssh",
          hostname: "10.0.0.10",
          username: "ops",
          port: 22,
          authMethod: "privateKey",
          privateKeyPath: "/tmp/id_local",
          group: "Ops",
          tags: ["local"],
          note: "Local note",
          favorite: false,
          keyLabel: "Local Key",
          hostKeyPolicy: "allowUnknown",
          agentForwarding: false,
          environment: {},
          sftpRoot: "/srv",
          snippetCount: 0,
          forwardingCount: 0,
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T11:00:00.000Z",
        },
      ],
    });

    const bundle: LocalConfigBundle = {
      app: "terminal-workspace",
      version: 6,
      identities: [],
      exportedAt: "2026-03-29T11:30:00.000Z",
      vault: {
        schema: "local-first-vault",
        vaultId: "vault-current",
        sourceDeviceId: "device-remote",
        snapshotId: "snapshot-next",
        baseSnapshotId: "snapshot-current",
      },
      deletions: {
        hosts: [],
        keys: [],
        snippets: [],
        knownHosts: [],
        identities: [],
      },
      hosts: [
        {
          id: "host-shared",
          label: "Imported Label",
          protocol: "ssh",
          hostname: "10.0.0.10",
          username: "ops",
          port: 22,
          authMethod: "privateKey",
          privateKeyPath: "/tmp/id_remote",
          group: "Ops",
          tags: ["remote"],
          note: "Imported note",
          favorite: true,
          keyLabel: "Imported Key",
          hostKeyPolicy: "allowUnknown",
          agentForwarding: true,
          environment: {},
          sftpRoot: "/srv",
          snippetCount: 0,
          forwardingCount: 0,
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T11:00:00.000Z",
        },
      ],
      keys: [],
      snippets: [],
      knownHosts: [],
    };

    const analysis = inspectImportedLocalConfigBundle(bundle);
    expect(analysis.mergePlan?.hosts.conflicts).toBe(1);
    expect(analysis.mergePlan?.hosts.conflictingIds).toEqual(["host-shared"]);

    const keepLocalSummary = applyImportedLocalConfigBundle(bundle, {
      mode: "merge",
      conflictResolution: "keep-local",
    });
    expect(keepLocalSummary.conflictResolution).toBe("keep-local");
    expect(useHostsStore.getState().hosts[0]?.label).toBe("Local Label");

    useAppStore.setState(baseAppState);
    useHostsStore.setState({
      ...baseHostState,
      hosts: [
        {
          id: "host-shared",
          label: "Local Label",
          protocol: "ssh",
          hostname: "10.0.0.10",
          username: "ops",
          port: 22,
          authMethod: "privateKey",
          privateKeyPath: "/tmp/id_local",
          group: "Ops",
          tags: ["local"],
          note: "Local note",
          favorite: false,
          keyLabel: "Local Key",
          hostKeyPolicy: "allowUnknown",
          agentForwarding: false,
          environment: {},
          sftpRoot: "/srv",
          snippetCount: 0,
          forwardingCount: 0,
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T11:00:00.000Z",
        },
      ],
    });
    useAppStore.getState().setVaultId("vault-current");
    useAppStore.getState().setLastAppliedSnapshotId("snapshot-current");

    const preferImportedSummary = applyImportedLocalConfigBundle(bundle, {
      mode: "merge",
      conflictResolution: "prefer-imported",
    });
    expect(preferImportedSummary.conflictResolution).toBe("prefer-imported");
    expect(useHostsStore.getState().hosts[0]?.label).toBe("Imported Label");
  });

  it("removes records when imported tombstones supersede local updates", () => {
    useAppStore.getState().setVaultId("vault-current");
    useAppStore.getState().setLastAppliedSnapshotId("snapshot-current");
    useHostsStore.setState({
      ...baseHostState,
      hosts: [
        {
          id: "host-remove",
          label: "Remove Me",
          protocol: "ssh",
          hostname: "10.0.0.99",
          username: "ops",
          port: 22,
          authMethod: "privateKey",
          privateKeyPath: "/tmp/id_remove",
          group: "Ops",
          tags: ["remove"],
          note: "Local record",
          favorite: false,
          keyLabel: "Remove Key",
          hostKeyPolicy: "allowUnknown",
          agentForwarding: false,
          environment: {},
          sftpRoot: "/srv",
          snippetCount: 0,
          forwardingCount: 0,
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T10:30:00.000Z",
        },
      ],
    });

    const bundle: LocalConfigBundle = {
      app: "terminal-workspace",
      version: 6,
      identities: [],
      exportedAt: "2026-03-29T11:30:00.000Z",
      vault: {
        schema: "local-first-vault",
        vaultId: "vault-current",
        sourceDeviceId: "device-remote",
        snapshotId: "snapshot-next",
        baseSnapshotId: "snapshot-current",
      },
      deletions: {
        hosts: [{ id: "host-remove", deletedAt: "2026-03-29T11:00:00.000Z" }],
        keys: [],
        snippets: [],
        knownHosts: [],
        identities: [],
      },
      hosts: [],
      keys: [],
      snippets: [],
      knownHosts: [],
    };

    const analysis = inspectImportedLocalConfigBundle(bundle);
    expect(analysis.mergePlan?.hosts.removed).toBe(1);

    const summary = applyImportedLocalConfigBundle(bundle, { mode: "merge" });
    expect(summary.hostCount).toBe(0);
    expect(useHostsStore.getState().hosts).toEqual([]);
    expect(useVaultSyncStore.getState().deletions.hosts).toEqual([
      { id: "host-remove", deletedAt: "2026-03-29T11:00:00.000Z" },
    ]);
  });

  // M13 (#95): reusable identities travel in the v4 bundle so a
  // cross-machine export → import preserves user-edited identities and
  // the host↔identity bindings.
  it("exports identities in the v4 bundle and round-trips them on import, preserving host bindings", () => {
    useIdentitiesStore.setState({
      ...baseIdentitiesState,
      identities: [
        {
          id: "id-deploy",
          label: "Deploy Shared Key",
          username: "deploy",
          authMethod: "privateKey",
          privateKeyPath: "/tmp/id_deploy",
          hasPassphrase: false,
          comment: "edited label survives export",
          source: "imported",
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T10:00:00.000Z",
        },
      ],
    });
    useHostsStore.setState({
      ...baseHostState,
      hosts: [
        {
          id: "host-bound",
          label: "Bound Host",
          protocol: "ssh",
          hostname: "10.0.0.5",
          username: "deploy",
          port: 22,
          authMethod: "privateKey",
          privateKeyPath: "/tmp/id_deploy",
          group: "Fixtures",
          tags: [],
          note: "",
          favorite: false,
          keyLabel: "Deploy Shared Key",
          hostKeyPolicy: "allowUnknown",
          agentForwarding: false,
          environment: {},
          sftpRoot: "/tmp",
          snippetCount: 0,
          forwardingCount: 0,
          identityId: "id-deploy",
          createdAt: "2026-03-29T10:00:00.000Z",
          updatedAt: "2026-03-29T10:00:00.000Z",
        },
      ],
    });

    const bundle = buildLocalConfigBundle();
    expect(bundle.version).toBe(6);
    expect(bundle.identities).toHaveLength(1);
    expect(bundle.identities[0]?.id).toBe("id-deploy");
    expect(bundle.identities[0]?.comment).toBe("edited label survives export");

    // Simulate a fresh machine: wipe identities + hosts, then import.
    useIdentitiesStore.setState({ ...baseIdentitiesState, identities: [] });
    useHostsStore.setState({ ...baseHostState, hosts: [] });

    const summary = applyImportedLocalConfigBundle(bundle);
    expect(summary.identityCount).toBe(1);

    const importedIdentities = useIdentitiesStore.getState().identities;
    expect(importedIdentities).toHaveLength(1);
    expect(importedIdentities[0]?.id).toBe("id-deploy");
    expect(importedIdentities[0]?.comment).toBe("edited label survives export");

    const importedHost = useHostsStore.getState().hosts.find((host) => host.id === "host-bound");
    expect(importedHost?.identityId).toBe("id-deploy");
  });

  it("imports a legacy v3 bundle (no identities field) cleanly, treating identities as empty", () => {
    // A v3 bundle predates the identities collection. inspect + apply must
    // not throw, and identityCount must be 0.
    const v3Bundle = {
      app: "TermSnip",
      version: 3,
      exportedAt: "2026-03-29T10:00:00.000Z",
      vault: {
        schema: "local-first-vault",
        vaultId: "vault-legacy",
        sourceDeviceId: "device-old",
        snapshotId: "snapshot-legacy",
        baseSnapshotId: null,
      },
      hosts: [],
      keys: [],
      snippets: [],
      knownHosts: [],
      deletions: {
        hosts: [],
        keys: [],
        snippets: [],
        knownHosts: [],
        identities: [],
      },
    };

    const analysis = inspectImportedLocalConfigBundle(v3Bundle);
    expect(analysis.identityCount).toBe(0);

    expect(() => applyImportedLocalConfigBundle(v3Bundle)).not.toThrow();
    expect(useIdentitiesStore.getState().identities).toEqual([]);
  });

  it("#115: imports a legacy v4 'TermSnip' bundle, migrating the app field forward", () => {
    // The pre-rename export used app: "TermSnip", version: 4. After the
    // rename to app: "term-snip", version 5, that legacy bundle must
    // still inspect + apply without error.
    const legacyV4Bundle = {
      app: "TermSnip",
      version: 4,
      exportedAt: "2026-03-29T10:00:00.000Z",
      vault: {
        schema: "local-first-vault",
        vaultId: "vault-legacy-v4",
        sourceDeviceId: "device-old",
        snapshotId: "snapshot-legacy-v4",
        baseSnapshotId: null,
      },
      hosts: [],
      keys: [],
      snippets: [],
      knownHosts: [],
      identities: [],
      deletions: { hosts: [], keys: [], snippets: [], knownHosts: [], identities: [] },
    };

    expect(() => inspectImportedLocalConfigBundle(legacyV4Bundle)).not.toThrow();
    expect(() => applyImportedLocalConfigBundle(legacyV4Bundle)).not.toThrow();
  });

  it("#451: imports a legacy v5 'term-snip' bundle, migrating the app field forward", () => {
    // The pre-rename export used app: "term-snip", version: 5. After the
    // rename to app: "terminal-workspace", version 6, that legacy bundle
    // must still inspect + apply without error.
    const legacyV5Bundle = {
      app: "term-snip",
      version: 5,
      exportedAt: "2026-03-29T10:00:00.000Z",
      vault: {
        schema: "local-first-vault",
        vaultId: "vault-legacy-v5",
        sourceDeviceId: "device-old",
        snapshotId: "snapshot-legacy-v5",
        baseSnapshotId: null,
      },
      hosts: [],
      keys: [],
      snippets: [],
      knownHosts: [],
      identities: [],
      deletions: { hosts: [], keys: [], snippets: [], knownHosts: [], identities: [] },
    };

    expect(() => inspectImportedLocalConfigBundle(legacyV5Bundle)).not.toThrow();
    expect(() => applyImportedLocalConfigBundle(legacyV5Bundle)).not.toThrow();
  });

  it("#451: rejects a bundle whose app identifier or version is unknown", () => {
    expect(() =>
      inspectImportedLocalConfigBundle({
        app: "some-other-app",
        version: 6,
        exportedAt: "2026-03-29T10:00:00.000Z",
        hosts: [],
        keys: [],
        snippets: [],
        knownHosts: [],
      })
    ).toThrow("Config import failed: unsupported config version.");

    expect(() =>
      inspectImportedLocalConfigBundle({
        app: "terminal-workspace",
        version: 7,
        exportedAt: "2026-03-29T10:00:00.000Z",
        hosts: [],
        keys: [],
        snippets: [],
        knownHosts: [],
      })
    ).toThrow("Config import failed: unsupported config version.");
  });

  // #793 independent-review P0: a merge import must weigh the local record,
  // the imported copy and the tombstone together. The newest write wins; a
  // tie at the top, or a missing timestamp anywhere, is a conflict — never
  // a silent deletion of a record that may be newer than both rivals.
  describe("merge tombstone contests", () => {
    type MergeStamp = "older" | "same" | "newer" | "missing";
    type MergeWinner = "local" | "imported" | "removed" | "conflict";
    type MergeCollectionKind = "hosts" | "keys" | "snippets" | "knownHosts" | "identities";

    const RECORD_ID = "rec-contested";
    const LOCAL_MARKER = "local-copy";
    const IMPORTED_MARKER = "imported-copy";
    const STAMPS: MergeStamp[] = ["older", "same", "newer", "missing"];
    const STAMP_TIMES: Record<Exclude<MergeStamp, "missing">, string> = {
      older: "2026-03-29T11:00:00.000Z",
      same: "2026-03-29T12:00:00.000Z",
      newer: "2026-03-29T13:00:00.000Z",
    };
    const stampOf = (stamp: MergeStamp) => (stamp === "missing" ? "" : STAMP_TIMES[stamp]);

    // Spec oracle, written straight from the rule: the newest present
    // timestamp wins; a tie at the top, or a missing timestamp anywhere,
    // is a conflict (which "keep-local" resolves to the local copy).
    function expectedWinner(local: MergeStamp, imported: MergeStamp, deletion: MergeStamp): MergeWinner {
      if (local === "missing" || imported === "missing" || deletion === "missing") {
        return "conflict";
      }
      const times = [
        Date.parse(STAMP_TIMES[local]),
        Date.parse(STAMP_TIMES[imported]),
        Date.parse(STAMP_TIMES[deletion]),
      ];
      const newest = Math.max(...times);
      if (times.filter((time) => time === newest).length !== 1) {
        return "conflict";
      }
      if (times[2] === newest) {
        return "removed";
      }
      return times[1] === newest ? "imported" : "local";
    }

    const makeHost = (marker: string, updatedAt: string): HostRecord => ({
      id: RECORD_ID,
      label: marker,
      protocol: "ssh",
      hostname: "10.0.0.10",
      username: "ops",
      port: 22,
      authMethod: "privateKey",
      privateKeyPath: "/tmp/id_fixture",
      group: "Ops",
      tags: [],
      note: "",
      favorite: false,
      keyLabel: "Fixture Key",
      hostKeyPolicy: "allowUnknown",
      agentForwarding: false,
      environment: {},
      sftpRoot: "/srv",
      snippetCount: 0,
      forwardingCount: 0,
      createdAt: "2026-03-29T10:00:00.000Z",
      updatedAt,
    });

    const makeKey = (marker: string, updatedAt: string): KeyRecord => ({
      id: RECORD_ID,
      label: marker,
      algorithm: "ED25519",
      bits: 256,
      fingerprint: "SHA256:fixture",
      comment: "",
      privateKeyPath: "/tmp/id_fixture",
      source: "imported",
      hasPassphrase: false,
      assignedHostIds: [],
      createdAt: "2026-03-29T10:00:00.000Z",
      updatedAt,
    });

    const makeSnippet = (marker: string, updatedAt: string): SnippetRecord => ({
      id: RECORD_ID,
      title: marker,
      description: "",
      command: "uptime",
      tags: [],
      targetHostIds: [],
      createdAt: "2026-03-29T10:00:00.000Z",
      updatedAt,
    });

    const makeKnownHost = (marker: string, updatedAt: string): KnownHostRecord => ({
      id: RECORD_ID,
      hostname: "10.0.0.20",
      port: 22,
      algorithm: "ssh-ed25519",
      publicKey: marker,
      fingerprint: "SHA256:fixture",
      trustedAt: "2026-03-29T10:00:00.000Z",
      updatedAt,
    });

    const makeIdentity = (marker: string, updatedAt: string): IdentityRecord => ({
      id: RECORD_ID,
      label: marker,
      username: "ops",
      authMethod: "privateKey",
      privateKeyPath: "/tmp/id_fixture",
      hasPassphrase: false,
      comment: "",
      source: "imported",
      createdAt: "2026-03-29T10:00:00.000Z",
      updatedAt,
    });

    const makers = {
      hosts: makeHost,
      keys: makeKey,
      snippets: makeSnippet,
      knownHosts: makeKnownHost,
      identities: makeIdentity,
    } as const;

    function setLocalRecord(kind: MergeCollectionKind, record: { id: string; updatedAt: string }) {
      switch (kind) {
        case "hosts":
          useHostsStore.setState({ ...baseHostState, hosts: [record as HostRecord] });
          break;
        case "keys":
          useKeysStore.setState({ ...baseKeyState, keys: [record as KeyRecord] });
          break;
        case "snippets":
          useSnippetsStore.setState({ ...baseSnippetState, snippets: [record as SnippetRecord] });
          break;
        case "knownHosts":
          useKnownHostsStore.setState({ ...baseKnownHostState, knownHosts: [record as KnownHostRecord] });
          break;
        case "identities":
          useIdentitiesStore.setState({ ...baseIdentitiesState, identities: [record as IdentityRecord] });
          break;
      }
    }

    function readRecord(kind: MergeCollectionKind) {
      switch (kind) {
        case "hosts":
          return useHostsStore.getState().hosts.find((record) => record.id === RECORD_ID);
        case "keys":
          return useKeysStore.getState().keys.find((record) => record.id === RECORD_ID);
        case "snippets":
          return useSnippetsStore.getState().snippets.find((record) => record.id === RECORD_ID);
        case "knownHosts":
          return useKnownHostsStore.getState().knownHosts.find((record) => record.id === RECORD_ID);
        case "identities":
          return useIdentitiesStore.getState().identities.find((record) => record.id === RECORD_ID);
      }
    }

    function markerOf(record: unknown): string | null {
      const fields = record as { label?: unknown; title?: unknown; publicKey?: unknown };
      if (typeof fields.label === "string") {
        return fields.label;
      }
      if (typeof fields.title === "string") {
        return fields.title;
      }
      return typeof fields.publicKey === "string" ? fields.publicKey : null;
    }

    function buildContestBundle(
      kind: MergeCollectionKind,
      record: { id: string; updatedAt: string }
    ): LocalConfigBundle {
      return {
        app: "terminal-workspace",
        version: 6,
        exportedAt: "2026-03-29T14:00:00.000Z",
        vault: {
          schema: "local-first-vault",
          vaultId: "vault-current",
          sourceDeviceId: "device-remote",
          snapshotId: "snapshot-next",
          baseSnapshotId: "snapshot-current",
        },
        deletions: { hosts: [], keys: [], snippets: [], knownHosts: [], identities: [] },
        hosts: kind === "hosts" ? [record as HostRecord] : [],
        keys: kind === "keys" ? [record as KeyRecord] : [],
        snippets: kind === "snippets" ? [record as SnippetRecord] : [],
        knownHosts: kind === "knownHosts" ? [record as KnownHostRecord] : [],
        identities: kind === "identities" ? [record as IdentityRecord] : [],
      };
    }

    // Store-action regression for the review repro: a delete in a second
    // window leaves a tombstone; a later group rename bumps the host's
    // updatedAt past both the tombstone and the pre-delete copy the bundle
    // still carries. The merge must keep the edited host.
    it("keeps a host edited after its deletion when the bundle carries an older copy", () => {
      useAppStore.getState().setVaultId("vault-current");
      useAppStore.getState().setLastAppliedSnapshotId("snapshot-current");
      useHostsStore.setState({
        ...baseHostState,
        hosts: [makeHost(LOCAL_MARKER, "2026-03-29T10:00:00.000Z")],
      });
      useVaultSyncStore.getState().markDeleted("hosts", RECORD_ID, "2026-03-29T12:00:00.000Z");
      useHostsStore.getState().renameGroup("Ops", "Prod");

      const summary = applyImportedLocalConfigBundle(
        buildContestBundle("hosts", makeHost(IMPORTED_MARKER, "2026-03-29T10:30:00.000Z")),
        { mode: "merge" }
      );

      const host = useHostsStore.getState().hosts.find((record) => record.id === RECORD_ID);
      expect(host?.group).toBe("Prod");
      expect(host?.label).toBe(LOCAL_MARKER);
      expect(summary.mergePlan?.hosts).toMatchObject({ removed: 0, updated: 0, conflicts: 0, retainedLocal: 1 });
    });

    const kinds = Object.keys(makers) as MergeCollectionKind[];
    for (const kind of kinds) {
      for (const local of STAMPS) {
        for (const imported of STAMPS) {
          for (const deletion of STAMPS) {
            const expected = expectedWinner(local, imported, deletion);
            it(`${kind}: local=${local} imported=${imported} deletion=${deletion} -> ${expected}`, () => {
              useAppStore.getState().setVaultId("vault-current");
              useAppStore.getState().setLastAppliedSnapshotId("snapshot-current");
              setLocalRecord(kind, makers[kind](LOCAL_MARKER, stampOf(local)));
              // The tombstone is injected into the raw local deletion map:
              // every store write path compacts tombstones, which drops a
              // missing deletedAt, so only raw persisted state (as an older
              // build could leave behind) can carry one into the merge.
              const deletions: VaultDeletionMap = {
                hosts: [],
                keys: [],
                snippets: [],
                knownHosts: [],
                identities: [],
              };
              deletions[kind] = [{ id: RECORD_ID, deletedAt: stampOf(deletion) }];
              useVaultSyncStore.setState({ deletions });

              const summary = applyImportedLocalConfigBundle(
                buildContestBundle(kind, makers[kind](IMPORTED_MARKER, stampOf(imported))),
                { mode: "merge", conflictResolution: "keep-local" }
              );

              const surviving = readRecord(kind);
              if (expected === "removed") {
                expect(surviving).toBeUndefined();
              } else {
                const expectedMarker = expected === "imported" ? IMPORTED_MARKER : LOCAL_MARKER;
                expect(markerOf(surviving)).toBe(expectedMarker);
              }

              const section = summary.mergePlan?.[kind];
              if (expected === "removed") {
                expect(section).toMatchObject({ removed: 1, conflicts: 0 });
              } else if (expected === "imported") {
                expect(section).toMatchObject({ updated: 1, conflicts: 0 });
              } else if (expected === "local") {
                expect(section).toMatchObject({ retainedLocal: 1, conflicts: 0 });
              } else {
                expect(section).toMatchObject({ conflicts: 1, conflictingIds: [RECORD_ID] });
              }
            });
          }
        }
      }
    }

    // Stored tombstones are read back exactly as an older build wrote them:
    // every write path compacts, rehydration does not. A date past the
    // clock-skew window is not evidence of a deletion, so it must not win a
    // merge contest it cannot support.
    it("ignores a stored tombstone dated beyond the clock-skew window", () => {
      useAppStore.getState().setVaultId("vault-current");
      useAppStore.getState().setLastAppliedSnapshotId("snapshot-current");
      setLocalRecord("hosts", makeHost(LOCAL_MARKER, "2026-03-29T10:00:00.000Z"));
      const skewed: VaultDeletionMap = {
        hosts: [{ id: RECORD_ID, deletedAt: "2099-01-01T00:00:00.000Z" }],
        keys: [],
        snippets: [],
        knownHosts: [],
        identities: [],
      };
      useVaultSyncStore.setState({ deletions: skewed });

      const summary = applyImportedLocalConfigBundle(
        buildContestBundle("hosts", makeHost(IMPORTED_MARKER, "2026-03-29T10:30:00.000Z")),
        { mode: "merge" }
      );

      expect(markerOf(readRecord("hosts"))).toBe(IMPORTED_MARKER);
      expect(summary.mergePlan?.hosts).toMatchObject({
        added: 0,
        removed: 0,
        updated: 1,
        conflicts: 0,
      });
      expect(useVaultSyncStore.getState().deletions.hosts).toEqual([]);
    });

    // A bundle that carries no copy of the record has nothing to prefer.
    // "prefer imported" resolves the records it does carry; it must not
    // delete a local record it never mentions because a local tombstone
    // cannot be ordered against it.
    it("prefer-imported keeps a local record the bundle never mentions", () => {
      const emptyBundle = () => ({
        app: "terminal-workspace" as const,
        version: 6 as const,
        exportedAt: "2026-03-29T14:00:00.000Z",
        vault: {
          schema: "local-first-vault" as const,
          vaultId: "vault-current",
          sourceDeviceId: "device-remote",
          snapshotId: "snapshot-next",
          baseSnapshotId: "snapshot-current",
        },
        deletions: {
          hosts: [],
          keys: [],
          snippets: [],
          knownHosts: [],
          identities: [],
        } as VaultDeletionMap,
        hosts: [],
        keys: [],
        snippets: [],
        knownHosts: [],
        identities: [],
      });
      const leftoverTombstone = (deletedAt: string): VaultDeletionMap => ({
        hosts: [{ id: RECORD_ID, deletedAt }],
        keys: [],
        snippets: [],
        knownHosts: [],
        identities: [],
      });

      // A leftover tombstone that ties with the local edit.
      useAppStore.getState().setVaultId("vault-current");
      useAppStore.getState().setLastAppliedSnapshotId("snapshot-current");
      setLocalRecord("hosts", makeHost(LOCAL_MARKER, STAMP_TIMES.same));
      useVaultSyncStore.setState({ deletions: leftoverTombstone(STAMP_TIMES.same) });

      applyImportedLocalConfigBundle(emptyBundle(), {
        mode: "merge",
        conflictResolution: "prefer-imported",
      });
      expect(markerOf(readRecord("hosts"))).toBe(LOCAL_MARKER);

      // The same contest with a local date nothing can read.
      useAppStore.getState().setLastAppliedSnapshotId("snapshot-current");
      setLocalRecord("hosts", makeHost(LOCAL_MARKER, ""));
      useVaultSyncStore.setState({ deletions: leftoverTombstone(STAMP_TIMES.same) });

      applyImportedLocalConfigBundle(emptyBundle(), {
        mode: "merge",
        conflictResolution: "prefer-imported",
      });
      expect(markerOf(readRecord("hosts"))).toBe(LOCAL_MARKER);
    });

    // The preview must describe what the import would change, not what the
    // tombstone says: a record the store no longer holds is not removed, and
    // two byte-identical copies do not disagree with each other.
    it("preview counts an already-deleted record as unchanged, not removed", () => {
      useAppStore.getState().setVaultId("vault-current");
      useAppStore.getState().setLastAppliedSnapshotId("snapshot-current");
      useHostsStore.setState({ ...baseHostState, hosts: [] });
      useVaultSyncStore.setState({
        deletions: {
          hosts: [{ id: RECORD_ID, deletedAt: STAMP_TIMES.newer }],
          keys: [],
          snippets: [],
          knownHosts: [],
          identities: [],
        },
      });

      const analysis = inspectImportedLocalConfigBundle(
        buildContestBundle("hosts", makeHost(IMPORTED_MARKER, STAMP_TIMES.older))
      );

      expect(analysis.mergePlan?.hosts).toMatchObject({
        added: 0,
        removed: 0,
        unchanged: 1,
        conflicts: 0,
      });
    });

    it("preview counts identical copies under an older tombstone as unchanged, not conflicted", () => {
      // knownHosts, not hosts: the import path normalises host records on the
      // way in and leaves the local ones alone, so two host copies that say
      // the same thing still serialise differently. The trust collection is
      // carried verbatim on both sides.
      useAppStore.getState().setVaultId("vault-current");
      useAppStore.getState().setLastAppliedSnapshotId("snapshot-current");
      const record = makeKnownHost(LOCAL_MARKER, STAMP_TIMES.same);
      setLocalRecord("knownHosts", record);
      useVaultSyncStore.setState({
        deletions: {
          hosts: [],
          keys: [],
          snippets: [],
          knownHosts: [{ id: RECORD_ID, deletedAt: STAMP_TIMES.older }],
          identities: [],
        },
      });

      const analysis = inspectImportedLocalConfigBundle(
        buildContestBundle("knownHosts", { ...record })
      );

      expect(analysis.mergePlan?.knownHosts).toMatchObject({
        added: 0,
        updated: 0,
        removed: 0,
        retainedLocal: 0,
        unchanged: 1,
        conflicts: 0,
        conflictingIds: [],
      });
      expect(analysis.mergePlan?.hasConflicts).toBe(false);
    });
  });
});
