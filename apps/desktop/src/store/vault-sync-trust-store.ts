import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import { createMigratingLocalStorage } from "../lib/persistence";
import {
  normalizeVaultSyncTimestamp,
  type VaultSyncTrustPolicy,
  type VaultSyncTrustedKey,
} from "../lib/vault-sync-contract";

const fallbackStorage: StateStorage = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
};

function sortTrustedKeys(keys: VaultSyncTrustedKey[]) {
  return [...keys].sort((left, right) => {
    if (left.validFrom !== right.validFrom) {
      return right.validFrom.localeCompare(left.validFrom);
    }

    return left.keyId.localeCompare(right.keyId);
  });
}

function normalizeTrustedKey(key: VaultSyncTrustedKey): VaultSyncTrustedKey {
  const normalizeOptionalIds = (ids: string[] | null) =>
    ids ? Array.from(new Set(ids.filter(Boolean))).sort((left, right) => left.localeCompare(right)) : null;

  return {
    ...key,
    // Persist only the canonical form the trust-policy importer reads back:
    // a hand-typed "2026-04-01T00:00:00+00:00" or ".123456Z" would otherwise
    // be stored verbatim and rejected by parseVaultSyncTrustPolicy on import.
    validFrom: normalizeVaultSyncTimestamp(key.validFrom),
    rotateAfter: key.rotateAfter === null ? null : normalizeVaultSyncTimestamp(key.rotateAfter),
    retireAfter: key.retireAfter === null ? null : normalizeVaultSyncTimestamp(key.retireAfter),
    allowedVaultIds: normalizeOptionalIds(key.allowedVaultIds),
    replacementKeyIds: Array.from(new Set(key.replacementKeyIds.filter(Boolean))).sort((left, right) =>
      left.localeCompare(right)
    ),
  };
}

function createEmptyTrustPolicy(): VaultSyncTrustPolicy {
  return {
    schema: "terminal-workspace-sync-trust",
    version: 1,
    allowUnknownKeys: false,
    trustedKeys: [],
  };
}

interface VaultSyncTrustState {
  policy: VaultSyncTrustPolicy;
  setAllowUnknownKeys: (allowUnknownKeys: boolean) => void;
  upsertTrustedKey: (key: VaultSyncTrustedKey) => void;
  removeTrustedKey: (keyId: string) => void;
  replacePolicy: (policy: VaultSyncTrustPolicy) => void;
}

export const useVaultSyncTrustStore = create<VaultSyncTrustState>()(
  persist(
    (set) => ({
      policy: createEmptyTrustPolicy(),
      setAllowUnknownKeys: (allowUnknownKeys) =>
        set((state) => ({
          policy: {
            ...state.policy,
            allowUnknownKeys,
          },
        })),
      upsertTrustedKey: (key) =>
        set((state) => ({
          policy: {
            ...state.policy,
            trustedKeys: sortTrustedKeys([
              normalizeTrustedKey(key),
              ...state.policy.trustedKeys.filter((entry) => entry.keyId !== key.keyId),
            ]),
          },
        })),
      removeTrustedKey: (keyId) =>
        set((state) => ({
          policy: {
            ...state.policy,
            trustedKeys: sortTrustedKeys(
              state.policy.trustedKeys.filter((entry) => entry.keyId !== keyId)
            ),
          },
        })),
      replacePolicy: (policy) =>
        set({
          policy: {
            schema: "terminal-workspace-sync-trust",
            version: 1,
            allowUnknownKeys: policy.allowUnknownKeys,
            trustedKeys: sortTrustedKeys(policy.trustedKeys.map(normalizeTrustedKey)),
          },
        }),
    }),
    {
      name: "terminal-workspace-vault-sync-trust",
      version: 1,
      storage: createJSONStorage(() =>
        typeof window === "undefined" ? fallbackStorage : createMigratingLocalStorage()
      ),
      partialize: (state) => ({
        policy: state.policy,
      }),
    }
  )
);
