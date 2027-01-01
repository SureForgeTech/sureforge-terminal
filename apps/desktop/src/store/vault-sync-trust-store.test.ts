import { afterEach, describe, expect, it } from "vitest";
import { useVaultSyncTrustStore } from "./vault-sync-trust-store";
import {
  evaluateVaultSyncEnvelopeTrust,
  parseVaultSyncTrustPolicy,
  type VaultSyncEnvelope,
} from "../lib/vault-sync-contract";

const baseTrustState = useVaultSyncTrustStore.getState();

afterEach(() => {
  useVaultSyncTrustStore.setState(baseTrustState);
});

describe("vault sync trust store", () => {
  it("persists sorted trusted keys and deduplicates replacements", () => {
    useVaultSyncTrustStore.getState().upsertTrustedKey({
      keyId: "wrap-key-1",
      algorithm: "AES-256-GCM",
      validFrom: "2026-04-01T00:00:00.000Z",
      rotateAfter: "2026-05-01T00:00:00.000Z",
      retireAfter: null,
      allowedVaultIds: ["vault-b", "vault-a", "vault-a"],
      replacementKeyIds: ["wrap-key-3", "wrap-key-2", "wrap-key-2"],
    });
    useVaultSyncTrustStore.getState().upsertTrustedKey({
      keyId: "wrap-key-2",
      algorithm: "AES-256-GCM",
      validFrom: "2026-04-02T00:00:00.000Z",
      rotateAfter: null,
      retireAfter: null,
      allowedVaultIds: null,
      replacementKeyIds: [],
    });

    expect(useVaultSyncTrustStore.getState().policy.trustedKeys).toEqual([
      {
        keyId: "wrap-key-2",
        algorithm: "AES-256-GCM",
        validFrom: "2026-04-02T00:00:00.000Z",
        rotateAfter: null,
        retireAfter: null,
        allowedVaultIds: null,
        replacementKeyIds: [],
      },
      {
        keyId: "wrap-key-1",
        algorithm: "AES-256-GCM",
        validFrom: "2026-04-01T00:00:00.000Z",
        rotateAfter: "2026-05-01T00:00:00.000Z",
        retireAfter: null,
        allowedVaultIds: ["vault-a", "vault-b"],
        replacementKeyIds: ["wrap-key-2", "wrap-key-3"],
      },
    ]);
  });

  it("normalizes hand-typed timestamps so an exported policy re-imports", () => {
    // The settings form accepts natural ISO forms like a "+00:00" offset or
    // more than three fractional digits, which the strict importer rejects.
    // The store must persist only the canonical form or its own export
    // cannot be imported on another machine.
    useVaultSyncTrustStore.getState().upsertTrustedKey({
      keyId: "wrap-key-offset",
      algorithm: "AES-256-GCM",
      validFrom: "2026-04-01T00:00:00+00:00",
      rotateAfter: "2026-05-01T01:00:00+00:00",
      retireAfter: null,
      allowedVaultIds: null,
      replacementKeyIds: [],
    });
    useVaultSyncTrustStore.getState().upsertTrustedKey({
      keyId: "wrap-key-fractional",
      algorithm: "AES-256-GCM",
      validFrom: "2026-04-01T00:00:00.123456Z",
      rotateAfter: null,
      retireAfter: null,
      allowedVaultIds: null,
      replacementKeyIds: [],
    });

    const exported = JSON.parse(
      JSON.stringify(useVaultSyncTrustStore.getState().policy)
    ) as unknown;
    expect(() => parseVaultSyncTrustPolicy(exported)).not.toThrow();
    expect(useVaultSyncTrustStore.getState().policy.trustedKeys).toEqual([
      {
        keyId: "wrap-key-fractional",
        algorithm: "AES-256-GCM",
        validFrom: "2026-04-01T00:00:00.123Z",
        rotateAfter: null,
        retireAfter: null,
        allowedVaultIds: null,
        replacementKeyIds: [],
      },
      {
        keyId: "wrap-key-offset",
        algorithm: "AES-256-GCM",
        validFrom: "2026-04-01T00:00:00.000Z",
        rotateAfter: "2026-05-01T01:00:00.000Z",
        retireAfter: null,
        allowedVaultIds: null,
        replacementKeyIds: [],
      },
    ]);
  });

  it("rejects unparseable timestamps instead of storing an unimportable policy", () => {
    expect(() =>
      useVaultSyncTrustStore.getState().upsertTrustedKey({
        keyId: "wrap-key-bad",
        algorithm: "AES-256-GCM",
        validFrom: "next Tuesday",
        rotateAfter: null,
        retireAfter: null,
        allowedVaultIds: null,
        replacementKeyIds: [],
      })
    ).toThrow(/Invalid vault sync timestamp/);
    expect(useVaultSyncTrustStore.getState().policy.trustedKeys).toEqual([]);
  });

  it("trust-evaluates a normalized key against a later envelope", () => {
    useVaultSyncTrustStore.getState().upsertTrustedKey({
      keyId: "wrap-key-1",
      algorithm: "AES-256-GCM",
      validFrom: "2026-04-01T00:00:00+00:00",
      rotateAfter: null,
      retireAfter: null,
      allowedVaultIds: null,
      replacementKeyIds: [],
    });

    const envelope = {
      header: {
        schema: "terminal-workspace-sync",
        version: 1,
        payloadKind: "local-config-bundle",
        vaultId: "vault-a",
        sourceDeviceId: "device-a",
        snapshotId: "snap-1",
        baseSnapshotId: null,
        exportedAt: "2026-04-02T00:00:00.000Z",
        recordCounts: { hosts: 0, keys: 0, snippets: 0, knownHosts: 0 },
        deletionCounts: { hosts: 0, keys: 0, snippets: 0, knownHosts: 0 },
      },
      cipher: { algorithm: "AES-256-GCM", keyId: "wrap-key-1", nonce: "n", ciphertext: "c", authTag: "t" },
      digest: { algorithm: "SHA-256", value: "x" },
    } as unknown as VaultSyncEnvelope;

    expect(
      evaluateVaultSyncEnvelopeTrust(envelope, useVaultSyncTrustStore.getState().policy)
    ).toMatchObject({ accepted: true, status: "active" });
  });

  it("toggles unknown-key policy and removes trusted keys", () => {
    useVaultSyncTrustStore.getState().setAllowUnknownKeys(true);
    useVaultSyncTrustStore.getState().upsertTrustedKey({
      keyId: "wrap-key-1",
      algorithm: "AES-256-GCM",
      validFrom: "2026-04-01T00:00:00.000Z",
      rotateAfter: null,
      retireAfter: null,
      allowedVaultIds: null,
      replacementKeyIds: [],
    });
    useVaultSyncTrustStore.getState().removeTrustedKey("wrap-key-1");

    expect(useVaultSyncTrustStore.getState().policy).toEqual({
      schema: "terminal-workspace-sync-trust",
      version: 1,
      allowUnknownKeys: true,
      trustedKeys: [],
    });
  });

  it("#451: replacePolicy writes the current schema even for a legacy-schema policy", () => {
    useVaultSyncTrustStore.getState().replacePolicy({
      schema: "termsnip-vault-sync-trust",
      version: 1,
      allowUnknownKeys: true,
      trustedKeys: [],
    } as unknown as typeof baseTrustState.policy);

    expect(useVaultSyncTrustStore.getState().policy).toEqual({
      schema: "terminal-workspace-sync-trust",
      version: 1,
      allowUnknownKeys: true,
      trustedKeys: [],
    });
  });
});
