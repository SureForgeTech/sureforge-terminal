import { describe, expect, it } from "vitest";
import type { LocalConfigBundle } from "./local-config";
import {
  buildVaultSyncEnvelope,
  classifyVaultSyncStrategy,
  evaluateVaultSyncEnvelopeTrust,
  inspectVaultSyncEnvelope,
  parseVaultSyncEnvelope,
  parseVaultSyncTrustPolicy,
  type VaultSyncEnvelope,
} from "./vault-sync-contract";

const baseBundle: LocalConfigBundle = {
  app: "terminal-workspace",
  version: 6,
  identities: [],
  exportedAt: "2026-04-04T16:30:00.000Z",
  vault: {
    schema: "local-first-vault",
    vaultId: "vault-current",
    sourceDeviceId: "device-a",
    snapshotId: "snapshot-next",
    baseSnapshotId: "snapshot-current",
  },
  hosts: [
    {
      id: "host-1",
      label: "Host 1",
      protocol: "ssh",
      hostname: "10.0.0.10",
      username: "ops",
      port: 22,
      authMethod: "privateKey",
      privateKeyPath: "/tmp/id_host_1",
      group: "Prod",
      tags: ["prod"],
      note: "Primary",
      favorite: false,
      keyLabel: "Key 1",
      hostKeyPolicy: "allowUnknown",
      agentForwarding: false,
      environment: {},
      sftpRoot: "/srv",
      snippetCount: 0,
      forwardingCount: 0,
      createdAt: "2026-04-04T15:00:00.000Z",
      updatedAt: "2026-04-04T15:10:00.000Z",
    },
  ],
  keys: [
    {
      id: "key-1",
      label: "Key 1",
      algorithm: "ED25519",
      bits: 256,
      fingerprint: "SHA256:key1",
      comment: "key1@test",
      privateKeyPath: "/tmp/id_key_1",
      publicKeyPath: "/tmp/id_key_1.pub",
      source: "imported",
      hasPassphrase: false,
      assignedHostIds: ["host-1"],
      createdAt: "2026-04-04T15:00:00.000Z",
      updatedAt: "2026-04-04T15:10:00.000Z",
    },
  ],
  snippets: [
    {
      id: "snippet-1",
      title: "Tail logs",
      description: "Tail logs",
      command: "tail -f /var/log/app.log",
      tags: ["logs"],
      targetHostIds: ["host-1"],
      createdAt: "2026-04-04T15:00:00.000Z",
      updatedAt: "2026-04-04T15:10:00.000Z",
    },
  ],
  knownHosts: [
    {
      id: "10.0.0.10:22:ssh-ed25519",
      hostname: "10.0.0.10",
      port: 22,
      algorithm: "ssh-ed25519",
      publicKey: "AAAAB3NzaC1yc2EAAAADAQABAAABAQC7",
      fingerprint: "SHA256:known1",
      trustedAt: "2026-04-04T15:00:00.000Z",
      updatedAt: "2026-04-04T15:10:00.000Z",
    },
  ],
  deletions: {
    hosts: [{ id: "host-old", deletedAt: "2026-04-04T15:20:00.000Z" }],
    keys: [],
    snippets: [],
    knownHosts: [{ id: "10.0.0.20:22:ssh-ed25519", deletedAt: "2026-04-04T15:25:00.000Z" }],
    identities: [],
  },
};

describe("vault sync contract", () => {
  it("builds an exchange envelope with lineage and count summaries", async () => {
    const envelope = await buildVaultSyncEnvelope(baseBundle, {
      algorithm: "AES-256-GCM",
      keyId: "wrap-key-1",
      nonce: "nonce-value",
      ciphertext: "ciphertext-value",
      authTag: "auth-tag-value",
    });

    expect(envelope.header.schema).toBe("terminal-workspace-sync");
    expect(envelope.header.vaultId).toBe("vault-current");
    expect(envelope.header.snapshotId).toBe("snapshot-next");
    expect(envelope.header.recordCounts).toEqual({
      hosts: 1,
      keys: 1,
      snippets: 1,
      knownHosts: 1,
    });
    expect(envelope.header.deletionCounts).toEqual({
      hosts: 1,
      keys: 0,
      snippets: 0,
      knownHosts: 1,
    });
    expect(envelope.digest.algorithm).toBe("SHA-256");
    expect(envelope.digest.value).toHaveLength(64);
  });

  // #479: the envelope is a versioned wire format, so an envelope written by
  // one build has to keep parsing in the next one.
  //
  // The fixture below is a literal envelope captured from the base commit
  // 336e3ab, not one this build produces: an envelope this build writes and
  // this build re-reads would agree with itself by construction, and a change
  // to the material that is hashed would go unnoticed. A literal breaks that
  // self-agreement — if the material, the joiner, or the field list changes,
  // the check no longer matches the value a previous build wrote, and this
  // test fails while the rest of the suite stays green.
  //
  // What protects the format is that the parser must accept this literal and
  // the writer must reproduce its value, both of which are asserted below.
  // The shape of the literal itself is asserted too, but that only fails if
  // someone edits the literal: it is documentation of what the envelope looks
  // like, not the guard. The writer's own key set is asserted in the test
  // that follows, because a rename there is a format change that should be
  // noticed rather than stumbled into.
  it("accepts an envelope written by a previous build, unchanged", async () => {
    const writtenElsewhere: VaultSyncEnvelope = {
      header: {
        schema: "terminal-workspace-sync",
        version: 1,
        payloadKind: "local-config-bundle",
        vaultId: "vault-current",
        sourceDeviceId: "device-a",
        snapshotId: "snapshot-next",
        baseSnapshotId: "snapshot-current",
        exportedAt: "2026-04-04T16:30:00.000Z",
        recordCounts: { hosts: 1, keys: 1, snippets: 1, knownHosts: 1 },
        deletionCounts: { hosts: 1, keys: 0, snippets: 0, knownHosts: 1 },
      },
      cipher: {
        algorithm: "AES-256-GCM",
        keyId: "wrap-key-1",
        nonce: "nonce-value",
        ciphertext: "ciphertext-value",
        authTag: "auth-tag-value",
      },
      digest: {
        algorithm: "SHA-256",
        value: "067335420dc8066b15d74cd72ce291b744b9007356cf9669d86fa51a3ad10bdb",
      },
    };

    expect(Object.keys(writtenElsewhere).sort()).toEqual(["cipher", "digest", "header"]);
    expect(Object.keys(writtenElsewhere.digest).sort()).toEqual(["algorithm", "value"]);
    expect(writtenElsewhere.digest.algorithm).toBe("SHA-256");

    const analysis = await inspectVaultSyncEnvelope(
      JSON.parse(JSON.stringify(writtenElsewhere)) as VaultSyncEnvelope,
      {
        vaultId: "vault-current",
        lastAppliedSnapshotId: "snapshot-next",
      }
    );
    expect(analysis.corruptionCheckPassed).toBe(true);
  });

  // The same golden value, asserted against what this build writes, so the
  // check and the writer cannot drift apart. The writer's key set is asserted
  // here rather than on the literal: renaming a key the writer emits is a
  // format change, and it should fail this test rather than pass silently.
  // Adding a key — #479's planned `signature` — will fail it too, which is
  // the point: a new wire field is a format change someone should choose.
  it("writes the same check for the same content as the base commit", async () => {
    const envelope = await buildVaultSyncEnvelope(baseBundle, {
      algorithm: "AES-256-GCM",
      keyId: "wrap-key-1",
      nonce: "nonce-value",
      ciphertext: "ciphertext-value",
      authTag: "auth-tag-value",
    });

    expect(Object.keys(envelope).sort()).toEqual(["cipher", "digest", "header"]);
    expect(Object.keys(envelope.digest).sort()).toEqual(["algorithm", "value"]);
    expect(envelope.digest.value).toBe(
      "067335420dc8066b15d74cd72ce291b744b9007356cf9669d86fa51a3ad10bdb"
    );
  });

  it("rejects envelopes with non-integer or negative record counts", () => {
    const base = {
      header: {
        schema: "terminal-workspace-sync",
        version: 1,
        payloadKind: "local-config-bundle",
        vaultId: "vault-a",
        sourceDeviceId: "device-a",
        snapshotId: "snap-a",
        baseSnapshotId: null,
        exportedAt: "2026-01-01T00:00:00Z",
        recordCounts: { hosts: 0, keys: 0, snippets: 0, knownHosts: 0 },
        deletionCounts: { hosts: 0, keys: 0, snippets: 0, knownHosts: 0 },
      },
      cipher: { algorithm: "AES-256-GCM", keyId: "k", nonce: "n", ciphertext: "c", authTag: "t" },
      digest: { algorithm: "SHA-256", value: "x" },
    };

    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const env = structuredClone(base);
      (env.header.recordCounts as unknown as Record<string, unknown>).hosts = bad;
      expect(() => parseVaultSyncEnvelope(env)).toThrow(/Vault sync envelope is invalid/);
    }
  });

  it("inspects a valid fast-forward envelope and passes its corruption check", async () => {
    const envelope = await buildVaultSyncEnvelope(baseBundle, {
      algorithm: "AES-256-GCM",
      keyId: "wrap-key-1",
      nonce: "nonce-value",
      ciphertext: "ciphertext-value",
      authTag: "auth-tag-value",
    });

    const analysis = await inspectVaultSyncEnvelope(envelope, {
      vaultId: "vault-current",
      lastAppliedSnapshotId: "snapshot-current",
    });

    expect(analysis.strategy).toBe("fast_forward");
    expect(analysis.corruptionCheckPassed).toBe(true);
    expect(analysis.header.deletionCounts.hosts).toBe(1);
  });

  // The ciphertext is rewritten here WITHOUT recomputing the check, so this
  // is a corruption scenario. The check does not detect an adversary: anyone
  // who rewrites the envelope can recompute the digest and make it match.
  // See the note on `digest` in the contract.
  it("detects a corrupted cipher and classifies cross-vault adoption", async () => {
    const envelope = await buildVaultSyncEnvelope(baseBundle, {
      algorithm: "AES-256-GCM",
      keyId: "wrap-key-1",
      nonce: "nonce-value",
      ciphertext: "ciphertext-value",
      authTag: "auth-tag-value",
    });

    const analysis = await inspectVaultSyncEnvelope(
      {
        ...envelope,
        cipher: {
          ...envelope.cipher,
          // Rewritten without recomputing the check: the check is unkeyed, so
          // this is a corrupted ciphertext rather than an adversary's edit —
          // an adversary would recompute the digest to match.
          ciphertext: "corrupted-ciphertext",
        },
      },
      {
        vaultId: "vault-different",
        lastAppliedSnapshotId: "snapshot-current",
      }
    );

    expect(analysis.strategy).toBe("adopt_vault");
    expect(analysis.corruptionCheckPassed).toBe(false);
  });

  it("classifies same-snapshot and divergent envelopes without parsing", () => {
    expect(
      classifyVaultSyncStrategy(
        {
          schema: "terminal-workspace-sync",
          version: 1,
          payloadKind: "local-config-bundle",
          vaultId: "vault-current",
          sourceDeviceId: "device-a",
          snapshotId: "snapshot-current",
          baseSnapshotId: "snapshot-root",
          exportedAt: "2026-04-04T16:30:00.000Z",
          recordCounts: { hosts: 0, keys: 0, snippets: 0, knownHosts: 0 },
          deletionCounts: { hosts: 0, keys: 0, snippets: 0, knownHosts: 0 },
        },
        {
          vaultId: "vault-current",
          lastAppliedSnapshotId: "snapshot-current",
        }
      )
    ).toBe("same_snapshot");

    expect(
      classifyVaultSyncStrategy(
        {
          schema: "terminal-workspace-sync",
          version: 1,
          payloadKind: "local-config-bundle",
          vaultId: "vault-current",
          sourceDeviceId: "device-a",
          snapshotId: "snapshot-other",
          baseSnapshotId: "snapshot-root",
          exportedAt: "2026-04-04T16:30:00.000Z",
          recordCounts: { hosts: 0, keys: 0, snippets: 0, knownHosts: 0 },
          deletionCounts: { hosts: 0, keys: 0, snippets: 0, knownHosts: 0 },
        },
        {
          vaultId: "vault-current",
          lastAppliedSnapshotId: "snapshot-current",
        }
      )
    ).toBe("divergent");
  });

  it("accepts active trusted keys and flags rotating keys with replacements", async () => {
    const envelope = await buildVaultSyncEnvelope(baseBundle, {
      algorithm: "AES-256-GCM",
      keyId: "wrap-key-1",
      nonce: "nonce-value",
      ciphertext: "ciphertext-value",
      authTag: "auth-tag-value",
    });

    expect(
      evaluateVaultSyncEnvelopeTrust(
        envelope,
        {
          schema: "terminal-workspace-sync-trust",
          version: 1,
          allowUnknownKeys: false,
          trustedKeys: [
            {
              keyId: "wrap-key-1",
              algorithm: "AES-256-GCM",
              validFrom: "2026-04-01T00:00:00.000Z",
              rotateAfter: "2026-05-01T00:00:00.000Z",
              retireAfter: "2026-06-01T00:00:00.000Z",
              allowedVaultIds: ["vault-current"],
              replacementKeyIds: ["wrap-key-2"],
            },
          ],
        },
        "2026-04-15T00:00:00.000Z"
      )
    ).toMatchObject({
      accepted: true,
      status: "active",
      matchedKeyId: "wrap-key-1",
      replacementKeyIds: ["wrap-key-2"],
    });

    expect(
      evaluateVaultSyncEnvelopeTrust(
        envelope,
        {
          schema: "terminal-workspace-sync-trust",
          version: 1,
          allowUnknownKeys: false,
          trustedKeys: [
            {
              keyId: "wrap-key-1",
              algorithm: "AES-256-GCM",
              validFrom: "2026-04-01T00:00:00.000Z",
              rotateAfter: "2026-04-10T00:00:00.000Z",
              retireAfter: "2026-06-01T00:00:00.000Z",
              allowedVaultIds: ["vault-current"],
              replacementKeyIds: ["wrap-key-2"],
            },
          ],
        },
        "2026-04-15T00:00:00.000Z"
      )
    ).toMatchObject({
      accepted: true,
      status: "rotating",
      matchedKeyId: "wrap-key-1",
      replacementKeyIds: ["wrap-key-2"],
    });
  });

  it("rejects trust policies with malformed key timestamps or empty key id", () => {
    const base = {
      schema: "terminal-workspace-sync-trust",
      version: 1,
      allowUnknownKeys: false,
      trustedKeys: [{
        keyId: "k",
        algorithm: "AES-256-GCM",
        validFrom: "2026-01-01T00:00:00Z",
        rotateAfter: null,
        retireAfter: null,
        allowedVaultIds: null,
        replacementKeyIds: [],
      }],
    };

    for (const bad of ["", "not-a-date", "March 1, 2026", "2026-01-01"]) {
      const p = structuredClone(base);
      (p.trustedKeys[0] as unknown as Record<string, unknown>).validFrom = bad;
      expect(() => parseVaultSyncTrustPolicy(p)).toThrow(/Vault sync trust policy is invalid/);
    }

    for (const field of ["rotateAfter", "retireAfter"]) {
      for (const bad of ["", "nope"]) {
        const p = structuredClone(base);
        (p.trustedKeys[0] as unknown as Record<string, unknown>)[field] = bad;
        expect(() => parseVaultSyncTrustPolicy(p)).toThrow(/Vault sync trust policy is invalid/);
      }
    }

    const emptyKeyId = structuredClone(base);
    (emptyKeyId.trustedKeys[0] as unknown as Record<string, unknown>).keyId = "";
    expect(() => parseVaultSyncTrustPolicy(emptyKeyId)).toThrow(/Vault sync trust policy is invalid/);
  });

  it("compares mixed-precision timestamps as instants, not strings", async () => {
    // Hand-typed policy bounds may be whole-second ("...:00Z") while the
    // envelope export time carries milliseconds; lexicographic comparison
    // sorts ".450Z" before "Z" and misjudges both sides of each bound.
    const envelope = await buildVaultSyncEnvelope(baseBundle, {
      algorithm: "AES-256-GCM",
      keyId: "wrap-key-1",
      nonce: "nonce-value",
      ciphertext: "ciphertext-value",
      authTag: "auth-tag-value",
    });
    const fractionalEnvelope: VaultSyncEnvelope = {
      ...envelope,
      header: { ...envelope.header, exportedAt: "2026-04-01T00:00:00.450Z" },
    };
    const wholeSecondKey = {
      keyId: "wrap-key-1",
      algorithm: "AES-256-GCM" as const,
      validFrom: "2026-04-01T00:00:00Z",
      rotateAfter: null,
      retireAfter: null,
      allowedVaultIds: null,
      replacementKeyIds: [],
    };
    const policy = {
      schema: "terminal-workspace-sync-trust" as const,
      version: 1 as const,
      allowUnknownKeys: false,
      trustedKeys: [wholeSecondKey],
    };

    // 0.45 s after validFrom: valid, not "not_yet_valid".
    expect(evaluateVaultSyncEnvelopeTrust(fractionalEnvelope, policy)).toMatchObject({
      accepted: true,
      status: "active",
    });

    // 0.45 s after retireAfter: retired, not valid.
    expect(
      evaluateVaultSyncEnvelopeTrust(fractionalEnvelope, {
        ...policy,
        trustedKeys: [{ ...wholeSecondKey, retireAfter: "2026-04-01T00:00:00Z" }],
      })
    ).toMatchObject({
      accepted: false,
      status: "retired",
    });
  });

  it("refuses dates it cannot read instead of accepting the envelope", async () => {
    // Every bound below is compared with Date.parse, and NaN sorts before
    // nothing and after nothing: each comparison silently came out false, so
    // an unreadable date used to fall through to "active" and be accepted.
    const envelope = await buildVaultSyncEnvelope(baseBundle, {
      algorithm: "AES-256-GCM",
      keyId: "wrap-key-1",
      nonce: "nonce-value",
      ciphertext: "ciphertext-value",
      authTag: "auth-tag-value",
    });
    const trustedKey = {
      keyId: "wrap-key-1",
      algorithm: "AES-256-GCM" as const,
      validFrom: "2026-04-01T00:00:00.000Z",
      rotateAfter: null,
      retireAfter: null,
      allowedVaultIds: null,
      replacementKeyIds: [],
    };
    const policy = {
      schema: "terminal-workspace-sync-trust" as const,
      version: 1 as const,
      allowUnknownKeys: false,
      trustedKeys: [trustedKey],
    };

    expect(
      evaluateVaultSyncEnvelopeTrust(
        { ...envelope, header: { ...envelope.header, exportedAt: "not-a-date" } },
        policy
      )
    ).toMatchObject({ accepted: false, status: "invalid_timestamp" });

    expect(
      evaluateVaultSyncEnvelopeTrust(envelope, {
        ...policy,
        trustedKeys: [{ ...trustedKey, validFrom: "someday" }],
      })
    ).toMatchObject({ accepted: false, status: "invalid_timestamp" });

    expect(
      evaluateVaultSyncEnvelopeTrust(envelope, {
        ...policy,
        trustedKeys: [{ ...trustedKey, retireAfter: "eventually" }],
      })
    ).toMatchObject({ accepted: false, status: "invalid_timestamp" });

    expect(
      evaluateVaultSyncEnvelopeTrust(envelope, {
        ...policy,
        trustedKeys: [{ ...trustedKey, rotateAfter: "soon" }],
      })
    ).toMatchObject({ accepted: false, status: "invalid_timestamp" });

    expect(evaluateVaultSyncEnvelopeTrust(envelope, policy, "whenever")).toMatchObject({
      accepted: false,
      status: "invalid_timestamp",
    });

    // The readable case is untouched: the same envelope with its own export
    // time is still accepted.
    expect(evaluateVaultSyncEnvelopeTrust(envelope, policy)).toMatchObject({
      accepted: true,
      status: "active",
    });
  });

  it("rejects retired, unknown, and vault-mismatched keys", async () => {
    const envelope = await buildVaultSyncEnvelope(baseBundle, {
      algorithm: "AES-256-GCM",
      keyId: "wrap-key-1",
      nonce: "nonce-value",
      ciphertext: "ciphertext-value",
      authTag: "auth-tag-value",
    });

    expect(
      evaluateVaultSyncEnvelopeTrust(envelope, {
        schema: "terminal-workspace-sync-trust",
        version: 1,
        allowUnknownKeys: false,
        trustedKeys: [
          {
            keyId: "wrap-key-1",
            algorithm: "AES-256-GCM",
            validFrom: "2026-04-01T00:00:00.000Z",
            rotateAfter: "2026-04-10T00:00:00.000Z",
            retireAfter: "2026-04-02T00:00:00.000Z",
            allowedVaultIds: ["vault-current"],
            replacementKeyIds: ["wrap-key-2"],
          },
        ],
      })
    ).toMatchObject({
      accepted: false,
      status: "retired",
      matchedKeyId: "wrap-key-1",
    });

    expect(
      evaluateVaultSyncEnvelopeTrust(envelope, {
        schema: "terminal-workspace-sync-trust",
        version: 1,
        allowUnknownKeys: false,
        trustedKeys: [],
      })
    ).toMatchObject({
      accepted: false,
      status: "unknown",
      matchedKeyId: null,
    });

    expect(
      evaluateVaultSyncEnvelopeTrust(envelope, {
        schema: "terminal-workspace-sync-trust",
        version: 1,
        allowUnknownKeys: false,
        trustedKeys: [
          {
            keyId: "wrap-key-1",
            algorithm: "AES-256-GCM",
            validFrom: "2026-04-01T00:00:00.000Z",
            rotateAfter: null,
            retireAfter: null,
            allowedVaultIds: ["vault-other"],
            replacementKeyIds: [],
          },
        ],
      })
    ).toMatchObject({
      accepted: false,
      status: "vault_mismatch",
      matchedKeyId: "wrap-key-1",
    });
  });

  it("parses a valid trust policy and rejects invalid policy payloads", () => {
    expect(
      parseVaultSyncTrustPolicy({
        schema: "termsnip-vault-sync-trust",
        version: 1,
        allowUnknownKeys: false,
        trustedKeys: [
          {
            keyId: "wrap-key-1",
            algorithm: "AES-256-GCM",
            validFrom: "2026-04-01T00:00:00.000Z",
            rotateAfter: null,
            retireAfter: null,
            allowedVaultIds: ["vault-current"],
            replacementKeyIds: ["wrap-key-2"],
          },
        ],
      })
    ).toMatchObject({
      allowUnknownKeys: false,
      trustedKeys: [{ keyId: "wrap-key-1" }],
    });

    expect(() =>
      parseVaultSyncTrustPolicy({
        schema: "termsnip-vault-sync-trust",
        version: 1,
        allowUnknownKeys: false,
        trustedKeys: [
          {
            keyId: "wrap-key-1",
            algorithm: "AES-128-GCM",
          },
        ],
      })
    ).toThrow("Vault sync trust policy is invalid.");
  });

  it("#451: parses a legacy 'termsnip-vault-sync' envelope header at version 1", async () => {
    const envelope = await buildVaultSyncEnvelope(baseBundle, {
      algorithm: "AES-256-GCM",
      keyId: "wrap-key-1",
      nonce: "nonce-value",
      ciphertext: "ciphertext-value",
      authTag: "auth-tag-value",
    });

    expect(() =>
      parseVaultSyncEnvelope({
        ...envelope,
        header: {
          ...envelope.header,
          schema: "termsnip-vault-sync",
        },
      })
    ).not.toThrow();
  });

  it("refuses an envelope whose corruption check is missing or malformed", async () => {
    const envelope = await buildVaultSyncEnvelope(baseBundle, {
      algorithm: "AES-256-GCM",
      keyId: "wrap-key-1",
      nonce: "nonce-value",
      ciphertext: "ciphertext-value",
      authTag: "auth-tag-value",
    });

    // The envelope as written parses, so the refusals below are the
    // corruption check's own and not a failure of the header or the cipher.
    expect(() => parseVaultSyncEnvelope(envelope)).not.toThrow();

    // A digest that is absent from the JSON, not merely undefined.
    const withoutCheck: Record<string, unknown> = { ...envelope };
    delete withoutCheck.digest;

    const invalid: unknown[] = [
      withoutCheck,
      { ...envelope, digest: undefined },
      { ...envelope, digest: null },
      { ...envelope, digest: [] },
      { ...envelope, digest: "not-a-record" },
      { ...envelope, digest: { ...envelope.digest, algorithm: "SHA-1" } },
      { ...envelope, digest: { algorithm: "SHA-256" } },
      { ...envelope, digest: { value: envelope.digest.value } },
      { ...envelope, digest: { ...envelope.digest, value: 42 } },
    ];
    for (const value of invalid) {
      expect(() => parseVaultSyncEnvelope(value)).toThrow(
        "Vault sync envelope corruption check is invalid."
      );
    }
  });

  it("#451: parses a trust policy written with the current schema", () => {
    expect(
      parseVaultSyncTrustPolicy({
        schema: "terminal-workspace-sync-trust",
        version: 1,
        allowUnknownKeys: false,
        trustedKeys: [],
      })
    ).toMatchObject({
      allowUnknownKeys: false,
      trustedKeys: [],
    });
  });
});
