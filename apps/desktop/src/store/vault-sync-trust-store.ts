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

function normalizeTrustedKey(
  key: VaultSyncTrustedKey,
  normalizeTimestamp: (value: string) => string = normalizeVaultSyncTimestamp
): VaultSyncTrustedKey {
  const normalizeOptionalIds = (ids: string[] | null) =>
    ids ? Array.from(new Set(ids.filter(Boolean))).sort((left, right) => left.localeCompare(right)) : null;

  return {
    ...key,
    // Persist only the canonical form the trust-policy importer reads back:
    // a hand-typed "2026-04-01T00:00:00+00:00" or ".123456Z" would otherwise
    // be stored verbatim and rejected by parseVaultSyncTrustPolicy on import.
    validFrom: normalizeTimestamp(key.validFrom),
    rotateAfter: key.rotateAfter === null ? null : normalizeTimestamp(key.rotateAfter),
    retireAfter: key.retireAfter === null ? null : normalizeTimestamp(key.retireAfter),
    allowedVaultIds: normalizeOptionalIds(key.allowedVaultIds),
    replacementKeyIds: Array.from(new Set(key.replacementKeyIds.filter(Boolean))).sort((left, right) =>
      left.localeCompare(right)
    ),
  };
}

// A stored date that cannot be read is kept exactly as it was stored.
// Dropping the key would silently withdraw trust the user granted, and
// evaluateVaultSyncEnvelopeTrust refuses unreadable dates on its own.
function normalizeStoredTimestamp(value: string): string {
  try {
    return normalizeVaultSyncTimestamp(value);
  } catch {
    return value;
  }
}

function normalizeStoredTrustedKey(key: VaultSyncTrustedKey): VaultSyncTrustedKey {
  if (!key || typeof key !== "object" || typeof key.validFrom !== "string") {
    return key;
  }

  return normalizeTrustedKey(key, normalizeStoredTimestamp);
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
            trustedKeys: sortTrustedKeys(policy.trustedKeys.map((key) => normalizeTrustedKey(key))),
          },
        }),
    }),
    {
      name: "terminal-workspace-vault-sync-trust",
      version: 1,
      storage: createJSONStorage(() =>
        typeof window === "undefined" ? fallbackStorage : createMigratingLocalStorage()
      ),
      // The loose-date clean-up used to run only on the way out (upsert and
      // replace), so a policy an older build had already written kept its
      // hand-typed timestamps for as long as it stayed on disk: the settings
      // screen showed the loose form and an export of it could not be
      // re-imported. Run the same clean-up on the way back in.
      merge: (persistedState, currentState) => {
        const persisted = persistedState as Partial<VaultSyncTrustState> | undefined;
        if (!persisted?.policy || !Array.isArray(persisted.policy.trustedKeys)) {
          return { ...currentState, ...persisted };
        }

        try {
          return {
            ...currentState,
            ...persisted,
            policy: {
              ...persisted.policy,
              trustedKeys: sortTrustedKeys(persisted.policy.trustedKeys.map(normalizeStoredTrustedKey)),
            },
          };
        } catch {
          // Persisted state that is not shaped like a policy loads the way it
          // was stored rather than failing the store; nothing is normalized,
          // and the evaluator refuses the dates it cannot read.
          return { ...currentState, ...persisted };
        }
      },
      partialize: (state) => ({
        policy: state.policy,
      }),
    }
  )
);
