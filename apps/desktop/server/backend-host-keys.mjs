import { createHash } from "node:crypto";
// Durable trust-on-first-use store for the Node backend's SSH host keys.
//
// SEC-2 parity gap: the native transport (src-tauri/src/native_host_keys.rs)
// records a durable pin and refuses a later change. The Node backend used to
// install ssh2's `hostVerifier` only when the caller already supplied a known
// host key. With no key supplied, ssh2 took its default branch and accepted
// whatever answered the socket — and recorded nothing, so the host stayed
// unverifiable on every connect, forever. In browser mode that made every
// host whose policy is not `requireTrusted` MITM-able.
//
// This module is the Node side of that same store:
//
//   * the same OpenSSH-shaped file, `<app data dir>/ssh/known_hosts`, so a host
//     trusted in the native app is trusted in browser mode and vice versa;
//   * the same record shape, `host-pattern algorithm base64-key`, one per line;
//   * the same rules — the first sighting pins, a later change is a mismatch and
//     is refused, and a malformed store is an error rather than an empty map;
//   * the same refusal of a short write — a record that could only be written
//     in part is an error, not a pin.
//
// Append-only, like the native store: a record is never rewritten or removed,
// so a pin another writer appended cannot be destroyed by our write.
//
// A short write leaves the bytes that did fit on disk, so the store can be
// left holding a truncated record. That is the native store's behaviour too —
// it refuses the write rather than retrying into the file, because a retry
// could interleave with another writer's record. The truncated line is then
// read back as a mismatch, or — if the truncation landed early enough to
// leave the record short of its fields — as a malformed store. Either way the
// host is refused rather than trusted, until the record is removed.
//
// Concurrency. The native store takes an `flock` on a `known_hosts.lock`
// sidecar. Node has no `flock`, so this module uses its own exclusive-create
// lockfile (`known_hosts.lock.node`) to serialise Node instances against each
// other. The two protocols do not exclude one another — the same gap the
// native store already documents for the `ssh` binary, which cannot be made to
// take a lock either.
//
// The lockfile is a weaker substitute for `flock`. It removes itself by path
// when it releases, so a holder whose lock was reclaimed as stale removes the
// new holder's lock; and the age rule bounds every lock we can open that is a
// regular file, but nothing else — a FIFO at the lock's path, or a regular
// file the owner has made unreadable, is never reclaimed.
// Each of those needs something abnormal: a hold far longer than a read and
// an append, or a local writer with the owner's own privileges.
//
// What that leaves open is stated plainly: two writers meeting the SAME host
// for the first time can both decide "unknown" and append. Both appends are
// well-formed records, so the file stays readable; the risk is a store
// holding two different keys for one host, in which case the last one wins
// and a later verification reports a mismatch — the fail-closed direction.

import { constants } from "node:fs";
import { chmod, mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { SSH_FAILURE_CODES } from "./backend-failure-codes.mjs";
import { envWithLegacyAlias } from "./env-aliases.mjs";

/** The bundle identifier, so the browser backend and the native app agree. */
const APP_IDENTIFIER = "com.abdenterprises.terminalworkspace";

/** How long to wait for the lockfile before giving up and refusing to connect. */
const LOCK_TIMEOUT_MS = 5000;

/** How long to wait between attempts to take the lockfile. */
const LOCK_POLL_MS = 25;

/**
 * How old a lockfile may be before it is treated as stale.
 *
 * The age is a proxy, and a blunt one: past this it bounds every lock that is
 * a regular file we can open — a dead holder, a recycled PID, a file left
 * behind by a crash, or a writer that has simply stopped — without asking
 * whose it is. The lock is released by removing the file, so a holder that is
 * gone must not be able to wedge every later connection; the cost is that a
 * lock held longer than this is taken from its holder.
 */
const LOCK_STALE_MS = 60000;

/** The store path is not a regular file. Refused rather than followed. */
class NotARegularFileError extends Error {}

/** The record was only partly written, so the store is left with a torn line. */
class PartialWriteError extends Error {}

/** The list cannot be used for a reason that the user can act on. */
class HostKeyListError extends Error {
  /** `reason` is shown to the user, so it never names a file (#230). */
  constructor(message, reason) {
    super(message);
    this.reason = reason;
  }
}

/** A list that revokes keys is not used: only approved keys count then. */
function refuseRevocations(path, contents, listName) {
  const index = contents.split("\n").findIndex((line) => line.trim().split(/\s+/)[0] === "@revoked");
  if (index >= 0) {
    throw new HostKeyListError(
      `the SSH host-key list at ${path} revokes a key at line ${index + 1}`,
      `${listName} revokes a key at line ${index + 1}, and this app does not check revoked keys, so ` +
        "it connects only to hosts with an approved key. Scan and trust this host in Keys, or " +
        "remove that line.",
    );
  }
}

/** The kinds of host key that this app can ask for. */
const KNOWN_HOST_KEY_KIND = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521))$/;

/** One spelling for all that a numeric address can have, to compare names by. */
function addressKey(pattern) {
  const [, address, port] = /^\[(.*)\](:\d+)$/.exec(pattern) ?? [null, pattern, ""];
  const [ip, zone = ""] = address.split("%");
  if (!ip.includes(":") && !/^[\d.]+$/.test(ip)) {
    return pattern;
  }
  try {
    return `${new URL(`http://${ip.includes(":") ? `[${ip}]` : ip}`).hostname}%${zone}${port}`;
  } catch {
    return pattern;
  }
}

/** The records under this name, or else under other spellings of its address. */
function recordsForHost(records, pattern) {
  if (records.has(pattern)) {
    return [records.get(pattern)];
  }
  const wanted = addressKey(pattern);
  return [...records].filter(([name]) => addressKey(name) === wanted).map(([, record]) => record);
}

/** How many parts a whole key has, its algorithm included, as in the native store. */
const KEY_PART_COUNTS = {
  "ssh-ed25519": 2,
  "ssh-rsa": 3,
  "sk-ssh-ed25519@openssh.com": 3,
  "sk-ecdsa-sha2-nistp256@openssh.com": 4,
  "ssh-dss": 5,
};

/** Whether a recorded key is whole. OpenSSH skips a record whose key is not. */
function isCompleteKey(algorithm, key) {
  const blob = Buffer.from(key, "base64");
  let offset = 0;
  let count = 0;
  while (offset + 4 <= blob.length) {
    offset += 4 + blob.readUInt32BE(offset);
    count += 1;
  }
  return (
    blob.toString("base64") === key &&
    offset === blob.length &&
    hostKeyAlgorithmName(blob) === algorithm &&
    count === (KEY_PART_COUNTS[algorithm] ?? (algorithm.startsWith("ecdsa-sha2-") ? 3 : count))
  );
}

export const HOST_KEY_VERDICT = Object.freeze({
  /** Nothing was pinned for this host; the presented key has been recorded. */
  PINNED: "pinned",
  /** The presented key matches what was pinned. */
  MATCHES: "matches",
  /** A different key is pinned. The caller MUST NOT authenticate. */
  MISMATCH: "mismatch",
});

/**
 * Characters that would let a hostname forge another record in the store.
 *
 * The store is a line-oriented file: one record per line, fields separated by
 * whitespace, and a line starting with `#` is a comment. A hostname carrying
 * a newline could therefore write a second record — forging a pin for another
 * host — or a malformed line that breaks the store for every host. Neither is
 * a legitimate hostname character.
 */
const UNSAFE_HOSTNAME_CHARACTERS = /[\s#]/;

/** Lower-cases ASCII letters only, like OpenSSH and the native store. */
function asciiLowerCase(value) {
  return value.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

/**
 * The OpenSSH `known_hosts` host pattern for a connection.
 *
 * Port 22 is written bare, anything else as `[host]:port`, because a bare
 * `host` in `known_hosts` means port 22 and nothing else. This mirrors the
 * Rust `known_hosts_host_pattern` in shape, so the two implementations read
 * and write the same records — with one difference, below.
 *
 * A hostname that could break the record format is refused rather than
 * written. The store is shared with the native app, so a record written here
 * is trust that the native app reads too. Names are lower case, as OpenSSH and
 * the native app record them.
 */
export function knownHostsHostPattern(hostname, port) {
  const name = asciiLowerCase(String(hostname ?? "").trim());
  if (!name) {
    throw new Error("cannot record a host key for a host with no hostname");
  }
  if (UNSAFE_HOSTNAME_CHARACTERS.test(name)) {
    throw new Error(
      `cannot record a host key for ${JSON.stringify(name)}: a hostname may not contain whitespace or "#"`,
    );
  }
  const number = Number(port);
  if (!Number.isInteger(number) || number < 1 || number > 65535) {
    throw new Error(`cannot record a host key for an invalid port: ${String(port)}`);
  }
  return number === 22 ? name : `[${name}]:${number}`;
}

/**
 * A host label that is safe to put in front of a person.
 *
 * The refusal message reaches a terminal, which interprets escape sequences.
 * A hostname carrying one could forge terminal output on top of the real
 * error, so control characters are dropped before the message is built.
 *
 * Exported because the connection-failure messages need the same guarantee:
 * they reach the same terminal by the same route.
 */
export function safeHostLabel(hostname, port) {
  // Drop the C0 control characters, DEL, and the C1 range (0x80-0x9F).
  // Written out rather than matched with a regular expression so the intent
  // is readable and the lint rule about control characters in patterns does
  // not apply. The C1 range matters: xterm.js reads U+009B as a CSI, so a
  // hostname carrying one could colour or clear the terminal over the real
  // error message.
  const name = Array.from(String(hostname ?? ""))
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      if (code < 0x20 || code === 0x7f) {
        return false;
      }
      if (code >= 0x80 && code <= 0x9f) {
        return false;
      }
      return true;
    })
    .join("");
  const number = Number(port);
  return Number.isInteger(number) ? `${name}:${number}` : name;
}

/**
 * The algorithm name for a presented public key.
 *
 * An SSH public key blob begins with the algorithm name as a length-prefixed
 * string, so the name is read from the blob itself: `ssh-rsa`,
 * `ecdsa-sha2-nistp256`, `ssh-ed25519`, and so on. That is the same string
 * the native store records, which takes it from ssh2's key-type enum.
 *
 * A blob whose leading string cannot be read is refused rather than written
 * ambiguously — a record with an unknown algorithm would be a pin we could
 * not compare against later.
 */
export function hostKeyAlgorithmName(keyBlob) {
  if (!Buffer.isBuffer(keyBlob) || keyBlob.length < 4) {
    return null;
  }
  const length = keyBlob.readUInt32BE(0);
  if (length === 0 || length > keyBlob.length - 4) {
    return null;
  }
  const name = keyBlob.subarray(4, 4 + length).toString("utf8");
  return name.trim() ? name : null;
}

/**
 * The application data directory, mirroring Tauri's `app_data_dir()`.
 *
 * The native app resolves its store through Tauri, so it follows the bundle
 * identifier. The browser backend has no Tauri, so it resolves the same path
 * itself: the two modes then share one trust store rather than drifting into
 * two.
 *
 * `TERM_WORKSPACE_STATE_DIR` overrides it, which is what the tests use so they
 * never touch the developer's real store.
 */
export function resolveAppDataDirectory(env = process.env) {
  const override = String(
    envWithLegacyAlias(env, "TERM_WORKSPACE_STATE_DIR", "TERMSNIP_STATE_DIR") ?? ""
  ).trim();
  if (override) {
    return override;
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", APP_IDENTIFIER);
  }
  if (process.platform === "win32") {
    const appData = String(env.APPDATA ?? "").trim();
    return join(appData || join(homedir(), "AppData", "Roaming"), APP_IDENTIFIER);
  }
  const dataHome = String(env.XDG_DATA_HOME ?? "").trim();
  return join(dataHome || join(homedir(), ".local", "share"), APP_IDENTIFIER);
}

/** The durable `known_hosts` path: `<app data dir>/ssh/known_hosts`. */
export function resolveKnownHostsPath(env = process.env) {
  return join(resolveAppDataDirectory(env), "ssh", "known_hosts");
}

/**
 * The message a changed host key produces, matching the native transport's
 * wording so the two modes tell the user the same thing.
 */
export function hostKeyMismatchMessage(hostname, port) {
  return (
    `Host key verification failed for ${safeHostLabel(hostname, port)}: the presented host key ` +
    "does not match the one first seen for this host. Credentials were not sent. This may indicate " +
    "a machine-in-the-middle attack, or the host may have been rebuilt — re-scan and explicitly " +
    "trust the replacement key before reconnecting."
  );
}

/**
 * The message a changed host key produces when the host carries a key the
 * user approved explicitly.
 *
 * The trust-on-first-use path says the key "does not match the one first
 * seen"; this one was approved, not merely seen, and the user has to replace
 * that approval — so it says which one is being contradicted. The rest of the
 * wording is the first-seen message's, so the two read the same way.
 *
 * The opening words are the same on purpose: the renderer's classifier
 * recognises a changed host key by that wording, and a changed host key must
 * never be retried automatically (a machine-in-the-middle signal is not
 * something to keep knocking on the door about).
 *
 * The native shell words this event differently — it sends a typed
 * host-key-mismatch error whose message is one short line — because it has a
 * code channel to carry the category and this backend does not. The browser
 * backend therefore has to say it in words the classifier can read.
 */
export function approvedHostKeyMismatchMessage(hostname, port) {
  return (
    `Host key verification failed for ${safeHostLabel(hostname, port)}: the presented host key ` +
    "does not match the one approved for this host. Credentials were not sent. This may indicate " +
    "a machine-in-the-middle attack, or the host may have been rebuilt — re-scan and explicitly " +
    "trust the replacement key before reconnecting."
  );
}

/**
 * The message an unverifiable host key produces: the store could not be read
 * or written, or the key was unusable.
 */
export function hostKeyVerificationFailureMessage(hostname, port, reason) {
  // Built from trusted data only. The underlying error — an `fs` failure
  // naming the store's absolute path, or a malformed-store message naming the
  // file and the line — stays on the server as the error's `cause` and is
  // never relayed. #230 is exactly about that class of text reaching a
  // client.
  if (reason) {
    return (
      `Could not verify the host key for ${safeHostLabel(hostname, port)}. ${reason} ` +
      "Credentials were not sent."
    );
  }
  return (
    `Could not verify the host key for ${safeHostLabel(hostname, port)}: the SSH host-key store ` +
    "could not be read or written, so the host was not authenticated. Credentials were not sent."
  );
}

/**
 * A host key that was refused.
 *
 * `respondError` rebuilds every client-facing message from trusted data and
 * never relays an arbitrary error message (#230). A refused host key is the
 * one failure whose reason the user needs — it is the difference between "the
 * host is unreachable" and "the key changed" — so it gets its own type, and
 * the message is built here from the host label and a fixed explanation.
 */
/**
 * #475: host key algorithms refused outright, whether first seen, pinned or
 * explicitly approved. DSA keys are 1024-bit and signed with SHA-1. `ssh-rsa`
 * is deliberately not here: modern servers sign with rsa-sha2-256/512 while
 * the key blob still says `ssh-rsa`. Mirrored by
 * `REFUSED_HOST_KEY_ALGORITHMS` in src-tauri/src/native_host_keys.rs, and both
 * are pinned by the shared conformance corpus.
 */
export const REFUSED_HOST_KEY_ALGORITHMS = Object.freeze(["ssh-dss"]);

export function isRefusedHostKeyAlgorithm(algorithm) {
  return REFUSED_HOST_KEY_ALGORITHMS.includes(String(algorithm ?? ""));
}

export function weakHostKeyMessage(hostname, port) {
  return (
    `${safeHostLabel(hostname, port)} offered only a DSA (ssh-dss) host key, which is too weak ` +
    "to trust, so the connection was refused and credentials were not sent. Ask the server's " +
    "administrator to add an Ed25519 or ECDSA host key."
  );
}

export class HostKeyRejectedError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "HostKeyRejectedError";
    // 403, not 500: the request was refused on purpose, and the caller did
    // nothing wrong that a retry would fix.
    this.statusCode = 403;
    // The category the client branches on. A refused host key — the key
    // changed, or the key is too weak to trust — is the machine-in-the-middle
    // signal, and the renderer's retry policy must not retry it. The wording
    // alone does not carry that far: a weak-key refusal reads as an unknown
    // failure, and an unknown failure IS retried.
    //
    // A caller whose refusal is NOT a changed key (a store that could not be
    // read, say) passes its own category.
    this.code = options?.code ?? SSH_FAILURE_CODES.hostKeyMismatch;
    // ssh2 reports a denied host key as a handshake-level error, and the
    // failure-stage mapping keys off that level. Keeping it means the
    // command path still classifies this as a host-key failure.
    this.level = "handshake";
  }
}

/**
 * Build ssh2's `hostVerifier` for a host with no explicitly trusted key.
 *
 * The verifier runs during the handshake, before authentication, so a refused
 * host never receives the password or the private key.
 *
 * `failure` is filled in when the host is refused, so the connect path can
 * report why rather than ssh2's bare "Host denied (verification failed)".
 */
export function createHostKeyVerifier({ hostname, port, store }) {
  const failure = { error: null };

  const verify = (key, callback) => {
    // #475: refused before the store is consulted, so a DSA key is never
    // pinned and an existing DSA pin no longer matches anything.
    if (isRefusedHostKeyAlgorithm(hostKeyAlgorithmName(key))) {
      failure.error = new HostKeyRejectedError(weakHostKeyMessage(hostname, port));
      callback(false);
      return;
    }
    store
      .verifyOrPin({ hostname, port, keyBlob: key })
      .then((result) => {
        if (result.verdict === HOST_KEY_VERDICT.MISMATCH) {
          failure.error = new HostKeyRejectedError(hostKeyMismatchMessage(hostname, port));
          callback(false);
          return;
        }
        callback(true);
      })
      .catch((error) => {
        // The store could not be read or written, or the key was unusable.
        // Refusing is the fail-closed direction: an unverifiable host must not
        // be authenticated against.
        //
        // The cause carries the detail — which file, which line, which fs
        // error — for the in-process diagnostics channel. The message the
        // client sees is built from trusted data only.
        //
        // The category is "internal", not "host_key_mismatch": the key did
        // not change, the store could not be read. A store that is locked by
        // another process for a moment should be tried again, and a changed
        // key must not be.
        failure.error = new HostKeyRejectedError(
          hostKeyVerificationFailureMessage(
            hostname,
            port,
            error instanceof HostKeyListError ? error.reason : undefined,
          ),
          { cause: error, code: SSH_FAILURE_CODES.internal },
        );
        callback(false);
      });
  };

  return { verify, failure };
}

/**
 * Scan a host with `ssh-keyscan` and return the keys offered for approval.
 * `--` ends the options, so the host name is always read as a host name.
 */
export async function scanHostKeys({ hostname, port }, execFile) {
  const { stdout } = await execFile("/usr/bin/ssh-keyscan", [
    "-p",
    String(port),
    "-T",
    "5",
    "--",
    hostname,
  ]);
  return parseKeyscanOutput(stdout, { hostname, port });
}

/**
 * Turn `ssh-keyscan` output into the host keys offered for approval. A refused
 * algorithm (#475) is never offered. When that leaves nothing, the refusal is
 * a `HostKeyRejectedError`, the one error type the HTTP layer relays verbatim,
 * so the user sees why rather than "Internal server error.".
 */
export function parseKeyscanOutput(stdout, { hostname, port }) {
  let refusedOnly = false;
  const entries = String(stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const [scannedHost, algorithm, publicKey] = line.split(/\s+/, 3);
      if (!scannedHost || !algorithm || !publicKey) {
        return undefined;
      }
      if (isRefusedHostKeyAlgorithm(algorithm)) {
        refusedOnly = true;
        return undefined;
      }
      return {
        hostname,
        port,
        algorithm,
        publicKey,
        fingerprint: `SHA256:${createHash("sha256")
          .update(Buffer.from(publicKey, "base64"))
          .digest("base64")
          .replace(/=+$/, "")}`,
      };
    })
    .filter(Boolean);

  if (!entries.length) {
    if (refusedOnly) {
      throw new HostKeyRejectedError(weakHostKeyMessage(hostname, port));
    }
    throw new Error("No host keys returned from ssh-keyscan");
  }
  return entries;
}

/**
 * Build ssh2's `hostVerifier` for a host whose key the user explicitly
 * approved. That key always wins and nothing is pinned, except that a refused
 * algorithm (#475) is never accepted, even if it was approved earlier. Same
 * `{ verify, failure }` shape as `createHostKeyVerifier`, so the connect path
 * can report why.
 */
export function createTrustedHostKeyVerifier({ hostname, port, trustedKey }) {
  const failure = { error: null };
  const verify = (key) => {
    if (!Buffer.isBuffer(key)) {
      return false;
    }
    if (isRefusedHostKeyAlgorithm(hostKeyAlgorithmName(key))) {
      failure.error = new HostKeyRejectedError(weakHostKeyMessage(hostname, port));
      return false;
    }
    if (key.toString("base64") === trustedKey) {
      return true;
    }
    // The host presented a key other than the approved one. That is the one
    // failure the user has to act on — the host may have been rebuilt, or this
    // may be a machine-in-the-middle — so it is reported with its reason.
    // Without this the refusal carried no reason at all, and the client
    // rebuilt it as "Internal server error." while the trust-on-first-use path
    // reported the same attack with a reason the user could act on.
    failure.error = new HostKeyRejectedError(approvedHostKeyMismatchMessage(hostname, port));
    return false;
  };
  return { verify, failure };
}

/**
 * #489: the browser backend's host-key rule, in one place. An approved key
 * (`host.knownHostPublicKey`) decides alone and the pin store is never
 * consulted; without one, the durable store decides by trust on first use.
 * A refused algorithm (#475) is refused either way. `getStore` is only called
 * on the second path. Documented in docs/architecture.md.
 */
export function selectHostKeyVerifier({ host, getStore }) {
  if (host.knownHostPublicKey) {
    return createTrustedHostKeyVerifier({
      hostname: host.hostname,
      port: host.port,
      trustedKey: host.knownHostPublicKey,
    });
  }
  return createHostKeyVerifier({ hostname: host.hostname, port: host.port, store: getStore() });
}

/**
 * ssh2's `algorithms` for a host: the kind of key that is approved or recorded
 * comes first, as in the native app, since a server can have several. This only
 * chooses the key to ask for; the verifier checks it as before.
 */
export async function hostKeyAlgorithms({ host, getStore }) {
  const known = host.knownHostPublicKey
    ? host.knownHostAlgorithm
    : await getStore().recordedAlgorithm(host);
  if (!KNOWN_HOST_KEY_KIND.test(known ?? "")) {
    return undefined;
  }
  const names = known === "ssh-rsa" ? ["rsa-sha2-512", "rsa-sha2-256", known] : [known];
  // ssh2 does not move a name that is in its list already.
  return { serverHostKey: { remove: names, prepend: names } };
}

function sleep(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists and belongs to another user.
    return error?.code === "EPERM";
  }
}

/**
 * A durable `host-pattern -> (algorithm, base64 key)` map in OpenSSH
 * `known_hosts` shape.
 */
export function createHostKeyStore({
  path = resolveKnownHostsPath(),
  lockPath,
  lockTimeoutMs = LOCK_TIMEOUT_MS,
} = {}) {
  const resolvedLockPath = lockPath ?? `${path}.lock.node`;

  /**
   * Read every record from the store.
   *
   * Fails closed: an unreadable or malformed store is an error, not an empty
   * map. Treating a damaged store as "nothing pinned" would re-pin whatever
   * answered the socket, which is the exact hole this closes.
   */
  async function load() {
    let contents;
    // Opened ONCE, with O_NOFOLLOW so a symlink at this path is refused
    // rather than followed, and everything after that goes through the
    // descriptor. A path-based check followed by a path-based read is a race:
    // the file can be replaced in between. The native store makes the same
    // check with `symlink_metadata` but then reads by path, so it keeps that
    // narrow race; reading through the descriptor here closes it.
    let handle;
    try {
      // O_NONBLOCK, because opening a FIFO for reading blocks until a writer
      // appears: a FIFO at this path would hang the connect instead of
      // refusing it. The `stat` below then refuses it as not a regular file,
      // which is the same answer the native store gives.
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (error?.code === "ENOENT") {
        // A store that does not exist yet is the normal case: nothing has
        // been pinned. The first sighting creates it.
        return new Map();
      }
      if (error?.code === "ELOOP") {
        throw new NotARegularFileError(
          "the SSH host-key store is not a regular file; refusing to authenticate",
        );
      }
      throw new Error(`could not read the SSH host-key store: ${error?.message ?? error}`, {
        cause: error,
      });
    }

    try {
      const stats = await handle.stat();
      if (!stats.isFile()) {
        throw new NotARegularFileError(
          "the SSH host-key store is not a regular file; refusing to authenticate",
        );
      }

      // Read as bytes and decode strictly: the native store reads with
      // `read_to_string`, which errors on invalid UTF-8, and the two must
      // agree about whether the same file is valid. A lossy decode would
      // replace the bad bytes with U+FFFD and accept the file instead.
      const bytes = await handle.readFile();
      contents = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (error) {
      if (error instanceof NotARegularFileError) {
        throw error;
      }
      throw new Error(`could not read the SSH host-key store: ${error?.message ?? error}`, {
        cause: error,
      });
    } finally {
      await handle.close();
    }

    refuseRevocations(path, contents, "The host-key list");
    const records = new Map();
    const spellings = new Map();
    const lines = contents.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].trim();
      if (!line || line.startsWith("#")) {
        continue;
      }
      const fields = line.split(/\s+/);
      if (fields.length < 3) {
        throw new Error(
          `the SSH host-key store at ${path} is malformed at line ${index + 1}; refusing to ` +
            "authenticate. Remove that line, or delete the file to re-pin from scratch, then " +
            "reconnect.",
        );
      }
      // Last record wins, so a host re-pinned later in the file is the one
      // that counts — unless it only spells the host differently: then the
      // key seen first stays the trusted one. This matches the native store.
      const name = asciiLowerCase(fields[0]);
      if (!spellings.has(name)) {
        spellings.set(name, fields[0]);
      }
      if (spellings.get(name) === fields[0]) {
        records.set(name, { algorithm: fields[1], key: fields[2] });
      }
    }
    return records;
  }

  /**
   * Append one record. Never rewrites a line it did not author, so a pin that
   * another writer appended to this same file cannot be destroyed by our
   * write.
   */
  async function appendPin(pattern, algorithm, key) {
    const directory = dirname(path);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    // The directory holds trust state, so another local user must not be able
    // to add a pin to it. mkdir's mode is subject to the umask, so set it
    // explicitly.
    await chmod(directory, 0o700);

    const body = `${pattern} ${algorithm} ${key}\n`;

    // Opened ONCE, with O_NOFOLLOW so a symlink at this path is refused
    // rather than followed, and the trailing-newline check and the append
    // both go through the same descriptor. A path-based check followed by a
    // path-based write is a race: the file can be replaced in between.
    //
    // O_APPEND means the record is written at the end of the file with a
    // single write, rather than a rewrite — a rewrite would destroy a pin
    // another writer added, which is exactly what the native store refuses
    // to do.
    let handle;
    try {
      handle = await open(
        path,
        constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
        0o600,
      );
    } catch (error) {
      if (error?.code === "ELOOP") {
        throw new NotARegularFileError(
          "the SSH host-key store is not a regular file; refusing to authenticate",
        );
      }
      throw new Error(`could not write the SSH host-key store: ${error?.message ?? error}`, {
        cause: error,
      });
    }

    try {
      const stats = await handle.stat();
      if (!stats.isFile()) {
        throw new NotARegularFileError(
          "the SSH host-key store is not a regular file; refusing to authenticate",
        );
      }

      // Only when the file exists and does not already end in a newline: a
      // previous writer that stopped mid-line must not have our record
      // welded onto the end of theirs.
      let needsSeparator = false;
      if (stats.size > 0) {
        const tail = Buffer.alloc(1);
        const { bytesRead } = await handle.read(tail, 0, 1, stats.size - 1);
        needsSeparator = bytesRead === 1 && tail[0] !== 0x0a;
      }

      const payload = Buffer.from(`${needsSeparator ? "\n" : ""}${body}`, "utf8");
      const { bytesWritten } = await handle.write(payload);
      if (bytesWritten !== payload.length) {
        // A short write leaves a torn record behind: the host key would be
        // pinned as a truncated blob, so the next connect with the same,
        // correct key would be refused as a mismatch — a lockout the user
        // cannot get out of. The native store refuses a short write for the
        // same reason, and the two stores have to agree.
        throw new PartialWriteError(
          `the SSH host-key store at ${path} was only partially written; refusing to authenticate`,
        );
      }
      await handle.sync();
    } catch (error) {
      if (error instanceof NotARegularFileError || error instanceof PartialWriteError) {
        throw error;
      }
      throw new Error(`could not write the SSH host-key store: ${error?.message ?? error}`, {
        cause: error,
      });
    } finally {
      await handle.close();
    }
  }

  /**
   * Add the host keys that earlier versions recorded elsewhere, once, like
   * `add_earlier_records` in the native store: OpenSSH took the store's path up
   * to its first space. Without them a known host would look like a new one.
   */
  async function addEarlierRecords(records) {
    const earlier = path.split(/[ \t]/, 1)[0];
    const marker = join(dirname(path), "known_hosts.imported");
    const isMissing = (error) => {
      if (error?.code === "ENOENT") {
        return null;
      }
      throw error;
    };
    if (earlier === path || (await stat(marker).catch(isMissing))) {
      return;
    }
    let contents = "";
    try {
      if ((await stat(earlier).catch(isMissing))?.isFile()) {
        contents = await readFile(earlier, "utf8");
      }
    } catch (error) {
      throw new HostKeyListError(
        `could not read the earlier SSH host-key list: ${error?.message ?? error}`,
        "Host keys saved by an earlier version could not be read. Correct that and connect again, " +
          "or scan and trust this host in Keys.",
      );
    }
    refuseRevocations(earlier, contents, "The host-key list of an earlier version");
    for (const line of contents.split("\n")) {
      const [hosts, algorithm, key] = line.trim().split(/\s+/);
      // A line with a pattern does not name each host it is about.
      if (!key || /^[#@|]|[*?!]/.test(hosts) || !isCompleteKey(algorithm, key)) {
        continue;
      }
      for (const host of asciiLowerCase(hosts).split(",").filter(Boolean)) {
        if (!records.has(host)) {
          await appendPin(host, algorithm, key);
          records.set(host, { algorithm, key });
        }
      }
    }
    if (contents) {
      await writeFile(marker, "");
    }
  }

  /**
   * Take the exclusive-create lockfile, returning the release callback.
   *
   * Blocking with a bounded wait rather than failing immediately: the critical
   * section is a small read and an append, so waiting is correct, and turning
   * contention into a failed connection would be a worse trade than a few
   * milliseconds of delay. If the lock cannot be taken in time, this throws —
   * the caller refuses to authenticate rather than proceeding unlocked.
   */
  async function acquireLock() {
    const deadline = Date.now() + lockTimeoutMs;
    await mkdir(dirname(resolvedLockPath), { recursive: true, mode: 0o700 });

    for (;;) {
      try {
        // `wx` is the exclusive create: the file is made only if it does not
        // exist, and `flush` writes the PID to disk before the handle closes.
        // It is done in one call rather than an open-then-write so that this
        // path is never checked and then used through the path — the file
        // could be replaced in between.
        //
        // The file is created empty and the PID written into it, so a reader
        // can catch it in the window before the write lands and see a
        // zero-length lock. That is safe: such a lock is held rather than
        // stale while it is young, and reclaimed once it is old (see the
        // staleness rule below).
        await writeFile(resolvedLockPath, `${process.pid}\n`, {
          encoding: "utf8",
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
        return async () => {
          await rm(resolvedLockPath, { force: true });
        };
      } catch (error) {
        if (error?.code !== "EEXIST") {
          throw new Error(`could not take the SSH host-key lock: ${error?.message ?? error}`, {
            cause: error,
          });
        }
      }

      // The holder may have died without releasing the lock. A lock file whose
      // process is gone is stale and would otherwise wedge every later
      // connection. A lock that names no holder — an unreadable or empty
      // one — is treated as LIVE, not stale, while it is young: taking a
      // lock whose holder is unknown would put two writers in the critical
      // section. A regular lock we can open that is old is reclaimed, by the
      // staleness rule below; a lock we cannot open, or one that is not a
      // regular file, never is.
      try {
        // Opened once, and both the PID and the age are read through the
        // descriptor, so the check and the read cannot disagree about which
        // file they are talking about.
        //
        // O_NONBLOCK, because opening a FIFO for reading blocks until a
        // writer appears: a FIFO at this path would hang the connect rather
        // than refuse it. O_NOFOLLOW, because a symlink here would let
        // another local user point the lock at a file of their choosing.
        const handle = await open(
          resolvedLockPath,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        let holder = Number.NaN;
        let age = 0;
        try {
          const stats = await handle.stat();
          if (stats.isFile()) {
            holder = Number.parseInt(await handle.readFile("utf8"), 10);
            age = Date.now() - stats.mtimeMs;
          }
          // A lock that is not a regular file — a FIFO, a device, a
          // directory — carries no PID and must not be read: none of them is
          // a lock we wrote, and a device's length is unknown, so reading it
          // to the end may never finish. So `holder` stays NaN and the lock
          // counts as LIVE below. We cannot prove it is stale, so we must
          // not take it.
        } finally {
          await handle.close();
        }
        // A lock whose holder we can name is stale when that process is gone,
        // or when the lock is old enough on its own. A lock we cannot parse —
        // the zero-length file a crash between the create and the write
        // leaves behind — has no holder to check, so its age is all there is,
        // and it is reclaimed on that alone. The age is a proxy: the
        // critical section is a small read and an append, so a writer is not
        // expected to hold a lock this long.
        const stale = age > LOCK_STALE_MS || (Number.isInteger(holder) && !isProcessAlive(holder));
        if (stale) {
          await rm(resolvedLockPath, { force: true });
          continue;
        }
      } catch {
        // The lock file vanished between the EEXIST and this read, or it
        // cannot be read at all — a symlink, a file we may not open. Either
        // way we cannot tell whether its holder is alive, so we must not
        // take the lock; try again and let the deadline refuse.
      }

      if (Date.now() >= deadline) {
        throw new Error(
          "the SSH host-key store is locked by another process; refusing to authenticate",
        );
      }
      await sleep(LOCK_POLL_MS);
    }
  }

  /** The records to check a host against, earlier ones included. */
  async function recordsFor(pattern) {
    const records = await load();
    if (!recordsForHost(records, pattern).length) {
      await addEarlierRecords(records);
    }
    return recordsForHost(records, pattern);
  }

  return {
    path,

    /** The kind of key recorded for a host. `verifyOrPin` reports any failure. */
    async recordedAlgorithm({ hostname, port }) {
      try {
        const pattern = knownHostsHostPattern(hostname, port);
        const release = await acquireLock();
        try {
          return (await recordsFor(pattern))[0]?.algorithm;
        } finally {
          await release();
        }
      } catch {
        return undefined;
      }
    },

    /**
     * Check the presented key for `hostname`/`port`, pinning it when nothing
     * is recorded.
     *
     * Throws rather than returning a verdict when the store cannot be read or
     * written. A caller that cannot verify must not authenticate.
     */
    async verifyOrPin({ hostname, port, keyBlob }) {
      const pattern = knownHostsHostPattern(hostname, port);
      const algorithm = hostKeyAlgorithmName(keyBlob);
      if (!algorithm) {
        throw new Error("SSH server presented an unusable host key");
      }
      const presented = Buffer.from(keyBlob).toString("base64");

      const release = await acquireLock();
      try {
        const known = await recordsFor(pattern);
        if (known.length) {
          return known.some(({ key }) => key === presented)
            ? { verdict: HOST_KEY_VERDICT.MATCHES }
            : { verdict: HOST_KEY_VERDICT.MISMATCH, pinned: known[0].key };
        }
        await appendPin(pattern, algorithm, presented);
        return { verdict: HOST_KEY_VERDICT.PINNED };
      } finally {
        await release();
      }
    },
  };
}
