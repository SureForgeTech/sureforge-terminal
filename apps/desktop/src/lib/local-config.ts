import { useConnectionSecretPromptStore } from "../store/connection-secret-prompt-store";
import { forgetCachedConnectionSecrets } from "../store/connection-secrets-store";
import { sortHostCollection, useHostsStore } from "../store/hosts-store";
import { useAppStore } from "../store/app-store";
import { useIdentitiesStore } from "../store/identities-store";
import { useKeysStore } from "../store/keys-store";
import { useKnownHostsStore } from "../store/known-hosts-store";
import { useSessionsStore } from "../store/sessions-store";
import { useSnippetsStore } from "../store/snippets-store";
import { useTransfersStore } from "../store/transfers-store";
import {
  compactDeletionMap,
  useVaultSyncStore,
  VAULT_TOMBSTONE_MAX_FUTURE_SKEW_MS,
  VAULT_TOMBSTONE_RETENTION_DAYS,
  type VaultDeletionEntry,
  type VaultDeletionMap,
} from "../store/vault-sync-store";
import { dismissUndoToast } from "./undo-toast";
import type { HostRecord } from "../types/host";
import type { IdentityRecord } from "../types/identity";
import type { KeyRecord } from "../types/key";
import type { KnownHostRecord } from "../types/known-host";
import type { SnippetRecord } from "../types/snippet";

interface LocalVaultMetadata {
  schema: "local-first-vault";
  vaultId: string;
  sourceDeviceId: string;
  snapshotId: string;
  baseSnapshotId: string | null;
}

export interface LocalConfigBundle {
  // #115: the app identifier moved from "TermSnip" to "term-snip"
  // with a version bump to 5. #451: it moved again to "terminal-workspace"
  // with a version bump to 6. Legacy "term-snip" bundles (v5) and "TermSnip"
  // bundles (v1–v4) still import — the field is migrated forward on read.
  app: "terminal-workspace";
  version: 6;
  exportedAt: string;
  vault: LocalVaultMetadata;
  hosts: HostRecord[];
  keys: KeyRecord[];
  snippets: SnippetRecord[];
  knownHosts: KnownHostRecord[];
  /**
   * M13 (#95): reusable identities now travel in the bundle so a
   * cross-machine export → import preserves the host↔identity bindings.
   * Older bundles (v1–v3) have no identities array; they import as [].
   */
  identities: IdentityRecord[];
  deletions: VaultDeletionMap;
}

/**
 * #451: the v5 bundle — structurally identical to v6 except the legacy
 * `app: "term-snip"` field and version number. Imported as-is and migrated
 * forward; no data transformation is needed.
 */
interface Version5LocalConfigBundle {
  app: "term-snip";
  version: 5;
  exportedAt: string;
  vault: LocalVaultMetadata;
  hosts: HostRecord[];
  keys: KeyRecord[];
  snippets: SnippetRecord[];
  knownHosts: KnownHostRecord[];
  identities: IdentityRecord[];
  deletions: VaultDeletionMap;
}

/**
 * #115: the v4 bundle — structurally identical to v6 except the legacy
 * `app: "TermSnip"` field and version number. Imported as-is and migrated
 * forward; no data transformation is needed.
 */
interface Version4LocalConfigBundle {
  app: "TermSnip";
  version: 4;
  exportedAt: string;
  vault: LocalVaultMetadata;
  hosts: HostRecord[];
  keys: KeyRecord[];
  snippets: SnippetRecord[];
  knownHosts: KnownHostRecord[];
  identities: IdentityRecord[];
  deletions: VaultDeletionMap;
}

/** The pre-#95 bundle shape — vault + deletions, no identity records. */
interface Version3LocalConfigBundle {
  app: "TermSnip";
  version: 3;
  exportedAt: string;
  vault: LocalVaultMetadata;
  hosts: HostRecord[];
  keys: KeyRecord[];
  snippets: SnippetRecord[];
  knownHosts: KnownHostRecord[];
  deletions: VaultDeletionMap;
}

interface LegacyLocalConfigBundle {
  app: "TermSnip";
  version: 1;
  exportedAt: string;
  hosts: HostRecord[];
  keys: KeyRecord[];
  snippets: SnippetRecord[];
  knownHosts: KnownHostRecord[];
}

interface Version2LocalConfigBundle {
  app: "TermSnip";
  version: 2;
  exportedAt: string;
  vault: LocalVaultMetadata;
  hosts: HostRecord[];
  keys: KeyRecord[];
  snippets: SnippetRecord[];
  knownHosts: KnownHostRecord[];
}

export type LocalConfigImportStrategy =
  | "legacy"
  | "same_snapshot"
  | "fast_forward"
  | "divergent"
  | "adopt_vault";

export interface LocalConfigImportAnalysis {
  strategy: LocalConfigImportStrategy;
  hostCount: number;
  keyCount: number;
  snippetCount: number;
  knownHostCount: number;
  identityCount: number;
  currentVaultId: string;
  currentDeviceId: string;
  currentSnapshotId: string | null;
  importedVaultId: string | null;
  importedDeviceId: string | null;
  importedSnapshotId: string | null;
  importedBaseSnapshotId: string | null;
  mergePlan: LocalConfigMergePlan | null;
}

interface PreparedLocalConfigImport {
  bundle: ImportedLocalConfigBundle;
  analysis: LocalConfigImportAnalysis;
}

interface LocalConfigMergeSection {
  added: number;
  updated: number;
  removed: number;
  retainedLocal: number;
  unchanged: number;
  conflicts: number;
  conflictingIds: string[];
}

interface LocalConfigMergePlan {
  applicable: boolean;
  hasConflicts: boolean;
  hosts: LocalConfigMergeSection;
  keys: LocalConfigMergeSection;
  snippets: LocalConfigMergeSection;
  knownHosts: LocalConfigMergeSection;
  identities: LocalConfigMergeSection;
}

interface PreparedLocalConfigCollections {
  hosts: HostRecord[];
  keys: KeyRecord[];
  snippets: SnippetRecord[];
  knownHosts: KnownHostRecord[];
  identities: IdentityRecord[];
}

interface PreparedLocalConfigDeletions {
  hosts: VaultDeletionEntry[];
  keys: VaultDeletionEntry[];
  snippets: VaultDeletionEntry[];
  knownHosts: VaultDeletionEntry[];
  /** P2-DM1: identity tombstones. Defaults to [] when an older bundle
   *  without this collection is imported. */
  identities: VaultDeletionEntry[];
}

interface MergeResult<T> {
  records: T[];
  section: LocalConfigMergeSection;
}

type ImportedLocalConfigBundle =
  | LocalConfigBundle
  | Version5LocalConfigBundle
  | Version4LocalConfigBundle
  | Version3LocalConfigBundle
  | Version2LocalConfigBundle
  | LegacyLocalConfigBundle;

interface ApplyLocalConfigOptions {
  mode?: "replace" | "merge";
  conflictResolution?: "keep-local" | "prefer-imported";
}

function sortKeys(keys: KeyRecord[]) {
  return [...keys].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

function sortSnippets(snippets: SnippetRecord[]) {
  return [...snippets].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

function sortKnownHosts(knownHosts: KnownHostRecord[]) {
  return [...knownHosts].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

function sortIdentities(identities: IdentityRecord[]) {
  return [...identities].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

function createEmptyMergeSection(): LocalConfigMergeSection {
  return {
    added: 0,
    updated: 0,
    removed: 0,
    retainedLocal: 0,
    unchanged: 0,
    conflicts: 0,
    conflictingIds: [],
  };
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  }

  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left.localeCompare(right)
    );
    return `{${entries
      .map(([key, entryValue]) => `${JSON.stringify(key)}:${stableSerialize(entryValue)}`)
      .join(",")}}`;
  }

  return JSON.stringify(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isHostArray(value: unknown): value is HostRecord[] {
  return Array.isArray(value);
}

function isKeyArray(value: unknown): value is KeyRecord[] {
  return Array.isArray(value);
}

function isSnippetArray(value: unknown): value is SnippetRecord[] {
  return Array.isArray(value);
}

function isKnownHostArray(value: unknown): value is KnownHostRecord[] {
  return Array.isArray(value);
}

function isIdentityArray(value: unknown): value is IdentityRecord[] {
  return Array.isArray(value);
}

function isDeletionArray(value: unknown): value is VaultDeletionEntry[] {
  return Array.isArray(value);
}

function normalizeDeletions(deletions?: Partial<VaultDeletionMap> | null): PreparedLocalConfigDeletions {
  const compacted = compactDeletionMap({
    hosts: isDeletionArray(deletions?.hosts)
      ? deletions.hosts.filter(
          (entry): entry is VaultDeletionEntry =>
            isRecord(entry) &&
            typeof entry.id === "string" &&
            typeof entry.deletedAt === "string"
        )
      : [],
    keys: isDeletionArray(deletions?.keys)
      ? deletions.keys.filter(
          (entry): entry is VaultDeletionEntry =>
            isRecord(entry) &&
            typeof entry.id === "string" &&
            typeof entry.deletedAt === "string"
        )
      : [],
    snippets: isDeletionArray(deletions?.snippets)
      ? deletions.snippets.filter(
          (entry): entry is VaultDeletionEntry =>
            isRecord(entry) &&
            typeof entry.id === "string" &&
            typeof entry.deletedAt === "string"
        )
      : [],
    knownHosts: isDeletionArray(deletions?.knownHosts)
      ? deletions.knownHosts.filter(
          (entry): entry is VaultDeletionEntry =>
            isRecord(entry) &&
            typeof entry.id === "string" &&
            typeof entry.deletedAt === "string"
        )
      : [],
    identities: isDeletionArray(deletions?.identities)
      ? deletions.identities.filter(
          (entry): entry is VaultDeletionEntry =>
            isRecord(entry) &&
            typeof entry.id === "string" &&
            typeof entry.deletedAt === "string"
        )
      : [],
  });

  return {
    hosts: compacted.hosts,
    keys: compacted.keys,
    snippets: compacted.snippets,
    knownHosts: compacted.knownHosts,
    identities: compacted.identities,
  };
}

function prepareImportedCollections(
  importedBundle: ImportedLocalConfigBundle,
  hostIds?: Set<string>
): PreparedLocalConfigCollections {
  const importedHosts = sortHostCollection(importedBundle.hosts);
  const importedHostIds = hostIds ?? new Set(importedHosts.map((host) => host.id));
  const importedKeys = sortKeys(
    importedBundle.keys.map((key) => ({
      ...key,
      assignedHostIds: key.assignedHostIds.filter((hostId) => importedHostIds.has(hostId)),
    }))
  );
  const importedSnippets = sortSnippets(
    importedBundle.snippets.map((snippet) => ({
      ...snippet,
      targetHostIds: snippet.targetHostIds.filter((hostId) => importedHostIds.has(hostId)),
    }))
  );
  const importedKnownHosts = sortKnownHosts(importedBundle.knownHosts);
  // M13 (#95): identity records only exist in v4+ bundles. Older bundles
  // import as an empty set — the identities store's own migration still
  // re-derives identities from the imported hosts, so nothing is lost
  // beyond user-edited labels (which is exactly what v4 now preserves).
  const importedIdentities =
    (importedBundle.version === 4 ||
      importedBundle.version === 5 ||
      importedBundle.version === 6) &&
    isIdentityArray(importedBundle.identities)
      ? sortIdentities(importedBundle.identities)
      : [];

  return {
    hosts: importedHosts,
    keys: importedKeys,
    snippets: importedSnippets,
    knownHosts: importedKnownHosts,
    identities: importedIdentities,
  };
}

function prepareImportedDeletions(
  importedBundle: ImportedLocalConfigBundle
): PreparedLocalConfigDeletions {
  if (
    (importedBundle.version !== 3 &&
      importedBundle.version !== 4 &&
      importedBundle.version !== 5 &&
      importedBundle.version !== 6) ||
    !("deletions" in importedBundle)
  ) {
    return normalizeDeletions();
  }

  return normalizeDeletions(importedBundle.deletions);
}

function getImportedVaultMetadata(importedBundle: ImportedLocalConfigBundle): LocalVaultMetadata | null {
  if (
    (importedBundle.version === 2 ||
      importedBundle.version === 3 ||
      importedBundle.version === 4 ||
      importedBundle.version === 5 ||
      importedBundle.version === 6) &&
    importedBundle.vault?.schema === "local-first-vault"
  ) {
    return importedBundle.vault;
  }

  return null;
}

function unionDeletionEntries(
  localEntries: VaultDeletionEntry[],
  importedEntries: VaultDeletionEntry[]
): VaultDeletionEntry[] {
  const byId = new Map<string, VaultDeletionEntry>();

  for (const entry of [...localEntries, ...importedEntries]) {
    const existing = byId.get(entry.id);
    if (!existing || Date.parse(entry.deletedAt) > Date.parse(existing.deletedAt)) {
      byId.set(entry.id, entry);
    }
  }

  return [...byId.values()];
}

function mergeDeletionEntries(
  localEntries: VaultDeletionEntry[],
  importedEntries: VaultDeletionEntry[],
  survivingIds: Set<string>
) {
  const mergedById = new Map<string, VaultDeletionEntry>();

  for (const entry of [...localEntries, ...importedEntries]) {
    if (survivingIds.has(entry.id)) {
      continue;
    }

    const existing = mergedById.get(entry.id);
    if (!existing || entry.deletedAt > existing.deletedAt) {
      mergedById.set(entry.id, entry);
    }
  }

  return [...mergedById.values()].sort((left, right) => right.deletedAt.localeCompare(left.deletedAt));
}

function buildAppliedDeletionMap(
  mode: "replace" | "merge",
  importedDeletions: PreparedLocalConfigDeletions,
  appliedCollections: PreparedLocalConfigCollections
): VaultDeletionMap {
  if (mode === "replace") {
    return importedDeletions;
  }

  const localDeletions = useVaultSyncStore.getState().deletions;
  const survivingHostIds = new Set(appliedCollections.hosts.map((record) => record.id));
  const survivingKeyIds = new Set(appliedCollections.keys.map((record) => record.id));
  const survivingSnippetIds = new Set(appliedCollections.snippets.map((record) => record.id));
  const survivingKnownHostIds = new Set(appliedCollections.knownHosts.map((record) => record.id));
  const survivingIdentityIds = new Set(appliedCollections.identities.map((record) => record.id));

  return {
    hosts: mergeDeletionEntries(localDeletions.hosts, importedDeletions.hosts, survivingHostIds),
    keys: mergeDeletionEntries(localDeletions.keys, importedDeletions.keys, survivingKeyIds),
    snippets: mergeDeletionEntries(localDeletions.snippets, importedDeletions.snippets, survivingSnippetIds),
    knownHosts: mergeDeletionEntries(
      localDeletions.knownHosts,
      importedDeletions.knownHosts,
      survivingKnownHostIds
    ),
    // M13 (#95): identities now ship in the v4 bundle and have a real
    // applied collection, so a deletion is only retained when the id
    // didn't survive the merge — same surviving-id filter as every
    // other collection.
    identities: mergeDeletionEntries(
      localDeletions.identities,
      importedDeletions.identities,
      survivingIdentityIds
    ),
  };
}

// Parse a write-event timestamp for merge ordering. Returns null when the
// value is missing or unparseable, so the merge can refuse to order on it
// instead of silently picking a winner.
function parseMergeEventTime(value: unknown): number | null {
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

type MergeWriteEventKind = "local" | "imported" | "deletion";

// Decide which write event wins a contest between the local record, the
// imported copy and the tombstone. The newest event wins. A tie at the top,
// or any missing/unparseable timestamp, is reported as a conflict so a
// record is never silently deleted or overwritten on incomplete ordering
// information — the local record may be newer than both the tombstone and
// the imported copy.
function resolveMergeWriteContest(
  events: { kind: MergeWriteEventKind; time: number | null }[]
): { outcome: "win"; winner: MergeWriteEventKind } | { outcome: "conflict" } {
  if (events.some((event) => event.time === null)) {
    return { outcome: "conflict" };
  }

  const newestTime = Math.max(...events.map((event) => event.time as number));
  const winners = events.filter((event) => event.time === newestTime);
  if (winners.length !== 1) {
    return { outcome: "conflict" };
  }

  return { outcome: "win", winner: winners[0].kind };
}

function mergeCollection<T extends { id: string; updatedAt: string }>(
  localRecords: T[],
  importedRecords: T[],
  sortRecords: (records: T[]) => T[],
  deletions: VaultDeletionEntry[] = [],
  conflictResolution: "block" | "keep-local" | "prefer-imported" = "block"
): MergeResult<T> {
  const section = createEmptyMergeSection();
  const mergedRecords: T[] = [];
  const localById = new Map(localRecords.map((record) => [record.id, record]));
  const importedById = new Map(importedRecords.map((record) => [record.id, record]));
  const deletionById = new Map(deletions.map((entry) => [entry.id, entry]));
  const allIds = new Set([...localById.keys(), ...importedById.keys()]);

  for (const id of allIds) {
    const localRecord = localById.get(id);
    const importedRecord = importedById.get(id);
    const deletion = deletionById.get(id);

    if (deletion) {
      // A tombstone is a write event at deletedAt, and it competes with the
      // local edit and the imported copy: the newest of all three wins. A
      // tie at the top — or any missing/unparseable timestamp — surfaces as
      // a conflict, never a silent deletion, because the local record may
      // be newer than both the tombstone and the imported copy.
      //
      // A local copy and an imported copy that are byte-identical are one
      // write event, not two: their agreement is not a disagreement, so an
      // older tombstone must not be reported as a conflict against a record
      // the merge would leave exactly as it is.
      const identicalCopies =
        localRecord !== undefined &&
        importedRecord !== undefined &&
        stableSerialize(localRecord) === stableSerialize(importedRecord);
      const contest = resolveMergeWriteContest([
        ...(localRecord
          ? [{ kind: "local" as const, time: parseMergeEventTime(localRecord.updatedAt) }]
          : []),
        ...(importedRecord && !identicalCopies
          ? [{ kind: "imported" as const, time: parseMergeEventTime(importedRecord.updatedAt) }]
          : []),
        { kind: "deletion", time: parseMergeEventTime(deletion.deletedAt) },
      ]);

      if (contest.outcome === "win" && contest.winner === "deletion") {
        // The store holding no record for this id means the deletion already
        // happened: the tombstone only stops the bundle's copy from being
        // added, so the preview must not claim a removal.
        if (localRecord) {
          section.removed += 1;
        } else {
          section.unchanged += 1;
        }
        continue;
      }

      if (contest.outcome === "win" && contest.winner === "imported" && importedRecord) {
        // identicalCopies never reaches here: with two identical copies the
        // contest is one record event against the tombstone, so only "local"
        // or "deletion" can win.
        mergedRecords.push(importedRecord);
        section.updated += 1;
        continue;
      }

      if (contest.outcome === "win" && contest.winner === "local" && localRecord) {
        mergedRecords.push(localRecord);
        if (identicalCopies) {
          section.unchanged += 1;
        } else {
          section.retainedLocal += 1;
        }
        continue;
      }

      // Conflict: the tombstone tied with, or cannot be ordered against, a
      // live record. Under "prefer-imported" the imported copy wins when the
      // bundle carries one; a bundle that carries no copy of the record has
      // nothing to prefer, so the local record survives. Otherwise the local
      // record survives and the caller's block/prompt decides.
      section.conflicts += 1;
      section.conflictingIds.push(id);

      if (conflictResolution === "prefer-imported") {
        if (importedRecord) {
          mergedRecords.push(importedRecord);
        } else if (localRecord) {
          mergedRecords.push(localRecord);
        }
        continue;
      }

      if (localRecord) {
        mergedRecords.push(localRecord);
      }
      continue;
    }

    if (!localRecord && importedRecord) {
      mergedRecords.push(importedRecord);
      section.added += 1;
      continue;
    }

    if (localRecord && !importedRecord) {
      mergedRecords.push(localRecord);
      section.retainedLocal += 1;
      continue;
    }

    if (!localRecord || !importedRecord) {
      continue;
    }

    if (stableSerialize(localRecord) === stableSerialize(importedRecord)) {
      mergedRecords.push(localRecord);
      section.unchanged += 1;
      continue;
    }

    if (importedRecord.updatedAt > localRecord.updatedAt) {
      mergedRecords.push(importedRecord);
      section.updated += 1;
      continue;
    }

    if (importedRecord.updatedAt < localRecord.updatedAt) {
      mergedRecords.push(localRecord);
      section.retainedLocal += 1;
      continue;
    }

    section.conflicts += 1;
    section.conflictingIds.push(id);

    if (conflictResolution === "prefer-imported") {
      mergedRecords.push(importedRecord);
      continue;
    }

    mergedRecords.push(localRecord);
  }

  return {
    records: sortRecords(mergedRecords),
    section,
  };
}

// Stored tombstones reach a merge exactly as an older build left them on
// disk: every write path compacts them, rehydration does not. Apply the
// store's own date policy to the read — a date outside the retention window
// or past the clock-skew tolerance is not evidence of a deletion, so it must
// not win a contest for its id — but keep a date nothing can read, so it
// still surfaces as a conflict instead of silently resurrecting a record.
function readStoredDeletions(): VaultDeletionMap {
  const stored = useVaultSyncStore.getState().deletions;
  const now = Date.now();
  const oldestAllowed = now - VAULT_TOMBSTONE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const newestAllowed = now + VAULT_TOMBSTONE_MAX_FUTURE_SKEW_MS;
  const dateChecked = (entries: VaultDeletionEntry[]) =>
    entries.filter((entry) => {
      const deletedAtMs = Date.parse(entry.deletedAt);
      if (Number.isNaN(deletedAtMs)) {
        return true;
      }
      return deletedAtMs >= oldestAllowed && deletedAtMs <= newestAllowed;
    });

  return {
    hosts: dateChecked(stored.hosts),
    keys: dateChecked(stored.keys),
    snippets: dateChecked(stored.snippets),
    knownHosts: dateChecked(stored.knownHosts),
    identities: dateChecked(stored.identities),
  };
}

function buildMergePlan(
  localCollections: PreparedLocalConfigCollections,
  importedCollections: PreparedLocalConfigCollections,
  importedDeletions: PreparedLocalConfigDeletions
): LocalConfigMergePlan {
  // Stored tombstones are date-checked before they are allowed to order a
  // merge, so a far-future one an older build wrote cannot win every contest
  // for its id. See readStoredDeletions.
  const localDeletions = readStoredDeletions();
  const mergedHosts = mergeCollection(
    localCollections.hosts,
    importedCollections.hosts,
    sortHostCollection,
    unionDeletionEntries(localDeletions.hosts, importedDeletions.hosts)
  );
  const mergedHostIds = new Set(mergedHosts.records.map((host) => host.id));
  const normalizedLocalKeys = sortKeys(
    localCollections.keys.map((key) => ({
      ...key,
      assignedHostIds: key.assignedHostIds.filter((hostId) => mergedHostIds.has(hostId)),
    }))
  );
  const normalizedImportedKeys = sortKeys(
    importedCollections.keys.map((key) => ({
      ...key,
      assignedHostIds: key.assignedHostIds.filter((hostId) => mergedHostIds.has(hostId)),
    }))
  );
  const normalizedLocalSnippets = sortSnippets(
    localCollections.snippets.map((snippet) => ({
      ...snippet,
      targetHostIds: snippet.targetHostIds.filter((hostId) => mergedHostIds.has(hostId)),
    }))
  );
  const normalizedImportedSnippets = sortSnippets(
    importedCollections.snippets.map((snippet) => ({
      ...snippet,
      targetHostIds: snippet.targetHostIds.filter((hostId) => mergedHostIds.has(hostId)),
    }))
  );
  const mergedKeys = mergeCollection(
    normalizedLocalKeys,
    normalizedImportedKeys,
    sortKeys,
    unionDeletionEntries(localDeletions.keys, importedDeletions.keys)
  );
  const mergedSnippets = mergeCollection(
    normalizedLocalSnippets,
    normalizedImportedSnippets,
    sortSnippets,
    unionDeletionEntries(localDeletions.snippets, importedDeletions.snippets)
  );
  const mergedKnownHosts = mergeCollection(
    localCollections.knownHosts,
    importedCollections.knownHosts,
    sortKnownHosts,
    unionDeletionEntries(localDeletions.knownHosts, importedDeletions.knownHosts)
  );
  const mergedIdentities = mergeCollection(
    localCollections.identities,
    importedCollections.identities,
    sortIdentities,
    unionDeletionEntries(localDeletions.identities, importedDeletions.identities)
  );
  const hasConflicts =
    mergedHosts.section.conflicts > 0 ||
    mergedKeys.section.conflicts > 0 ||
    mergedSnippets.section.conflicts > 0 ||
    mergedKnownHosts.section.conflicts > 0 ||
    mergedIdentities.section.conflicts > 0;

  return {
    applicable: true,
    hasConflicts,
    hosts: mergedHosts.section,
    keys: mergedKeys.section,
    snippets: mergedSnippets.section,
    knownHosts: mergedKnownHosts.section,
    identities: mergedIdentities.section,
  };
}

function mergePreparedCollections(
  localCollections: PreparedLocalConfigCollections,
  importedCollections: PreparedLocalConfigCollections,
  importedDeletions: PreparedLocalConfigDeletions,
  conflictResolution: "block" | "keep-local" | "prefer-imported" = "block"
) {
  // Stored tombstones participate in the merge: a record deleted on this
  // device must not come back just because the imported bundle was exported
  // before the deletion happened. They are date-checked on the way in, for
  // the same reason buildMergePlan is: a stored tombstone an older build
  // wrote outside the window the store allows is not evidence of a deletion.
  const localDeletions = readStoredDeletions();
  const mergedHosts = mergeCollection(
    localCollections.hosts,
    importedCollections.hosts,
    sortHostCollection,
    unionDeletionEntries(localDeletions.hosts, importedDeletions.hosts),
    conflictResolution
  );
  const mergedHostIds = new Set(mergedHosts.records.map((host) => host.id));
  const mergedKeys = mergeCollection(
    sortKeys(
      localCollections.keys.map((key) => ({
        ...key,
        assignedHostIds: key.assignedHostIds.filter((hostId) => mergedHostIds.has(hostId)),
      }))
    ),
    sortKeys(
      importedCollections.keys.map((key) => ({
        ...key,
        assignedHostIds: key.assignedHostIds.filter((hostId) => mergedHostIds.has(hostId)),
      }))
    ),
    sortKeys,
    unionDeletionEntries(localDeletions.keys, importedDeletions.keys),
    conflictResolution
  );
  const mergedSnippets = mergeCollection(
    sortSnippets(
      localCollections.snippets.map((snippet) => ({
        ...snippet,
        targetHostIds: snippet.targetHostIds.filter((hostId) => mergedHostIds.has(hostId)),
      }))
    ),
    sortSnippets(
      importedCollections.snippets.map((snippet) => ({
        ...snippet,
        targetHostIds: snippet.targetHostIds.filter((hostId) => mergedHostIds.has(hostId)),
      }))
    ),
    sortSnippets,
    unionDeletionEntries(localDeletions.snippets, importedDeletions.snippets),
    conflictResolution
  );
  const mergedKnownHosts = mergeCollection(
    localCollections.knownHosts,
    importedCollections.knownHosts,
    sortKnownHosts,
    unionDeletionEntries(localDeletions.knownHosts, importedDeletions.knownHosts),
    conflictResolution
  );
  const mergedIdentities = mergeCollection(
    localCollections.identities,
    importedCollections.identities,
    sortIdentities,
    unionDeletionEntries(localDeletions.identities, importedDeletions.identities),
    conflictResolution
  );

  return {
    hosts: mergedHosts,
    keys: mergedKeys,
    snippets: mergedSnippets,
    knownHosts: mergedKnownHosts,
    identities: mergedIdentities,
  };
}

export function buildLocalConfigBundle(): LocalConfigBundle {
  const appState = useAppStore.getState();

  // M13 (#95): the v4 bundle carries reusable identity records so a
  // cross-machine export → import preserves user-edited identity labels
  // and the host↔identity bindings. Prior versions relied on the
  // identities-store migration re-deriving identities from hosts, which
  // lost any manual edits. Older bundles still import cleanly (identities
  // default to []).
  //
  // KeyRecord.comment IS preserved through export/import — it's a field on
  // the type that the keys array carries verbatim (M14 / #96 needs no
  // separate handling).
  return {
    app: "terminal-workspace",
    version: 6,
    exportedAt: new Date().toISOString(),
    vault: {
      schema: "local-first-vault",
      vaultId: appState.vaultId,
      sourceDeviceId: appState.deviceId,
      snapshotId: crypto.randomUUID(),
      baseSnapshotId: appState.lastAppliedSnapshotId,
    },
    hosts: useHostsStore.getState().hosts,
    keys: useKeysStore.getState().keys,
    snippets: useSnippetsStore.getState().snippets,
    knownHosts: useKnownHostsStore.getState().knownHosts,
    identities: useIdentitiesStore.getState().identities,
    deletions: compactDeletionMap(useVaultSyncStore.getState().deletions),
  };
}

function parseImportedLocalConfigBundle(bundle: unknown): PreparedLocalConfigImport {
  if (!isRecord(bundle)) {
    throw new Error("Config import failed: file does not contain a JSON object.");
  }

  // #115/#451: accept the current "terminal-workspace" app field (v6), the
  // legacy "term-snip" field (v5), and the older "TermSnip" field (v1–v4)
  // so older exports import without loss.
  if (
    (bundle.app !== "TermSnip" &&
      bundle.app !== "term-snip" &&
      bundle.app !== "terminal-workspace") ||
    (bundle.version !== 1 &&
      bundle.version !== 2 &&
      bundle.version !== 3 &&
      bundle.version !== 4 &&
      bundle.version !== 5 &&
      bundle.version !== 6)
  ) {
    throw new Error("Config import failed: unsupported config version.");
  }

  if (!isHostArray(bundle.hosts)) {
    throw new Error("Config import failed: hosts are missing or invalid.");
  }

  if (!isKeyArray(bundle.keys)) {
    throw new Error("Config import failed: keys are missing or invalid.");
  }

  if (!isSnippetArray(bundle.snippets)) {
    throw new Error("Config import failed: snippets are missing or invalid.");
  }

  if (!isKnownHostArray(bundle.knownHosts)) {
    throw new Error("Config import failed: known hosts are missing or invalid.");
  }

  // v4 introduced the identities collection (carried unchanged in v5 and
  // v6). When present it must be an array; when absent (v1–v3) it imports as
  // empty. We don't hard-fail a v4–v6 bundle that omits the field — treat it
  // as [] for resilience.
  if (
    (bundle.version === 4 ||
      bundle.version === 5 ||
      bundle.version === 6) &&
    "identities" in bundle &&
    !isIdentityArray(bundle.identities)
  ) {
    throw new Error("Config import failed: identities are invalid.");
  }

  const importedBundle = bundle as unknown as ImportedLocalConfigBundle;
  const appState = useAppStore.getState();
  const importedCollections = prepareImportedCollections(importedBundle);
  const importedDeletions = prepareImportedDeletions(importedBundle);
  const importedVault = getImportedVaultMetadata(importedBundle);
  let strategy: LocalConfigImportStrategy = "legacy";

  if (importedVault) {
    if (importedVault.snapshotId === appState.lastAppliedSnapshotId) {
      strategy = "same_snapshot";
    } else if (importedVault.vaultId !== appState.vaultId) {
      strategy = "adopt_vault";
    } else if (
      appState.lastAppliedSnapshotId &&
      importedVault.baseSnapshotId === appState.lastAppliedSnapshotId
    ) {
      strategy = "fast_forward";
    } else {
      strategy = "divergent";
    }
  }

  return {
    bundle: importedBundle,
    analysis: {
      strategy,
      hostCount: importedCollections.hosts.length,
      keyCount: importedCollections.keys.length,
      snippetCount: importedCollections.snippets.length,
      knownHostCount: importedCollections.knownHosts.length,
      identityCount: importedCollections.identities.length,
      currentVaultId: appState.vaultId,
      currentDeviceId: appState.deviceId,
      currentSnapshotId: appState.lastAppliedSnapshotId,
      importedVaultId: importedVault?.vaultId ?? null,
      importedDeviceId: importedVault?.sourceDeviceId ?? null,
      importedSnapshotId: importedVault?.snapshotId ?? null,
      importedBaseSnapshotId: importedVault?.baseSnapshotId ?? null,
      mergePlan:
        importedVault && importedVault.vaultId === appState.vaultId
          ? buildMergePlan(
              {
                hosts: useHostsStore.getState().hosts,
                keys: useKeysStore.getState().keys,
                snippets: useSnippetsStore.getState().snippets,
                knownHosts: useKnownHostsStore.getState().knownHosts,
                identities: useIdentitiesStore.getState().identities,
              },
              importedCollections,
              importedDeletions
            )
          : null,
    },
  };
}

export function inspectImportedLocalConfigBundle(bundle: unknown): LocalConfigImportAnalysis {
  return parseImportedLocalConfigBundle(bundle).analysis;
}

function isPreparedLocalConfigImport(value: unknown): value is PreparedLocalConfigImport {
  return isRecord(value) && "bundle" in value && "analysis" in value;
}

export function applyImportedLocalConfigBundle(bundle: unknown, options: ApplyLocalConfigOptions = {}) {
  const preparedImport = isPreparedLocalConfigImport(bundle)
    ? bundle
    : parseImportedLocalConfigBundle(bundle);
  const importedBundle = preparedImport.bundle;
  const mode = options.mode ?? "replace";
  const conflictResolution = options.conflictResolution ?? "keep-local";
  const currentCollections: PreparedLocalConfigCollections = {
    hosts: useHostsStore.getState().hosts,
    keys: useKeysStore.getState().keys,
    snippets: useSnippetsStore.getState().snippets,
    knownHosts: useKnownHostsStore.getState().knownHosts,
    identities: useIdentitiesStore.getState().identities,
  };
  const importedCollections = prepareImportedCollections(importedBundle);
  const importedDeletions = prepareImportedDeletions(importedBundle);
  const mergedCollections =
    mode === "merge"
      ? mergePreparedCollections(
          currentCollections,
          importedCollections,
          importedDeletions,
          options.conflictResolution ? conflictResolution : "block"
        )
      : null;
  const hasMergeConflicts =
    mergedCollections &&
    (mergedCollections.hosts.section.conflicts > 0 ||
      mergedCollections.keys.section.conflicts > 0 ||
      mergedCollections.snippets.section.conflicts > 0 ||
      mergedCollections.knownHosts.section.conflicts > 0 ||
      mergedCollections.identities.section.conflicts > 0);

  if (mode === "merge" && preparedImport.analysis.strategy !== "fast_forward" && preparedImport.analysis.strategy !== "divergent" && preparedImport.analysis.strategy !== "same_snapshot") {
    throw new Error("Config import merge is only available for imports from the current vault lineage.");
  }

  if (mode === "merge" && hasMergeConflicts && !options.conflictResolution) {
    throw new Error("Config import merge found record conflicts. Review the import preview and replace the local vault only if that overwrite is intentional.");
  }

  const appliedHosts = mode === "merge" ? mergedCollections?.hosts.records ?? [] : importedCollections.hosts;
  const appliedKeys = mode === "merge" ? mergedCollections?.keys.records ?? [] : importedCollections.keys;
  const appliedSnippets =
    mode === "merge" ? mergedCollections?.snippets.records ?? [] : importedCollections.snippets;
  const appliedKnownHosts =
    mode === "merge" ? mergedCollections?.knownHosts.records ?? [] : importedCollections.knownHosts;
  const appliedIdentities =
    mode === "merge" ? mergedCollections?.identities.records ?? [] : importedCollections.identities;
  const nextDeletions = buildAppliedDeletionMap(mode, importedDeletions, {
    hosts: appliedHosts,
    keys: appliedKeys,
    snippets: appliedSnippets,
    knownHosts: appliedKnownHosts,
    identities: appliedIdentities,
  });

  // Imported IDs are not permission to reuse credentials approved for the
  // previous inventory. Also invalidate any pending native approval result.
  useConnectionSecretPromptStore.getState().clearPrompt(false);
  forgetCachedConnectionSecrets();
  useHostsStore.setState((state) => ({ ...state, hosts: appliedHosts }));
  useKeysStore.setState((state) => ({ ...state, keys: appliedKeys }));
  useSnippetsStore.setState((state) => ({ ...state, snippets: appliedSnippets }));
  useKnownHostsStore.setState((state) => ({ ...state, knownHosts: appliedKnownHosts }));
  useIdentitiesStore.setState((state) => ({ ...state, identities: appliedIdentities }));
  useVaultSyncStore.getState().replaceDeletions(nextDeletions);
  // A delete still inside its undo window belongs to the inventory that was
  // just replaced: end the window (its Keychain cleanup still runs unless the
  // imported inventory uses it) and remove the now-stale Undo toast.
  useSnippetsStore.getState().expirePendingDeletion();
  useKeysStore.getState().expirePendingDeletion();
  useIdentitiesStore.getState().expirePendingDeletion();
  useHostsStore.getState().expirePendingDeletion();
  dismissUndoToast("snippets");
  dismissUndoToast("keys");
  dismissUndoToast("identities");
  dismissUndoToast("hosts");
  const importedVault = getImportedVaultMetadata(importedBundle);
  if (importedVault?.vaultId) {
    useAppStore.getState().setVaultId(importedVault.vaultId);
    useAppStore.getState().setLastAppliedSnapshotId(importedVault.snapshotId);
  } else {
    useAppStore.getState().setLastAppliedSnapshotId(null);
  }
  const nextActiveHostId =
    useTransfersStore.getState().activeHostId &&
    appliedHosts.some((host) => host.id === useTransfersStore.getState().activeHostId)
      ? useTransfersStore.getState().activeHostId
      : appliedHosts[0]?.id;
  useSessionsStore.setState((state) => ({
    ...state,
    tabs: [],
    panes: {},
    activeTabId: undefined,
    lastRestoredAt: new Date().toISOString(),
  }));
  useTransfersStore.setState((state) => ({
    ...state,
    activeHostId: nextActiveHostId,
    remotePathByHost: {},
    queue: [],
  }));

  return {
    hostCount: appliedHosts.length,
    keyCount: appliedKeys.length,
    snippetCount: appliedSnippets.length,
    knownHostCount: appliedKnownHosts.length,
    identityCount: appliedIdentities.length,
    importStrategy: preparedImport.analysis.strategy,
    mode,
    mergePlan: preparedImport.analysis.mergePlan,
    conflictResolution: mode === "merge" ? (hasMergeConflicts ? conflictResolution : null) : null,
    snapshotId: importedVault?.snapshotId ?? null,
    vaultId: importedVault?.vaultId ?? useAppStore.getState().vaultId,
  };
}
