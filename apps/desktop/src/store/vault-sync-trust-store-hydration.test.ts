// @vitest-environment happy-dom
// The trust store only reads real storage when a window exists, so the load
// path this file covers needs the browser environment the settings screen
// runs in.
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseVaultSyncTrustPolicy } from "../lib/vault-sync-contract";

const STORAGE_KEY = "terminal-workspace-vault-sync-trust";

afterEach(() => {
  window.localStorage.removeItem(STORAGE_KEY);
  vi.resetModules();
});

describe("vault sync trust store hydration", () => {
  it("canonicalizes the loose timestamps a persisted policy already holds", async () => {
    // What an earlier build could leave on disk: hand-typed timestamps the
    // strict importer rejects, persisted before the clean-up ran on save.
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          policy: {
            schema: "terminal-workspace-sync-trust",
            version: 1,
            allowUnknownKeys: false,
            trustedKeys: [
              {
                keyId: "wrap-key-1",
                algorithm: "AES-256-GCM",
                validFrom: "2026-04-01T00:00:00+00:00",
                rotateAfter: "2026-05-01T01:00:00.123456Z",
                retireAfter: null,
                allowedVaultIds: null,
                replacementKeyIds: [],
              },
            ],
          },
        },
        version: 1,
      })
    );

    const { useVaultSyncTrustStore } = await import("./vault-sync-trust-store");
    const policy = useVaultSyncTrustStore.getState().policy;

    expect(policy.trustedKeys[0]).toMatchObject({
      validFrom: "2026-04-01T00:00:00.000Z",
      rotateAfter: "2026-05-01T01:00:00.123Z",
    });
    // A policy read back from disk has to be one the importer accepts, or the
    // app cannot export its own trust settings onto another machine.
    expect(() => parseVaultSyncTrustPolicy(JSON.parse(JSON.stringify(policy)))).not.toThrow();
  });
});
