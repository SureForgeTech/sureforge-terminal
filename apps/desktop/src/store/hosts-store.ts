import { demoWorkspace } from "../lib/demo-workspace";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { createTermsnipStorage } from "../lib/persistence";
import { cancelUndoWindow, expireUndoWindowNow, restoredUpdatedAt, startUndoWindow } from "../lib/undo-delete";
import { isTauriRuntime } from "../lib/backend-runtime";
import { clearNativeHostSecrets } from "../lib/native-secrets";
import { applyGroupSettings, groupSettingsFor, useGroupSettingsStore } from "./group-settings-store";
import { buildHostSearchText, parseEnvironmentVariables, splitCommaList } from "../lib/utils";
import {
  createLocalShellHostRecord,
  defaultHostKeyPolicy,
  defaultHostProtocol,
  hostSupportsCredentialPrompt,
  hostSupportsJumpHosts,
  LOCAL_SHELL_HOST_ID,
  protocolDefaultPort,
  protocolRequiresUsername,
  hostSupportsSftp,
  hostSupportsTrustedKeys,
  sampleHosts,
  type HostFormValues,
  type HostKeyPolicy,
  type HostRecord,
} from "../types/host";
import { useVaultSyncStore } from "./vault-sync-store";

interface HostFilters {
  query: string;
  activeGroup: string;
  activeTag: string;
  favoritesOnly: boolean;
}

// UX-19: undoable delete. The record leaves the inventory immediately and is
// stashed here until the undo window expires. The Keychain wipe is deferred to
// that expiry, so an Undo inside the window leaves the credentials usable.
const UNDO_WINDOW_KEY = "hosts:delete";
const UNDO_WINDOW_MS = 5_000;

function normalizeTags(tags: string[]) {
  return tags.filter((tag) => tag.trim() && tag.trim().toLowerCase() !== "favorite");
}

function normalizeEnvironment(environment: unknown) {
  if (!environment || typeof environment !== "object") {
    return {};
  }

  return Object.fromEntries(
    Object.entries(environment)
      .map(([key, value]) => [key.trim(), typeof value === "string" ? value : String(value ?? "")])
      .filter(([key]) => Boolean(key))
  );
}

function normalizeHostRecord(host: HostRecord): HostRecord {
  const rest = { ...host } as HostRecord & {
    agentForwarding?: boolean;
    environment?: unknown;
    password?: string;
    passphrase?: string;
  };
  delete rest.password;
  delete rest.passphrase;

  return {
    ...rest,
    protocol: rest.protocol ?? defaultHostProtocol,
    hostKeyPolicy: (rest as HostRecord & { hostKeyPolicy?: HostKeyPolicy }).hostKeyPolicy ?? defaultHostKeyPolicy,
    agentForwarding: rest.agentForwarding ?? false,
    environment: normalizeEnvironment(rest.environment),
    tags: normalizeTags(Array.isArray(rest.tags) ? rest.tags : []),
    jumpHostId:
      hostSupportsJumpHosts(rest.protocol ?? defaultHostProtocol) && rest.jumpHostId
        ? rest.jumpHostId
        : undefined,
    sftpRoot:
      hostSupportsSftp(rest.protocol ?? defaultHostProtocol) && rest.sftpRoot?.trim()
        ? rest.sftpRoot
        : "",
  };
}

/**
 * The SFTP root a host record carries.
 *
 * A host that names a root keeps it. A host that leaves it empty takes the
 * group's root when the group has one — the group's root is a default, so it
 * is left empty here and applied when the connection is built. A host with
 * no group to inherit from keeps the old default.
 */
function resolveSftpRoot(value: string, group: string): string {
  const trimmed = value.trim();
  if (trimmed) {
    return trimmed;
  }
  const groupSftpRoot = useGroupSettingsStore
    .getState()
    .groupSettings[group.trim()]?.sftpRoot?.trim();
  return groupSftpRoot ? "" : "/home";
}

export function createHostRecord(values: HostFormValues, currentHost?: HostRecord): HostRecord {
  const now = new Date().toISOString();
  const protocol = values.protocol;
  const supportsCredentials = hostSupportsCredentialPrompt(protocol);
  const supportsJumpHosts = hostSupportsJumpHosts(protocol);
  const supportsTrustedKeys = hostSupportsTrustedKeys(protocol);
  const supportsSftp = hostSupportsSftp(protocol);

  return {
    id: currentHost?.id ?? crypto.randomUUID(),
    label: values.label.trim(),
    protocol,
    hostname: protocol === "localShell" ? "localhost" : values.hostname.trim(),
    username:
      protocol === "localShell"
        ? values.username.trim() || "local"
        : protocolRequiresUsername(protocol)
          ? values.username.trim()
          : "",
    port: Number.parseInt(values.port, 10) || protocolDefaultPort(protocol),
    authMethod: supportsCredentials ? values.authMethod : "none",
    privateKeyPath: supportsCredentials ? values.privateKeyPath.trim() : "",
    group: values.group.trim(),
    tags: normalizeTags(splitCommaList(values.tags)),
    note: values.note.trim(),
    favorite: values.favorite,
    keyLabel: supportsCredentials ? values.keyLabel.trim() : "",
    hostKeyPolicy: supportsTrustedKeys ? values.hostKeyPolicy : defaultHostKeyPolicy,
    agentForwarding: supportsCredentials ? values.agentForwarding : false,
    environment: parseEnvironmentVariables(values.environment),
    jumpHostId: supportsJumpHosts ? values.jumpHostId || undefined : undefined,
    sftpRoot: supportsSftp ? resolveSftpRoot(values.sftpRoot, values.group) : "",
    snippetCount: currentHost?.snippetCount ?? 0,
    forwardingCount: currentHost?.forwardingCount ?? 0,
    createdAt: currentHost?.createdAt ?? now,
    updatedAt: now,
    lastConnectedAt: currentHost?.lastConnectedAt,
    // P2-DM1 batch 2: form-supplied identityId wins, then existing host
    // value, else undefined. Empty string from the form means "explicitly
    // unbound" — drop to undefined so the persisted record stays sparse.
    identityId: values.identityId?.trim()
      ? values.identityId.trim()
      : currentHost?.identityId,
  };
}

export function upsertHostCollection(
  hosts: HostRecord[],
  values: HostFormValues,
  hostId?: string
) {
  if (!hostId) {
    return sortHostCollection([...hosts, createHostRecord(values)]);
  }

  return sortHostCollection(
    hosts.map((host) => (host.id === hostId ? createHostRecord(values, host) : host))
  );
}

export function deleteHostFromCollection(hosts: HostRecord[], hostId: string) {
  return sortHostCollection(hosts.filter((host) => host.id !== hostId));
}

export function toggleHostFavoriteInCollection(hosts: HostRecord[], hostId: string) {
  return sortHostCollection(
    hosts.map((host) =>
      host.id === hostId ? { ...host, favorite: !host.favorite, updatedAt: new Date().toISOString() } : host
    )
  );
}

export function markHostConnectedInCollection(hosts: HostRecord[], hostId: string) {
  return sortHostCollection(
    hosts.map((host) =>
      host.id === hostId ? { ...host, lastConnectedAt: new Date().toISOString() } : host
    )
  );
}

export function assignKeyInCollection(
  hosts: HostRecord[],
  hostId: string,
  key: { label: string; privateKeyPath: string }
) {
  return sortHostCollection(
    hosts.map((host) =>
      host.id === hostId
        ? {
            ...host,
            authMethod: "privateKey",
            keyLabel: key.label,
            privateKeyPath: key.privateKeyPath,
            protocol: host.protocol,
            updatedAt: new Date().toISOString(),
          }
        : host
    )
  );
}

export function clearKeyInCollection(hosts: HostRecord[], privateKeyPath: string) {
  return sortHostCollection(
    hosts.map((host) =>
      host.privateKeyPath === privateKeyPath
        ? {
            ...host,
            keyLabel: "",
            privateKeyPath: "",
            updatedAt: new Date().toISOString(),
          }
        : host
    )
  );
}

/** Host credential binding captured before a key delete clears it. */
export interface HostKeyBinding {
  hostId: string;
  keyLabel: string;
}

/**
 * Hosts whose private-key path matches `privateKeyPath`: exactly the set
 * `clearKeyInCollection` will clear (including paths typed in the host
 * editor), so an Undo can put back what the delete took away.
 */
export function snapshotKeyBindings(
  hosts: HostRecord[],
  privateKeyPath: string
): HostKeyBinding[] {
  if (!privateKeyPath) {
    return [];
  }
  return hosts
    .filter((host) => host.privateKeyPath === privateKeyPath)
    .map((host) => ({ hostId: host.id, keyLabel: host.keyLabel }));
}

/**
 * Re-apply bindings captured by `snapshotKeyBindings`. A host is restored
 * only if it still exists and still has no key path, so edits made during
 * the undo window are never overwritten. Leaves `authMethod` alone, as the
 * clear did.
 */
export function restoreKeyBindingsInCollection(
  hosts: HostRecord[],
  privateKeyPath: string,
  bindings: HostKeyBinding[]
) {
  if (!privateKeyPath || bindings.length === 0) {
    return hosts;
  }
  const labelByHostId = new Map(bindings.map((binding) => [binding.hostId, binding.keyLabel]));
  return sortHostCollection(
    hosts.map((host) =>
      labelByHostId.has(host.id) && !host.privateKeyPath
        ? {
            ...host,
            keyLabel: labelByHostId.get(host.id) ?? "",
            privateKeyPath,
            updatedAt: new Date().toISOString(),
          }
        : host
    )
  );
}

export function collectHostGroups(hosts: HostRecord[]) {
  return Array.from(new Set(hosts.map((host) => host.group).filter(Boolean))).sort((left, right) =>
    left.localeCompare(right)
  );
}

export function collectHostTags(hosts: HostRecord[]) {
  return Array.from(new Set(hosts.flatMap((host) => host.tags))).sort((left, right) =>
    left.localeCompare(right)
  );
}

/**
 * Wipe a host's saved credentials from the Keychain. The browser runtime has
 * no Keychain, so this is a no-op there. A failed wipe must not block the
 * deletion, so the error is swallowed.
 */
export async function clearHostSecretsById(hostId: string): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    await clearNativeHostSecrets(hostId);
  } catch {
    // The record is already gone from the inventory; a failed Keychain wipe
    // cannot be surfaced to a user who no longer has the host.
  }
}

/**
 * Finalise a deletion: forget the pending cleanup, drop the stash if it still
 * belongs to this host, and wipe the Keychain unless the host exists again.
 */
function finalizeHostDeletion(
  deleted: HostRecord,
  get: () => HostsState,
  set: (update: (state: HostsState) => Partial<HostsState>) => void
) {
  const stillUsed = get().hosts.some((host) => host.id === deleted.id);
  set((state) => ({
    pendingDeletedHost: state.pendingDeletedHost?.id === deleted.id ? undefined : state.pendingDeletedHost,
    pendingSecretCleanupIds: state.pendingSecretCleanupIds.filter((entry) => entry !== deleted.id),
  }));
  if (!stillUsed) {
    void clearHostSecretsById(deleted.id);
  }
}

export function applyHostFilters(hosts: HostRecord[], filters: HostFilters) {
  const trimmedQuery = filters.query.trim().toLowerCase();

  return sortHostCollection(
    hosts.filter((host) => {
      if (filters.favoritesOnly && !host.favorite) {
        return false;
      }

      if (filters.activeGroup !== "all" && host.group !== filters.activeGroup) {
        return false;
      }

      if (filters.activeTag !== "all" && !host.tags.includes(filters.activeTag)) {
        return false;
      }

      if (!trimmedQuery) {
        return true;
      }

      return buildHostSearchText(host).includes(trimmedQuery);
    })
  );
}

export function sortHostCollection(hosts: HostRecord[]) {
  return [...hosts].map(normalizeHostRecord).sort((left, right) => {
    if (left.favorite !== right.favorite) {
      return left.favorite ? -1 : 1;
    }

    const leftActivity = left.lastConnectedAt ?? "";
    const rightActivity = right.lastConnectedAt ?? "";

    if (leftActivity !== rightActivity) {
      return rightActivity.localeCompare(leftActivity);
    }

    return left.label.localeCompare(right.label);
  });
}

interface HostsState {
  hosts: HostRecord[];
  /** Record removed by the most recent delete, pending expiry or undo. */
  pendingDeletedHost?: HostRecord;
  /**
   * Host ids whose Keychain wipe is deferred to the undo window's expiry.
   * Persisted, so a quit inside the window still wipes at the next start.
   */
  pendingSecretCleanupIds: string[];
  createHost: (values: HostFormValues) => string;
  updateHost: (hostId: string, values: HostFormValues) => string;
  deleteHost: (hostId: string) => void;
  /**
   * Restore the pending deleted host, but only if it is the one named by
   * `hostId`, so an Undo bound to an older deletion cannot restore a newer one.
   */
  restoreDeletedHost: (hostId: string) => HostRecord | undefined;
  /**
   * End the undo window now without restoring. Used when the inventory is
   * replaced (config import) while a delete is pending.
   */
  expirePendingDeletion: () => void;
  /**
   * Run the Keychain wipes a quit inside the undo window left behind. A host
   * that exists again is skipped, because its credentials are in use.
   */
  reconcilePendingCleanups: () => void;
  toggleFavorite: (hostId: string) => void;
  markConnected: (hostId: string) => void;
  setSnippetCounts: (counts: Record<string, number>) => void;
  assignKey: (hostId: string, key: { label: string; privateKeyPath: string }) => void;
  /**
   * Clear the key binding from every host whose private-key path matches.
   * Returns the bindings that were cleared so a delete can be undone.
   */
  clearKeyByPath: (privateKeyPath: string) => HostKeyBinding[];
  restoreKeyBindings: (privateKeyPath: string, bindings: HostKeyBinding[]) => void;
  /**
   * Rename a group across every host that currently belongs to it. Returns
   * the number of hosts that were touched. P2-DM2: this is the inline-
   * rename action invoked from `SidebarGroups`. No-op when `oldName` is
   * empty (the unbound state) or matches `newName`.
   */
  renameGroup: (oldName: string, newName: string) => number;
  /**
   * Drop a group by clearing `host.group` on every host that belongs to it.
   * Returns the number of hosts that were touched. P2-DM2: deleting a
   * group does not delete any hosts — it only unbinds them so they fall
   * into the "Ungrouped" bucket.
   */
  removeGroup: (groupName: string) => number;
  /**
   * Ensure the canonical local-shell host record exists in the inventory
   * and return it. T01: the sidebar "Local terminal" quick-launch needs
   * a stable record to hand to `launchHostSession`. Idempotent — only
   * creates the record if it isn't already present.
   */
  ensureLocalShellHost: () => HostRecord;
}

export const useHostsStore = create<HostsState>()(
  persist(
    (set, get) => ({
      hosts: demoWorkspace ? sortHostCollection(sampleHosts) : [],
      pendingSecretCleanupIds: [],
      createHost: (values) => {
        const host = createHostRecord(values);
        set((state) => ({
          hosts: sortHostCollection([...state.hosts, host]),
        }));
        useVaultSyncStore.getState().clearDeleted("hosts", host.id);
        return host.id;
      },
      updateHost: (hostId, values) => {
        set((state) => ({
          hosts: upsertHostCollection(state.hosts, values, hostId),
        }));
        useVaultSyncStore.getState().clearDeleted("hosts", hostId);
        return hostId;
      },
      // UX-19: soft delete with an undo window. The record leaves the
      // inventory at once and is stashed here. The Keychain wipe follows the
      // window's expiry unless Undo cancels it; the vault tombstone is
      // written now and cleared on undo.
      deleteHost: (hostId) => {
        const target = get().hosts.find((host) => host.id === hostId);
        if (!target) {
          return;
        }

        const finalize = (deleted: HostRecord) => finalizeHostDeletion(deleted, get, set);

        const stale = get().pendingDeletedHost;
        expireUndoWindowNow(UNDO_WINDOW_KEY, () => {
          if (stale) {
            finalize(stale);
          }
        });
        // The removal and the durable cleanup record are one state change, so
        // they are persisted together.
        set((state) => ({
          pendingDeletedHost: target,
          pendingSecretCleanupIds: Array.from(new Set([...state.pendingSecretCleanupIds, hostId])),
          hosts: deleteHostFromCollection(state.hosts, hostId),
        }));
        useVaultSyncStore.getState().markDeleted("hosts", hostId);
        startUndoWindow(UNDO_WINDOW_KEY, UNDO_WINDOW_MS, () => finalize(target));
      },
      restoreDeletedHost: (hostId) => {
        const stash = get().pendingDeletedHost;
        if (!stash || stash.id !== hostId) {
          return undefined;
        }
        if (get().hosts.some((host) => host.id === stash.id)) {
          // The inventory already has this id (e.g. an import brought it
          // back): restoring would duplicate it.
          get().expirePendingDeletion();
          return undefined;
        }
        cancelUndoWindow(UNDO_WINDOW_KEY);
        const restored = {
          ...stash,
          updatedAt: restoredUpdatedAt("hosts", stash.id, stash.updatedAt),
        };
        useVaultSyncStore.getState().clearDeleted("hosts", stash.id);
        set((state) => ({
          pendingDeletedHost: undefined,
          pendingSecretCleanupIds: state.pendingSecretCleanupIds.filter((entry) => entry !== stash.id),
          hosts: sortHostCollection([...state.hosts, restored]),
        }));
        return restored;
      },
      expirePendingDeletion: () => {
        const stash = get().pendingDeletedHost;
        if (!stash) {
          return;
        }
        cancelUndoWindow(UNDO_WINDOW_KEY);
        finalizeHostDeletion(stash, get, set);
      },
      reconcilePendingCleanups: () => {
        // A live undo window owns its own id; leave that one alone.
        const live = get().pendingDeletedHost?.id;
        const due = get().pendingSecretCleanupIds.filter((entry) => entry !== live);
        if (due.length === 0) {
          return;
        }
        const inUse = new Set(get().hosts.map((host) => host.id));
        set((state) => ({
          pendingSecretCleanupIds: state.pendingSecretCleanupIds.filter((entry) => !due.includes(entry)),
        }));
        for (const hostId of due) {
          if (!inUse.has(hostId)) {
            void clearHostSecretsById(hostId);
          }
        }
      },
      toggleFavorite: (hostId) =>
        set((state) => ({
          hosts: toggleHostFavoriteInCollection(state.hosts, hostId),
        })),
      markConnected: (hostId) =>
        set((state) => ({
          hosts: markHostConnectedInCollection(state.hosts, hostId),
        })),
      setSnippetCounts: (counts) =>
        set((state) => ({
          hosts: sortHostCollection(
            state.hosts.map((host) => ({
              ...host,
              snippetCount: counts[host.id] ?? 0,
            }))
          ),
        })),
      assignKey: (hostId, key) =>
        set((state) => ({
          hosts: assignKeyInCollection(state.hosts, hostId, key),
        })),
      clearKeyByPath: (privateKeyPath) => {
        const bindings = snapshotKeyBindings(get().hosts, privateKeyPath);
        if (bindings.length > 0) {
          set((state) => ({
            hosts: clearKeyInCollection(state.hosts, privateKeyPath),
          }));
        }
        return bindings;
      },
      restoreKeyBindings: (privateKeyPath, bindings) =>
        set((state) => ({
          hosts: restoreKeyBindingsInCollection(state.hosts, privateKeyPath, bindings),
        })),
      renameGroup: (oldName, newName) => {
        const trimmedOld = oldName.trim();
        const trimmedNew = newName.trim();
        if (!trimmedOld || trimmedOld === trimmedNew) {
          return 0;
        }
        let touched = 0;
        const now = new Date().toISOString();
        set((state) => ({
          hosts: sortHostCollection(
            state.hosts.map((host) => {
              if (host.group !== trimmedOld) {
                return host;
              }
              touched += 1;
              return { ...host, group: trimmedNew, updatedAt: now };
            })
          ),
        }));
        return touched;
      },
      removeGroup: (groupName) => {
        const trimmed = groupName.trim();
        if (!trimmed) {
          return 0;
        }
        let touched = 0;
        const now = new Date().toISOString();
        set((state) => ({
          hosts: sortHostCollection(
            state.hosts.map((host) => {
              if (host.group !== trimmed) {
                return host;
              }
              touched += 1;
              return { ...host, group: "", updatedAt: now };
            })
          ),
        }));
        return touched;
      },
      ensureLocalShellHost: (): HostRecord => {
        // Idempotent — returns the existing record if present, otherwise
        // creates a fresh canonical local-shell HostRecord and persists
        // it. T01: the sidebar quick-launch needs a stable handle. We
        // compute the return value from inside the `set` callback so
        // tsc can infer the store type without a self-reference cycle.
        const slot: { record: HostRecord | null; created: boolean } = {
          record: null,
          created: false,
        };
        set((state) => {
          const localShell = createLocalShellHostRecord();
          const groups = useGroupSettingsStore.getState().groupSettings;
          const isPlainLocalShell = (host: HostRecord) => {
            if (host.protocol !== "localShell") return false;
            const effectiveHost = applyGroupSettings(host, groupSettingsFor(groups, host.group));
            return !effectiveHost.jumpHostId && Object.entries(effectiveHost.environment).every(
              ([key, value]) => localShell.environment[key] === value,
            );
          };
          let id = LOCAL_SHELL_HOST_ID;
          let existing = state.hosts.find((host) => host.id === id);
          // Keep any user-edited profile intact and use an unmodified shell for quick launch.
          for (let suffix = 2; existing && !isPlainLocalShell(existing); suffix += 1) {
            id = `${LOCAL_SHELL_HOST_ID}-${suffix}`;
            existing = state.hosts.find((host) => host.id === id);
          }
          if (existing) {
            slot.record = existing;
            return state;
          }
          const fresh = {
            ...localShell,
            id,
            group: isPlainLocalShell(localShell) ? localShell.group : "",
          };
          slot.record = fresh;
          slot.created = true;
          return {
            hosts: sortHostCollection([...state.hosts, fresh]),
          };
        });
        if (!slot.record) {
          // Defensive — zustand runs the callback synchronously, so
          // slot.record must be assigned by this point. If not, we have
          // bigger problems than a thrown error.
          throw new Error("ensureLocalShellHost: result not assigned");
        }
        if (slot.created) {
          useVaultSyncStore.getState().clearDeleted("hosts", slot.record.id);
        }
        return slot.record;
      },
    }),
    {
      name: "terminal-workspace-hosts",
      skipHydration: isTauriRuntime(),
      version: 2,
      storage: createJSONStorage(() => createTermsnipStorage("terminal-workspace-hosts", { requireNativeRead: true })),
      migrate: (persistedState) => {
        const state = persistedState as Partial<HostsState> | undefined;

        return {
          ...state,
          hosts: sortHostCollection(state?.hosts ?? []),
        };
      },
      // UX-19: the undo stash is session-only, but the pending Keychain
      // cleanups are persisted so they survive quitting inside the window.
      partialize: (state) => ({
        hosts: state.hosts,
        pendingSecretCleanupIds: state.pendingSecretCleanupIds,
      }),
      merge: (persistedState, currentState) => {
        const persistedHosts =
          (persistedState as Partial<HostsState> | undefined)?.hosts ?? currentState.hosts;
        const persistedCleanups = (persistedState as Partial<HostsState> | undefined)
          ?.pendingSecretCleanupIds;

        return {
          ...currentState,
          ...(persistedState as Partial<HostsState>),
          hosts: sortHostCollection(persistedHosts),
          pendingSecretCleanupIds: Array.isArray(persistedCleanups) ? persistedCleanups : [],
          // The stash is deliberately not persisted: a host deleted before a
          // quit is gone for good, and only its Keychain wipe is still owed.
          pendingDeletedHost: undefined,
        };
      },
      onRehydrateStorage: () => () => {
        // Run after the store is assigned (hydration may finish synchronously).
        setTimeout(() => useHostsStore.getState().reconcilePendingCleanups(), 0);
      },
    }
  )
);
