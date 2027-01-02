import type { LocalConfigBundle, LocalConfigImportStrategy } from "./local-config";

interface VaultSyncCountSummary {
  hosts: number;
  keys: number;
  snippets: number;
  knownHosts: number;
}

interface VaultSyncEnvelopeHeader {
  // #451: the schema identifier moved from "termsnip-vault-sync" to
  // "terminal-workspace-sync"; both stay at version 1 and both parse.
  schema: "terminal-workspace-sync";
  version: 1;
  payloadKind: "local-config-bundle";
  vaultId: string;
  sourceDeviceId: string;
  snapshotId: string;
  baseSnapshotId: string | null;
  exportedAt: string;
  recordCounts: VaultSyncCountSummary;
  deletionCounts: VaultSyncCountSummary;
}

interface VaultSyncCipherPayload {
  algorithm: "AES-256-GCM";
  keyId: string;
  nonce: string;
  ciphertext: string;
  authTag: string;
}

/**
 * A written envelope.
 *
 * Exported so a test can hold a literal envelope written by an earlier build
 * and prove the current build still accepts it, which is the only way to pin
 * the wire format rather than this build's own output.
 */
export interface VaultSyncEnvelope {
  header: VaultSyncEnvelopeHeader;
  cipher: VaultSyncCipherPayload;
  /**
   * An unkeyed SHA-256 over the header and the cipher.
   *
   * #479: this is a CORRUPTION CHECK, not a tamper check. It has no key, so
   * anyone who can rewrite the envelope can recompute the digest and make it
   * match again. What it detects is damage in transit or on disk — a truncated
   * ciphertext, a mangled field — not an adversary.
   *
   * The field names on the wire are fixed: an envelope written by one build
   * has to keep parsing in the next one, so `digest`, `algorithm` and the
   * `"SHA-256"` value stay exactly as they are, here and in the JSON.
   *
   * Do not rename this property to match the names below. The property name
   * *is* the wire key, so renaming it would change the JSON every envelope
   * serialises and break every envelope already written. The names that were
   * changed are the analysis result and the helpers, which no envelope carries.
   */
  digest: {
    algorithm: "SHA-256";
    value: string;
  };
}

interface VaultSyncLocalContext {
  vaultId: string;
  lastAppliedSnapshotId: string | null;
}

export interface VaultSyncEnvelopeAnalysis {
  strategy: LocalConfigImportStrategy;
  /**
   * Whether the envelope's corruption check agrees with its own contents.
   *
   * #479: named for what it proves. A `true` here says the envelope was not
   * damaged; it says nothing about whether anyone rewrote it, because the
   * digest is unkeyed and can be recomputed by whoever rewrote it.
   */
  corruptionCheckPassed: boolean;
  header: VaultSyncEnvelopeHeader;
}

export interface VaultSyncTrustedKey {
  keyId: string;
  algorithm: VaultSyncCipherPayload["algorithm"];
  validFrom: string;
  rotateAfter: string | null;
  retireAfter: string | null;
  allowedVaultIds: string[] | null;
  replacementKeyIds: string[];
}

export interface VaultSyncTrustPolicy {
  // #451: the schema identifier moved from "termsnip-vault-sync-trust" to
  // "terminal-workspace-sync-trust"; both stay at version 1 and both parse.
  schema: "terminal-workspace-sync-trust";
  version: 1;
  allowUnknownKeys: boolean;
  trustedKeys: VaultSyncTrustedKey[];
}

export interface VaultSyncTrustAnalysis {
  accepted: boolean;
  /**
   * `invalid_timestamp` means a date the decision was asked to order on
   * could not be read. It is always `accepted: false`: an unreadable bound
   * must never fall through to "active".
   */
  status:
    | "active"
    | "rotating"
    | "retired"
    | "not_yet_valid"
    | "unknown"
    | "vault_mismatch"
    | "algorithm_mismatch"
    | "invalid_timestamp";
  matchedKeyId: string | null;
  replacementKeyIds: string[];
  reason: string | null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isCountSummary(value: unknown): value is VaultSyncCountSummary {
  return (
    isRecord(value) &&
    isNonNegativeInteger(value.hosts) &&
    isNonNegativeInteger(value.keys) &&
    isNonNegativeInteger(value.snippets) &&
    isNonNegativeInteger(value.knownHosts)
  );
}

function isCipherPayload(value: unknown): value is VaultSyncCipherPayload {
  return (
    isRecord(value) &&
    value.algorithm === "AES-256-GCM" &&
    typeof value.keyId === "string" &&
    typeof value.nonce === "string" &&
    typeof value.ciphertext === "string" &&
    typeof value.authTag === "string"
  );
}

function isEnvelopeHeader(value: unknown): value is VaultSyncEnvelopeHeader {
  return (
    isRecord(value) &&
    // #451: the legacy "termsnip-vault-sync" schema still parses at
    // version 1 alongside the current "terminal-workspace-sync".
    (value.schema === "termsnip-vault-sync" ||
      value.schema === "terminal-workspace-sync") &&
    value.version === 1 &&
    value.payloadKind === "local-config-bundle" &&
    typeof value.vaultId === "string" &&
    typeof value.sourceDeviceId === "string" &&
    typeof value.snapshotId === "string" &&
    (typeof value.baseSnapshotId === "string" || value.baseSnapshotId === null) &&
    typeof value.exportedAt === "string" &&
    isCountSummary(value.recordCounts) &&
    isCountSummary(value.deletionCounts)
  );
}

function isTimestampString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

/**
 * Canonicalize a hand-typed or imported timestamp to the strict form
 * isTimestampString accepts (millisecond-precision UTC). Throws when the
 * text is not a real timestamp, so callers can persist only values their
 * own importer will read back.
 */
export function normalizeVaultSyncTimestamp(value: string): string {
  const trimmed = value.trim();
  const parsedMs = Date.parse(trimmed);

  if (!trimmed || Number.isNaN(parsedMs)) {
    throw new Error(`Invalid vault sync timestamp: "${value}".`);
  }

  return new Date(parsedMs).toISOString();
}

function isTrustedKey(value: unknown): value is VaultSyncTrustedKey {
  return (
    isRecord(value) &&
    typeof value.keyId === "string" &&
    value.keyId.length > 0 &&
    value.algorithm === "AES-256-GCM" &&
    isTimestampString(value.validFrom) &&
    (value.rotateAfter === null || isTimestampString(value.rotateAfter)) &&
    (value.retireAfter === null || isTimestampString(value.retireAfter)) &&
    (value.allowedVaultIds === null || isStringArray(value.allowedVaultIds)) &&
    isStringArray(value.replacementKeyIds)
  );
}

function countBundleRecords(bundle: LocalConfigBundle): VaultSyncCountSummary {
  return {
    hosts: bundle.hosts.length,
    keys: bundle.keys.length,
    snippets: bundle.snippets.length,
    knownHosts: bundle.knownHosts.length,
  };
}

function countBundleDeletions(bundle: LocalConfigBundle): VaultSyncCountSummary {
  return {
    hosts: bundle.deletions.hosts.length,
    keys: bundle.deletions.keys.length,
    snippets: bundle.deletions.snippets.length,
    knownHosts: bundle.deletions.knownHosts.length,
  };
}

/**
 * The material the envelope's corruption check hashes.
 *
 * #479: the material is the header's and the cipher's individual field
 * values flattened into one array — not the two objects — joined with `"|"`.
 * The two count summaries are joined internally with `":"` before they reach
 * that join, and a null `baseSnapshotId` reaches it as the empty string,
 * which is the form a first snapshot has. It is unkeyed, so it is a
 * fingerprint of what the envelope says rather than a proof of who said it.
 *
 * The joiner and the field list are part of the wire format: an envelope
 * written by an earlier build only verifies if the material is hashed the
 * same way. Change either and every envelope already written stops matching.
 * `accepts an envelope written by a previous build, unchanged` in the tests
 * is what notices.
 */
function createCorruptionCheckMaterial(header: VaultSyncEnvelopeHeader, cipher: VaultSyncCipherPayload) {
  return [
    header.schema,
    String(header.version),
    header.payloadKind,
    header.vaultId,
    header.sourceDeviceId,
    header.snapshotId,
    header.baseSnapshotId ?? "",
    header.exportedAt,
    [
      header.recordCounts.hosts,
      header.recordCounts.keys,
      header.recordCounts.snippets,
      header.recordCounts.knownHosts,
    ].join(":"),
    [
      header.deletionCounts.hosts,
      header.deletionCounts.keys,
      header.deletionCounts.snippets,
      header.deletionCounts.knownHosts,
    ].join(":"),
    cipher.algorithm,
    cipher.keyId,
    cipher.nonce,
    cipher.ciphertext,
    cipher.authTag,
  ].join("|");
}

async function sha256Hex(value: string) {
  const bytes = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Compute the envelope's corruption check.
 *
 * #479: an unkeyed SHA-256. It proves the envelope was not damaged; it does
 * not prove who wrote it, and it can be recomputed by anyone who rewrites the
 * envelope. Labelling it for what it is keeps a later change from mistaking
 * it for a signature.
 */
async function computeCorruptionCheck(
  header: VaultSyncEnvelopeHeader,
  cipher: VaultSyncCipherPayload
): Promise<string> {
  return sha256Hex(createCorruptionCheckMaterial(header, cipher));
}

export function classifyVaultSyncStrategy(
  header: VaultSyncEnvelopeHeader,
  localContext: VaultSyncLocalContext
): LocalConfigImportStrategy {
  if (header.snapshotId === localContext.lastAppliedSnapshotId) {
    return "same_snapshot";
  }

  if (header.vaultId !== localContext.vaultId) {
    return "adopt_vault";
  }

  if (
    localContext.lastAppliedSnapshotId &&
    header.baseSnapshotId === localContext.lastAppliedSnapshotId
  ) {
    return "fast_forward";
  }

  return "divergent";
}

export async function buildVaultSyncEnvelope(
  bundle: LocalConfigBundle,
  cipher: VaultSyncCipherPayload
): Promise<VaultSyncEnvelope> {
  const header: VaultSyncEnvelopeHeader = {
    schema: "terminal-workspace-sync",
    version: 1,
    payloadKind: "local-config-bundle",
    vaultId: bundle.vault.vaultId,
    sourceDeviceId: bundle.vault.sourceDeviceId,
    snapshotId: bundle.vault.snapshotId,
    baseSnapshotId: bundle.vault.baseSnapshotId,
    exportedAt: bundle.exportedAt,
    recordCounts: countBundleRecords(bundle),
    deletionCounts: countBundleDeletions(bundle),
  };
  return {
    header,
    cipher,
    digest: {
      algorithm: "SHA-256",
      value: await computeCorruptionCheck(header, cipher),
    },
  };
}

export async function inspectVaultSyncEnvelope(
  value: unknown,
  localContext: VaultSyncLocalContext
): Promise<VaultSyncEnvelopeAnalysis> {
  const envelope = parseVaultSyncEnvelope(value);

  const expectedCheck = await computeCorruptionCheck(envelope.header, envelope.cipher);

  return {
    strategy: classifyVaultSyncStrategy(envelope.header, localContext),
    corruptionCheckPassed: expectedCheck === envelope.digest.value,
    header: envelope.header,
  };
}

export function parseVaultSyncEnvelope(value: unknown): VaultSyncEnvelope {
  if (!isRecord(value) || !isEnvelopeHeader(value.header) || !isCipherPayload(value.cipher)) {
    throw new Error("Vault sync envelope is invalid.");
  }

  if (
    !isRecord(value.digest) ||
    value.digest.algorithm !== "SHA-256" ||
    typeof value.digest.value !== "string"
  ) {
    throw new Error("Vault sync envelope corruption check is invalid.");
  }

  return value as unknown as VaultSyncEnvelope;
}

export function parseVaultSyncTrustPolicy(value: unknown): VaultSyncTrustPolicy {
  if (
    !isRecord(value) ||
    // #451: the legacy "termsnip-vault-sync-trust" schema still parses at
    // version 1 alongside the current "terminal-workspace-sync-trust".
    (value.schema !== "termsnip-vault-sync-trust" &&
      value.schema !== "terminal-workspace-sync-trust") ||
    value.version !== 1 ||
    typeof value.allowUnknownKeys !== "boolean" ||
    !Array.isArray(value.trustedKeys) ||
    !value.trustedKeys.every((entry) => isTrustedKey(entry))
  ) {
    throw new Error("Vault sync trust policy is invalid.");
  }

  return value as unknown as VaultSyncTrustPolicy;
}

export function evaluateVaultSyncEnvelopeTrust(
  envelope: VaultSyncEnvelope,
  policy: VaultSyncTrustPolicy,
  now = envelope.header.exportedAt
): VaultSyncTrustAnalysis {
  const matchedKey =
    policy.trustedKeys.find((entry) => entry.keyId === envelope.cipher.keyId) ?? null;

  if (!matchedKey) {
    return {
      accepted: policy.allowUnknownKeys,
      status: "unknown",
      matchedKeyId: null,
      replacementKeyIds: [],
      reason: policy.allowUnknownKeys
        ? "Envelope key is unknown but the policy allows unknown keys."
        : "Envelope key is not trusted by the local sync policy.",
    };
  }

  if (matchedKey.algorithm !== envelope.cipher.algorithm) {
    return {
      accepted: false,
      status: "algorithm_mismatch",
      matchedKeyId: matchedKey.keyId,
      replacementKeyIds: matchedKey.replacementKeyIds,
      reason: "Envelope algorithm does not match the trusted key record.",
    };
  }

  if (matchedKey.allowedVaultIds && !matchedKey.allowedVaultIds.includes(envelope.header.vaultId)) {
    return {
      accepted: false,
      status: "vault_mismatch",
      matchedKeyId: matchedKey.keyId,
      replacementKeyIds: matchedKey.replacementKeyIds,
      reason: "Envelope vault is not allowed for the trusted key record.",
    };
  }

  // ISO strings may mix whole-second and fractional-second forms, which
  // sort wrongly lexicographically (".450Z" < "Z"). Compare instants.
  const exportedAtMs = Date.parse(envelope.header.exportedAt);
  const validFromMs = Date.parse(matchedKey.validFrom);
  const retireAfterMs =
    matchedKey.retireAfter === null ? null : Date.parse(matchedKey.retireAfter);
  const rotateAfterMs =
    matchedKey.rotateAfter === null ? null : Date.parse(matchedKey.rotateAfter);
  const nowMs = Date.parse(now);

  // A date this function cannot read makes every comparison below silently
  // false — NaN sorts before nothing and after nothing — so an envelope with
  // an unreadable export time or a trusted key with unreadable bounds would
  // fall through to "active" and be accepted. Refuse instead.
  if (
    Number.isNaN(exportedAtMs) ||
    Number.isNaN(validFromMs) ||
    Number.isNaN(nowMs) ||
    (retireAfterMs !== null && Number.isNaN(retireAfterMs)) ||
    (rotateAfterMs !== null && Number.isNaN(rotateAfterMs))
  ) {
    return {
      accepted: false,
      status: "invalid_timestamp",
      matchedKeyId: matchedKey.keyId,
      replacementKeyIds: matchedKey.replacementKeyIds,
      reason: "A trust-policy or envelope timestamp could not be read.",
    };
  }

  if (exportedAtMs < validFromMs) {
    return {
      accepted: false,
      status: "not_yet_valid",
      matchedKeyId: matchedKey.keyId,
      replacementKeyIds: matchedKey.replacementKeyIds,
      reason: "Envelope was exported before the trusted key became valid.",
    };
  }

  if (retireAfterMs !== null && exportedAtMs > retireAfterMs) {
    return {
      accepted: false,
      status: "retired",
      matchedKeyId: matchedKey.keyId,
      replacementKeyIds: matchedKey.replacementKeyIds,
      reason: "Envelope was exported after the trusted key retirement time.",
    };
  }

  if (rotateAfterMs !== null && nowMs >= rotateAfterMs) {
    return {
      accepted: true,
      status: "rotating",
      matchedKeyId: matchedKey.keyId,
      replacementKeyIds: matchedKey.replacementKeyIds,
      reason: "Envelope is still valid, but the trusted key should be rotated.",
    };
  }

  return {
    accepted: true,
    status: "active",
    matchedKeyId: matchedKey.keyId,
    replacementKeyIds: matchedKey.replacementKeyIds,
    reason: null,
  };
}
