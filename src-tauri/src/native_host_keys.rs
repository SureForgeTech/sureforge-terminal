//! #151 slice 1: durable trust-on-first-use store for native SSH host keys.
//!
//! The defect this closes: `connect_native_session` only verified a host key
//! when one was already pinned. A host configured `allowUnknown` therefore
//! authenticated with no host-key check at all — and because the first-seen key
//! was never recorded, it stayed in that state on every connect, forever. Not
//! "unverified once", which is what TOFU means, but unverified always.
//!
//! So the pin has to persist. It deliberately does NOT live under the per-session
//! temp roots in `native_transport` (those are `remove_dir_all`'d on teardown);
//! a pin written somewhere ephemeral presents as verification while providing
//! none, which is worse than not verifying at all.
//!
//! Scope: the direct ssh2 path verifies against this store (slice 1), and the
//! OpenSSH-driven jump path points `UserKnownHostsFile` at the same file
//! (slice 2). So OpenSSH is a second writer to it, by design.
//!
//! Concurrency (slice 3). Three writers can touch this file: this process,
//! another instance of the app, and `ssh` itself. The process-level mutex only
//! covers the first. A sidecar `known_hosts.lock` under `File::lock` covers the
//! second — cooperating app instances serialise load-decide-write through it.
//!
//! Nothing can make `ssh` take that lock, so the third is handled structurally
//! instead: writes are APPEND-ONLY. The store used to be rewritten wholesale
//! from a HashMap via temp+rename, which does not merely race an `ssh` append —
//! it replaces the file and destroys it. Never rewriting bytes we did not author
//! means a completed `ssh` pin cannot be lost that way.
//!
//! What is still racy, stated plainly: two writers meeting the SAME host for the
//! first time can both decide "unknown" and append. Closing that needs the
//! trust decision moved into Rust with `StrictHostKeyChecking=yes`, which is a
//! larger redesign than this.
//!
//! The cost of append-only is losing rename's crash atomicity: a torn write
//! leaves a malformed store, which `load` refuses. That is an availability
//! failure rather than a silent re-pin, which is the right way round — but it is
//! why the malformed-store error names the file and the recovery.

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

/// A durable `host -> (algorithm, base64 key)` map in OpenSSH `known_hosts`
/// shape: `hostname algorithm base64-key`, one record per line.
/// #475: host key algorithms refused outright, whether first seen, pinned or
/// explicitly approved. DSA keys are 1024-bit and signed with SHA-1. `ssh-rsa`
/// is deliberately not here: modern servers sign with rsa-sha2-256/512 while
/// the key blob still says `ssh-rsa`. Mirrored by `REFUSED_HOST_KEY_ALGORITHMS`
/// in apps/desktop/server/backend-host-keys.mjs; the shared conformance corpus
/// pins both.
pub(crate) const REFUSED_HOST_KEY_ALGORITHMS: [&str; 1] = ["ssh-dss"];

pub(crate) fn is_refused_host_key_algorithm(algorithm: &str) -> bool {
    REFUSED_HOST_KEY_ALGORITHMS.contains(&algorithm)
}

pub(crate) fn weak_host_key_message(hostname: &str, port: impl std::fmt::Display) -> String {
    format!(
        "{hostname}:{port} offered only a DSA (ssh-dss) host key, which is too weak to trust, \
         so the connection was refused and credentials were not sent. Ask the server's \
         administrator to add an Ed25519 or ECDSA host key."
    )
}

pub(crate) struct NativeHostKeyStore {
    path: PathBuf,
    /// Sidecar, not the trust file itself: `ssh` rewrites `known_hosts` on some
    /// paths, and a lock is only meaningful if the inode holding it is stable.
    lock_path: PathBuf,
    guard: Mutex<()>,
}

/// Outcome of checking a presented key against the store.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum HostKeyVerdict {
    /// Nothing was pinned for this host; the presented key has been recorded.
    Pinned,
    /// The presented key matches what was pinned.
    Matches,
    /// A different key is pinned. The caller MUST NOT authenticate.
    Mismatch { pinned: String },
}

pub(crate) type SharedNativeHostKeyStore = Arc<NativeHostKeyStore>;

/// #151 slice 2: the OpenSSH-driven jump path needs the same durable location,
/// but only as a constant path — it hands verification to `ssh` via a config
/// file rather than checking keys itself. Threading the store through the five
/// jump/mosh helper signatures and their 19 call sites purely to carry that
/// constant would be churn, so the resolved path is published once at setup.
static DURABLE_HOST_KEYS: OnceLock<SharedNativeHostKeyStore> = OnceLock::new();

/// Publish the durable store. Called once from Tauri setup; later calls are
/// ignored, so a test or a second init cannot repoint trust state at runtime.
pub(crate) fn publish_durable_host_keys(store: SharedNativeHostKeyStore) {
    let _ = DURABLE_HOST_KEYS.set(store);
}

/// The durable `known_hosts` path, once it is ready for OpenSSH to check
/// `host_pattern` against it (see `NativeHostKeyStore::path_for_openssh`), and
/// the kind of key recorded for the host, if any.
///
/// #151 slice 3: this is an error rather than an `Option` with a fallback. It
/// used to fall back to the per-session file, which is the very thing that made
/// unpinned hops first-use-forever — so the fallback quietly reinstated the
/// defect slice 2 fixed, in exactly the case where something had already gone
/// wrong. Refusing is the fail-closed direction, and it guards the consequence
/// no matter where publication moves to.
pub(crate) fn durable_known_hosts(
    host_pattern: &str,
) -> Result<(&'static Path, Option<String>), String> {
    let store = DURABLE_HOST_KEYS.get().ok_or_else(|| {
        "durable SSH host-key state was never initialised; refusing to connect".to_string()
    })?;
    let path = store.path_for_openssh(host_pattern)?;
    let name = openssh_spelling(&host_pattern.to_ascii_lowercase());
    Ok((path, store.recorded_algorithm(&name)))
}

/// OpenSSH's own spelling of a host pattern. It writes numeric addresses in one
/// form, `::1` for `0:0::1`, and looks them up and records them that way.
fn openssh_spelling(host_pattern: &str) -> String {
    let (open, address, rest) = match host_pattern
        .strip_prefix('[')
        .and_then(|inner| inner.split_once(']'))
    {
        Some((address, port)) => ("[", address, format!("]{port}")),
        None => ("", host_pattern, String::new()),
    };
    let is_short_ipv4 = address.split('.').count() <= 4
        && address
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()));
    if is_short_ipv4 {
        // The system reads `127.1` for OpenSSH too. No name is looked up.
        let ip = std::net::ToSocketAddrs::to_socket_addrs(&(address, 0))
            .ok()
            .and_then(|mut found| found.next());
        return ip.map_or(host_pattern.to_string(), |ip| {
            format!("{open}{}{rest}", ip.ip())
        });
    }
    let (ip, zone) = address.split_at(address.find('%').unwrap_or(address.len()));
    match ip.parse::<std::net::Ipv6Addr>() {
        Ok(ip) => format!("{open}{ip}{zone}{rest}"),
        Err(_) => host_pattern.to_string(),
    }
}

/// The records of the store by host, in lower case like the patterns looked up.
struct HostKeyRecords {
    by_host: HashMap<String, (String, String)>,
    /// Hosts recorded with more than one key.
    ambiguous: HashSet<String>,
    /// Hosts whose key is cut short, with the line it is on.
    incomplete: HashMap<String, usize>,
    /// Hosts whose key is recorded only inside a certificate.
    certificates: HashSet<String>,
}

impl HostKeyRecords {
    /// The records to check a host against, by name: the one under this name, or
    /// else those under other spellings of its address, OpenSSH's own first.
    fn for_host(&self, name: &str) -> Vec<(&String, &(String, String))> {
        if let Some(record) = self.by_host.get_key_value(name) {
            return vec![record];
        }
        let own = openssh_spelling(name);
        let mut others: Vec<_> = self
            .by_host
            .iter()
            .filter(|(other, _)| openssh_spelling(other) == own)
            .collect();
        others.sort_by_key(|(other, _)| (**other != own, *other));
        others
    }
}

/// The name for a key of a type that this app does not know. Earlier versions
/// also recorded host certificates under it.
pub(crate) const UNKNOWN_ALGORITHM: &str = "unknown";

/// A list that revokes keys is not used: only approved keys count then.
fn refuse_revocations(path: &Path, contents: &str) -> Result<(), String> {
    let revocation = contents
        .lines()
        .position(|line| line.split_whitespace().next() == Some("@revoked"));
    match revocation {
        Some(index) => Err(format!(
            "The host-key list at {} revokes a key at line {}, and this app does not check \
             revoked keys, so it connects only to hosts with an approved key. Scan and trust \
             this host in Keys, or remove that line.",
            path.display(),
            index + 1
        )),
        None => Ok(()),
    }
}

/// The next length-prefixed part, or `None` when it is not all there.
fn take_part<'a>(rest: &mut &'a [u8]) -> Option<&'a [u8]> {
    let (length, after) = rest.split_first_chunk::<4>()?;
    let (part, after) = after.split_at_checked(u32::from_be_bytes(*length) as usize)?;
    *rest = after;
    Some(part)
}

/// The algorithm and base64 key inside a host certificate. `None` when this is
/// not a certificate of a known type, or when it ends before the key does.
///
/// Only the key counts: who signed the certificate, for which names and until
/// when is not checked, so a host is trusted by its key as any other. The parts
/// are the ones libssh2 reads to check the handshake: the type, a nonce, the key.
pub(crate) fn key_in_certificate(blob: &[u8]) -> Option<(String, String)> {
    let mut rest = blob;
    let certificate_type = std::str::from_utf8(take_part(&mut rest)?).ok()?;
    let algorithm = certificate_type.strip_suffix("-cert-v01@openssh.com")?;
    let part_count = match algorithm {
        "ssh-ed25519" => 1,
        "ssh-rsa" | "ecdsa-sha2-nistp256" | "ecdsa-sha2-nistp384" | "ecdsa-sha2-nistp521" => 2,
        _ => return None,
    };
    take_part(&mut rest)?;
    let mut parts = vec![algorithm.as_bytes()];
    for _ in 0..part_count {
        parts.push(take_part(&mut rest)?);
    }
    Some((algorithm.to_string(), encode_parts(&parts)))
}

fn encode_parts(parts: &[&[u8]]) -> String {
    let mut blob = Vec::new();
    for part in parts {
        blob.extend((part.len() as u32).to_be_bytes());
        blob.extend(*part);
    }
    BASE64_STANDARD.encode(blob)
}

/// Whether a recorded key is whole: base64 of length-prefixed parts that end
/// exactly at its end, starting with the algorithm. OpenSSH skips a record whose
/// key is not, as if the host had none.
fn is_complete_key(algorithm: &str, key: &str) -> bool {
    let Ok(blob) = BASE64_STANDARD.decode(key) else {
        return false;
    };
    let mut rest = blob.as_slice();
    let mut parts = Vec::new();
    while let Some(part) = take_part(&mut rest) {
        parts.push(part);
    }
    // A key can also be cut exactly between two parts.
    let has_every_part = match algorithm {
        "ssh-ed25519" => parts.len() == 2,
        "ssh-dss" => parts.len() == 5,
        "sk-ecdsa-sha2-nistp256@openssh.com" => parts.len() == 4,
        "ssh-rsa" | "sk-ssh-ed25519@openssh.com" => parts.len() == 3,
        _ if algorithm.starts_with("ecdsa-sha2-") => parts.len() == 3,
        _ => parts.len() >= 2,
    };
    rest.is_empty() && has_every_part && parts[0] == algorithm.as_bytes()
}

/// A whole key for tests, different for each `fill`.
#[cfg(test)]
pub(crate) fn sample_key(algorithm: &str, fill: u8) -> String {
    let body = [fill; 32];
    let mut parts = vec![algorithm.as_bytes(), &body];
    if algorithm != "ssh-ed25519" {
        parts.push(&[7; 32]);
    }
    encode_parts(&parts)
}

impl NativeHostKeyStore {
    /// `dir` is the app-data directory; the store lives in `<dir>/ssh/known_hosts`.
    /// Resolved through Tauri at setup rather than hard-coded, so it follows the
    /// bundle identifier.
    pub(crate) fn new(dir: &Path) -> Result<Self, String> {
        let ssh_dir = dir.join("ssh");
        fs::create_dir_all(&ssh_dir)
            .map_err(|error| format!("could not create SSH host-key directory: {error}"))?;
        #[cfg(unix)]
        {
            // 0700: the pinned keys are not secret, but the directory is trust
            // state — another local user must not be able to add a pin.
            let mut perms = fs::metadata(&ssh_dir)
                .map_err(|error| format!("could not stat SSH host-key directory: {error}"))?
                .permissions();
            perms.set_mode(0o700);
            fs::set_permissions(&ssh_dir, perms)
                .map_err(|error| format!("could not secure SSH host-key directory: {error}"))?;
        }
        Ok(Self {
            path: ssh_dir.join("known_hosts"),
            lock_path: ssh_dir.join("known_hosts.lock"),
            guard: Mutex::new(()),
        })
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    /// The app-data directory this store was built from, so a test can rebuild
    /// the store at the same location and prove the pin really persisted.
    #[cfg(test)]
    pub(crate) fn root(&self) -> &Path {
        self.path
            .parent()
            .and_then(|ssh| ssh.parent())
            .expect("store path always has <root>/ssh/known_hosts shape")
    }

    /// Check `presented` for `host_pattern`, pinning it when nothing is recorded.
    ///
    /// Fails closed: an unreadable or malformed store, or a poisoned lock, is an
    /// error rather than an empty map. Silently treating a damaged store as
    /// "nothing pinned" would re-pin whatever answered the socket, which is the
    /// exact hole this closes.
    pub(crate) fn verify_or_pin(
        &self,
        host_pattern: &str,
        algorithm: &str,
        presented: &str,
    ) -> Result<HostKeyVerdict, String> {
        if algorithm.trim().is_empty() || presented.trim().is_empty() {
            return Err("SSH server presented an unusable host key".to_string());
        }
        let _guard = self.lock_in_process();

        // Held across load-decide-append so a second app instance cannot
        // interleave. `ssh` does not take this lock and cannot be made to —
        // see the module header for what that leaves open.
        let _file_lock = self.lock_across_processes()?;

        let host_pattern = host_pattern.to_ascii_lowercase();
        let records = self.records_for(&host_pattern)?;
        let known = records.for_host(&host_pattern);
        match known.first() {
            Some(_) if known.iter().any(|(_, (_, pinned))| pinned == presented) => {
                Ok(HostKeyVerdict::Matches)
            }
            Some((_, (_, pinned))) => Ok(HostKeyVerdict::Mismatch {
                pinned: pinned.clone(),
            }),
            None => {
                // Written BEFORE the caller authenticates, so a crash between
                // pinning and auth leaves the key pinned rather than unpinned.
                self.append_pin(&host_pattern, algorithm, presented)?;
                Ok(HostKeyVerdict::Pinned)
            }
        }
    }

    /// The records to decide about a host with, earlier ones included. When those
    /// cannot be added, only a host that already has a record can go on.
    fn records_for(&self, host_pattern: &str) -> Result<HostKeyRecords, String> {
        let mut records = self.load()?;
        let earlier = self.read_earlier_records();
        if let Ok(Some((path, contents))) = &earlier {
            refuse_revocations(path, contents)?;
        }
        let is_listed = !records.for_host(host_pattern).is_empty();
        let added = earlier.and_then(|earlier| match earlier {
            Some((_, contents)) => self.add_earlier_records(&mut records, &contents),
            None => Ok(0),
        });
        if !is_listed {
            added.map_err(|error| {
                format!(
                    "Host keys saved by an earlier version could not be added to the app's list: \
                     {error}. Correct that and connect again, or scan and trust this host in Keys."
                )
            })?;
        }
        Ok(records)
    }

    fn lock_in_process(&self) -> std::sync::MutexGuard<'_, ()> {
        // #151 slice 3: a poisoned mutex used to fail every later connection
        // until restart. This guard protects `()`, not an in-memory copy of the
        // trust state — a panic cannot leave it half-mutated, and every verdict
        // below is still re-derived from the file under the cross-process lock.
        // So poisoning carries no security signal here, and refusing forever was
        // a self-inflicted outage rather than a safety measure.
        match self.guard.lock() {
            Ok(guard) => guard,
            Err(poisoned) => {
                eprintln!(
                    "[terminal-workspace] SSH host-key store mutex was poisoned by an earlier panic; \
                     re-reading trust state from disk"
                );
                let guard = poisoned.into_inner();
                self.guard.clear_poison();
                guard
            }
        }
    }

    /// Take the cross-process lock, returning the handle whose drop releases it.
    ///
    /// Blocking rather than `try_lock`: the critical section is a small bounded
    /// read and append, so waiting is correct — turning contention into a failed
    /// connection would be a worse trade than a few milliseconds of delay.
    fn lock_across_processes(&self) -> Result<fs::File, String> {
        if let Ok(metadata) = fs::symlink_metadata(&self.lock_path) {
            if !metadata.is_file() {
                return Err(
                    "the SSH host-key lock is not a regular file; refusing to authenticate"
                        .to_string(),
                );
            }
        }
        let mut options = fs::OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        options.mode(0o600);
        let file = options
            .open(&self.lock_path)
            .map_err(|error| format!("could not open the SSH host-key lock: {error}"))?;
        file.lock()
            .map_err(|error| format!("could not lock the SSH host-key store: {error}"))?;
        Ok(file)
    }

    /// Where earlier versions recorded host keys for connections made through
    /// OpenSSH: the store's path up to its first space. `None` when the path has
    /// no space, because then it was this same file.
    fn earlier_records_path(&self) -> Option<PathBuf> {
        let path = self.path.to_str()?;
        let (earlier, _) = path.split_once([' ', '\t'])?;
        Some(PathBuf::from(earlier))
    }

    /// The file that earlier versions recorded host keys in, and what it holds.
    /// `None` when there is none, or when its records were added already.
    fn read_earlier_records(&self) -> Result<Option<(PathBuf, String)>, String> {
        let Some(path) = self.earlier_records_path() else {
            return Ok(None);
        };
        if self.imported_marker().exists() {
            return Ok(None);
        }
        match fs::metadata(&path) {
            Ok(metadata) if metadata.is_file() => {}
            Ok(_) => return Ok(None),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("{}: {error}", path.display())),
        }
        let contents = fs::read(&path).map_err(|error| format!("{}: {error}", path.display()))?;
        let contents = String::from_utf8_lossy(&contents).into_owned();
        Ok(Some((path, contents)))
    }

    fn imported_marker(&self) -> PathBuf {
        self.path.with_file_name("known_hosts.imported")
    }

    /// Add the host keys that earlier versions recorded elsewhere, so hosts first
    /// seen by those versions are still checked. Returns how many were added.
    ///
    /// The earlier file is only read. A host already in this store keeps its
    /// record, and lines that are not plain records are skipped. This happens
    /// once: afterwards, removing a record from the store has to stay effective.
    /// Until it has succeeded, no host is accepted on first use.
    fn add_earlier_records(
        &self,
        records: &mut HostKeyRecords,
        contents: &str,
    ) -> Result<usize, String> {
        let mut added = 0;
        for line in contents.lines() {
            let mut fields = line.split_whitespace();
            let (Some(hosts), Some(algorithm), Some(key)) =
                (fields.next(), fields.next(), fields.next())
            else {
                continue;
            };
            // OpenSSH skips a record whose key is cut short, and a line with a
            // pattern does not name each host it is about.
            if hosts.starts_with(['#', '@', '|'])
                || hosts.contains(['*', '?', '!'])
                || !is_complete_key(algorithm, key)
            {
                continue;
            }
            for host in hosts.split(',').filter(|host| !host.is_empty()) {
                let host = host.to_ascii_lowercase();
                if records.by_host.contains_key(&host) {
                    continue;
                }
                self.append_pin(&host, algorithm, key)?;
                records
                    .by_host
                    .insert(host, (algorithm.to_string(), key.to_string()));
                added += 1;
            }
        }
        let done_path = self.imported_marker();
        fs::write(&done_path, "").map_err(|error| format!("{}: {error}", done_path.display()))?;
        Ok(added)
    }

    /// The kind of key recorded for a host, to ask the server for it. `None` when
    /// there is none or the list is not usable, which `verify_or_pin` reports.
    pub(crate) fn recorded_algorithm(&self, host_pattern: &str) -> Option<String> {
        let _guard = self.lock_in_process();
        let _file_lock = self.lock_across_processes().ok()?;
        let name = host_pattern.to_ascii_lowercase();
        let records = self.records_for(&name).ok()?;
        records
            .for_host(&name)
            .first()
            .map(|(_, (algorithm, _))| algorithm.clone())
    }

    /// The store's path for OpenSSH, which reads and extends the file itself.
    /// An error when the file could not give one clear answer for the host.
    fn path_for_openssh(&self, host_pattern: &str) -> Result<&Path, String> {
        let _guard = self.lock_in_process();
        let _file_lock = self.lock_across_processes()?;
        let name = host_pattern.to_ascii_lowercase();
        let records = self.records_for(&name)?;
        let own = openssh_spelling(&name);
        // OpenSSH does not read the key inside a certificate, nor a record under
        // another spelling, so it gets one of its own.
        let is_readable =
            records.by_host.contains_key(&own) && !records.certificates.contains(&own);
        let sources = match records.by_host.get_key_value(&own) {
            Some(record) => vec![record],
            None => records.for_host(&name),
        };
        let torn = records.incomplete.get(&name).or_else(|| {
            let mut unusable = sources
                .iter()
                .filter(|(_, (algorithm, key))| !is_complete_key(algorithm, key));
            unusable.find_map(|(source, _)| records.incomplete.get(*source))
        });
        if let Some(line) = torn {
            return Err(self.malformed_at(*line));
        }
        let differ = sources.iter().any(|(source, (_, key))| {
            key != &sources[0].1 .1 || (*source != &own && records.ambiguous.contains(*source))
        });
        if differ || records.ambiguous.contains(&name) {
            return Err(format!(
                "The app's host-key list at {} has different keys for {host_pattern}. Remove the \
                 outdated line and connect again, or scan and trust this host in Keys.",
                self.path.display()
            ));
        }
        if let Some((_, (algorithm, key))) = sources.first().filter(|_| !is_readable) {
            self.append_pin(&own, algorithm, key)?;
        }
        Ok(self.path())
    }

    fn malformed_at(&self, line: usize) -> String {
        format!(
            "the SSH host-key store at {} is malformed at line {line}; refusing to \
             authenticate. Remove that line, or delete the file to re-pin from \
             scratch, then reconnect.",
            self.path.display()
        )
    }

    /// The last record for a host counts, unless it only spells the host
    /// differently: earlier versions could record one server under two
    /// spellings, and then the key seen first stays the trusted one.
    fn load(&self) -> Result<HostKeyRecords, String> {
        let mut records = HashMap::new();
        let mut ambiguous = HashSet::new();
        let mut incomplete = HashMap::new();
        let mut certificates = HashSet::new();
        let metadata = match fs::symlink_metadata(&self.path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(HostKeyRecords {
                    by_host: records,
                    ambiguous,
                    incomplete,
                    certificates,
                })
            }
            Err(error) => return Err(format!("could not read the SSH host-key store: {error}")),
        };
        if !metadata.is_file() {
            // A symlink or directory here means something is manipulating trust
            // state. Refuse rather than follow it.
            return Err(
                "the SSH host-key store is not a regular file; refusing to authenticate"
                    .to_string(),
            );
        }

        let contents = fs::read_to_string(&self.path)
            .map_err(|error| format!("could not read the SSH host-key store: {error}"))?;
        refuse_revocations(&self.path, &contents)?;
        let mut spellings: HashMap<String, String> = HashMap::new();
        for (index, line) in contents.lines().enumerate() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let mut fields = line.split_whitespace();
            match (fields.next(), fields.next(), fields.next()) {
                (Some(host), Some(algorithm), Some(key)) => {
                    let name = host.to_ascii_lowercase();
                    let certified = (algorithm == UNKNOWN_ALGORITHM)
                        .then(|| BASE64_STANDARD.decode(key).ok())
                        .flatten()
                        .and_then(|blob| key_in_certificate(&blob));
                    let (algorithm, key) = match &certified {
                        Some((algorithm, key)) => (algorithm.as_str(), key.as_str()),
                        None => (algorithm, key),
                    };
                    if certified.is_some() {
                        certificates.insert(name.clone());
                    } else {
                        certificates.remove(&name);
                    }
                    if !is_complete_key(algorithm, key) {
                        incomplete.insert(name.clone(), index + 1);
                    }
                    if records
                        .get(&name)
                        .is_some_and(|(_, known): &(String, String)| known != key)
                    {
                        ambiguous.insert(name.clone());
                    }
                    let spelling = spellings
                        .entry(name.clone())
                        .or_insert_with(|| host.to_string());
                    if spelling == host {
                        records.insert(name, (algorithm.to_string(), key.to_string()));
                    }
                }
                _ => return Err(self.malformed_at(index + 1)),
            }
        }
        Ok(HostKeyRecords {
            by_host: records,
            ambiguous,
            incomplete,
            certificates,
        })
    }

    /// Append one record. Never rewrites a line it did not author, so a pin that
    /// `ssh` appended to this same file cannot be destroyed by our write —
    /// which the previous whole-file temp+rename did, silently.
    fn append_pin(&self, host: &str, algorithm: &str, key: &str) -> Result<(), String> {
        let parent = self
            .path
            .parent()
            .ok_or_else(|| "SSH host-key store has no parent directory".to_string())?;

        // Only when the file exists and does not already end in a newline: a
        // previous writer that stopped mid-line must not have our record welded
        // onto the end of theirs.
        let needs_separator = match fs::read(&self.path) {
            Ok(existing) => !existing.is_empty() && !existing.ends_with(b"\n"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
            Err(error) => return Err(format!("could not read the SSH host-key store: {error}")),
        };

        let mut body = String::new();
        if needs_separator {
            body.push('\n');
        }
        body.push_str(&format!("{host} {algorithm} {key}\n"));

        let mut options = fs::OpenOptions::new();
        options.append(true).create(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options
            .open(&self.path)
            .map_err(|error| format!("could not write the SSH host-key store: {error}"))?;

        // Re-check through the OPEN descriptor, not the path: between the
        // regular-file check in load() and here, the path could have been
        // swapped for a symlink pointing somewhere else.
        #[cfg(unix)]
        {
            let opened = file
                .metadata()
                .map_err(|error| format!("could not stat the SSH host-key store: {error}"))?;
            if !opened.is_file() {
                return Err(
                    "the SSH host-key store is not a regular file; refusing to authenticate"
                        .to_string(),
                );
            }
        }

        // One write for the whole record. append(true) puts each write at EOF
        // even with concurrent appenders, so a single call is the closest thing
        // to an atomic record that this gives us; a short write would leave a
        // torn line, so it is an error rather than something to retry into.
        let written = file
            .write(body.as_bytes())
            .map_err(|error| format!("could not write the SSH host-key store: {error}"))?;
        if written != body.len() {
            return Err(format!(
                "the SSH host-key store at {} was only partially written; refusing to authenticate",
                self.path.display()
            ));
        }
        file.sync_all()
            .map_err(|error| format!("could not flush the SSH host-key store: {error}"))?;
        drop(file);

        // Sync the directory so the record is durable, not just the file's data.
        if let Ok(dir) = fs::File::open(parent) {
            let _ = dir.sync_all();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::process;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// Matches the convention the native_transport tests use, rather than
    /// pulling in a temp-dir crate for this alone.
    ///
    /// #274: the counter carries the uniqueness. pid is shared across the whole
    /// test binary and the nanos are coarser than they look, so two same-label
    /// roots created together used to collide.
    static TEMP_ROOT_SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time should be after unix epoch")
                .as_nanos();
            let seq = TEMP_ROOT_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "tw-host-keys-{label}-{}-{nanos}-{seq}",
                process::id()
            ));
            fs::create_dir_all(&root).expect("test root should be created");
            Self(root)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn temp_store(label: &str) -> (TempRoot, NativeHostKeyStore) {
        let dir = TempRoot::new(label);
        let store = NativeHostKeyStore::new(dir.path()).expect("store");
        (dir, store)
    }

    fn add_earlier(store: &NativeHostKeyStore) -> Result<usize, String> {
        let mut records = store.load()?;
        match store.read_earlier_records()? {
            Some((_, contents)) => store.add_earlier_records(&mut records, &contents),
            None => Ok(0),
        }
    }

    /// Non-blank, non-comment records, in file order.
    fn pin_lines(store: &NativeHostKeyStore) -> Vec<String> {
        fs::read_to_string(store.path())
            .unwrap_or_default()
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with('#'))
            .map(str::to_string)
            .collect()
    }

    /// #151 slice 3. Two SEPARATE stores over one directory — separate stores so
    /// they hold separate mutexes, which is what makes this exercise the
    /// cross-process `File::lock` rather than the in-process one. Both meet the
    /// same host at once; exactly one pin may result.
    #[test]
    fn concurrent_stores_pin_the_same_host_exactly_once() {
        let dir = TempRoot::new("concurrent-same-host");
        let one = NativeHostKeyStore::new(dir.path()).expect("store");
        let two = NativeHostKeyStore::new(dir.path()).expect("store");
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));

        let gate = barrier.clone();
        let first = std::thread::spawn(move || {
            gate.wait();
            one.verify_or_pin("host.example", "ssh-ed25519", "AAAAKEY")
        });
        let gate = barrier.clone();
        let second = std::thread::spawn(move || {
            gate.wait();
            two.verify_or_pin("host.example", "ssh-ed25519", "AAAAKEY")
        });

        let mut verdicts = vec![
            first.join().expect("thread").expect("verdict"),
            second.join().expect("thread").expect("verdict"),
        ];
        verdicts.sort_by_key(|verdict| format!("{verdict:?}"));
        assert_eq!(
            verdicts,
            vec![HostKeyVerdict::Matches, HostKeyVerdict::Pinned],
            "one writer pins, the other must observe that pin — not pin again"
        );

        let reader = NativeHostKeyStore::new(dir.path()).expect("store");
        assert_eq!(
            pin_lines(&reader),
            vec!["host.example ssh-ed25519 AAAAKEY".to_string()]
        );
    }

    /// The same arrangement with different hosts: neither may lose the other's
    /// record. This is what the old whole-file rewrite could not guarantee.
    #[test]
    fn concurrent_stores_preserve_each_others_hosts() {
        let dir = TempRoot::new("concurrent-distinct-hosts");
        let one = NativeHostKeyStore::new(dir.path()).expect("store");
        let two = NativeHostKeyStore::new(dir.path()).expect("store");
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));

        let gate = barrier.clone();
        let first = std::thread::spawn(move || {
            gate.wait();
            one.verify_or_pin("alpha.example", "ssh-ed25519", "AAAAALPHA")
        });
        let gate = barrier.clone();
        let second = std::thread::spawn(move || {
            gate.wait();
            two.verify_or_pin("beta.example", "ssh-rsa", "AAAABETA")
        });
        assert_eq!(
            first.join().expect("thread").expect("verdict"),
            HostKeyVerdict::Pinned
        );
        assert_eq!(
            second.join().expect("thread").expect("verdict"),
            HostKeyVerdict::Pinned
        );

        let reader = NativeHostKeyStore::new(dir.path()).expect("store");
        let mut lines = pin_lines(&reader);
        lines.sort();
        assert_eq!(
            lines,
            vec![
                "alpha.example ssh-ed25519 AAAAALPHA".to_string(),
                "beta.example ssh-rsa AAAABETA".to_string(),
            ]
        );
    }

    /// The race this slice exists for. `ssh` shares this file and does not take
    /// our lock, so it can append between our read and our write. Under the old
    /// whole-file temp+rename that appended pin was destroyed; append-only keeps
    /// it. Modelled deterministically rather than by racing a real ssh.
    #[test]
    fn an_external_append_survives_our_next_pin() {
        let (dir, store) = temp_store("external-append");
        store
            .verify_or_pin("ours.example", "ssh-ed25519", "AAAAOURS")
            .expect("first pin");

        // What `ssh` writes with accept-new: a plain record, appended.
        let mut existing = fs::read_to_string(store.path()).expect("read");
        existing.push_str("theirs.example ssh-ed25519 AAAATHEIRS\n");
        fs::write(store.path(), existing).expect("external append");

        store
            .verify_or_pin("later.example", "ssh-ed25519", "AAAALATER")
            .expect("later pin");

        let mut lines = pin_lines(&store);
        lines.sort();
        assert_eq!(
            lines,
            vec![
                "later.example ssh-ed25519 AAAALATER".to_string(),
                "ours.example ssh-ed25519 AAAAOURS".to_string(),
                "theirs.example ssh-ed25519 AAAATHEIRS".to_string(),
            ],
            "a pin ssh appended must survive our later write"
        );
        drop(dir);
    }

    /// A record appended by `ssh` must also be honoured as a pin, not just
    /// preserved as bytes — otherwise the shared file is only half shared.
    #[test]
    fn an_externally_pinned_host_is_verified_against() {
        let (dir, store) = temp_store("external-pin-honoured");
        fs::write(store.path(), "theirs.example ssh-ed25519 AAAATHEIRS\n").expect("seed");

        assert_eq!(
            store
                .verify_or_pin("theirs.example", "ssh-ed25519", "AAAATHEIRS")
                .expect("verdict"),
            HostKeyVerdict::Matches
        );
        assert!(matches!(
            store.verify_or_pin("theirs.example", "ssh-ed25519", "DIFFERENT"),
            Ok(HostKeyVerdict::Mismatch { .. })
        ));
        drop(dir);
    }

    /// #151 slice 3: a panic elsewhere used to poison the mutex and fail every
    /// later connection until restart. The guard protects `()`, so nothing can
    /// be half-mutated and refusing forever bought no safety.
    #[test]
    fn a_poisoned_mutex_does_not_disable_the_store() {
        let (dir, store) = temp_store("poisoned-mutex");
        let store = std::sync::Arc::new(store);

        let panicking = {
            let store = store.clone();
            std::thread::spawn(move || {
                let _held = store.guard.lock().expect("lock");
                panic!("poison the guard");
            })
        };
        assert!(panicking.join().is_err(), "the thread must actually panic");
        assert!(store.guard.is_poisoned());

        assert_eq!(
            store
                .verify_or_pin("host.example", "ssh-ed25519", "AAAAKEY")
                .expect("a poisoned guard must not block a verdict"),
            HostKeyVerdict::Pinned
        );
        assert!(!store.guard.is_poisoned(), "the poison should be cleared");
        drop(dir);
    }

    /// A torn line cannot be silently ignored, and the refusal has to tell the
    /// user how to get out of it — a fail-closed store with no stated recovery
    /// is a dead end.
    #[test]
    fn a_malformed_store_names_the_file_and_the_recovery() {
        let (dir, store) = temp_store("malformed-recovery");
        fs::write(store.path(), "host.example ssh-ed25519\n").expect("seed a torn line");

        let error = store
            .verify_or_pin("other.example", "ssh-ed25519", "AAAAKEY")
            .expect_err("a malformed store must refuse");
        assert!(
            error.contains(&store.path().display().to_string()),
            "{error}"
        );
        assert!(error.contains("delete the file"), "{error}");
        drop(dir);
    }

    /// Appending after a writer that stopped mid-line must not weld our record
    /// onto the end of theirs and turn one torn line into one plausible-looking
    /// wrong line.
    #[test]
    fn a_pin_after_an_unterminated_line_starts_on_its_own_line() {
        let (dir, store) = temp_store("unterminated");
        // Well-formed but missing its trailing newline.
        fs::write(store.path(), "theirs.example ssh-ed25519 AAAATHEIRS").expect("seed");

        store
            .verify_or_pin("ours.example", "ssh-ed25519", "AAAAOURS")
            .expect("pin");

        let mut lines = pin_lines(&store);
        lines.sort();
        assert_eq!(
            lines,
            vec![
                "ours.example ssh-ed25519 AAAAOURS".to_string(),
                "theirs.example ssh-ed25519 AAAATHEIRS".to_string(),
            ]
        );
        drop(dir);
    }

    #[test]
    fn pins_on_first_sight_then_matches() {
        let (_dir, store) = temp_store("pin-first");
        assert_eq!(
            store.verify_or_pin("example:2222", "ssh-ed25519", "AAAAKEY1"),
            Ok(HostKeyVerdict::Pinned)
        );
        assert_eq!(
            store.verify_or_pin("example:2222", "ssh-ed25519", "AAAAKEY1"),
            Ok(HostKeyVerdict::Matches)
        );
    }

    #[test]
    fn rejects_a_changed_key_without_overwriting_the_pin() {
        let (_dir, store) = temp_store("changed-key");
        store
            .verify_or_pin("example:2222", "ssh-ed25519", "AAAAKEY1")
            .expect("first pin");
        let verdict = store
            .verify_or_pin("example:2222", "ssh-ed25519", "AAAAKEY2")
            .expect("verdict");
        assert_eq!(
            verdict,
            HostKeyVerdict::Mismatch {
                pinned: "AAAAKEY1".to_string()
            }
        );
        // The original pin must survive a mismatch — otherwise an attacker who
        // can reach the socket could simply overwrite trust.
        assert_eq!(
            store.verify_or_pin("example:2222", "ssh-ed25519", "AAAAKEY1"),
            Ok(HostKeyVerdict::Matches)
        );
    }

    #[test]
    fn survives_reconstruction_from_disk() {
        let (dir, store) = temp_store("reconstruct");
        store
            .verify_or_pin("example:2222", "ssh-ed25519", "AAAAKEY1")
            .expect("pin");
        drop(store);

        // The whole point of the ticket: a pin that does not survive is not TOFU.
        let reopened = NativeHostKeyStore::new(dir.path()).expect("reopen");
        assert_eq!(
            reopened.verify_or_pin("example:2222", "ssh-ed25519", "AAAAKEY1"),
            Ok(HostKeyVerdict::Matches)
        );
    }

    #[test]
    fn a_host_has_one_record_however_it_is_spelled() {
        let (_root, store) = temp_store("spelling");
        fs::write(store.path(), "Web.Example ssh-ed25519 AAAAFIRST\n").expect("seed");
        for name in ["web.example", "WEB.example", "Web.Example"] {
            assert_eq!(
                store.verify_or_pin(name, "ssh-ed25519", "AAAAFIRST"),
                Ok(HostKeyVerdict::Matches)
            );
        }
        assert_eq!(pin_lines(&store).len(), 1);

        // Two spellings with different keys: the key seen first is the one kept.
        fs::write(
            store.path(),
            "web.example ssh-ed25519 AAAAFIRST\nWeb.Example ssh-ed25519 AAAALATER\n",
        )
        .expect("seed");
        assert_eq!(
            store.verify_or_pin("Web.Example", "ssh-ed25519", "AAAALATER"),
            Ok(HostKeyVerdict::Mismatch {
                pinned: "AAAAFIRST".to_string()
            })
        );
    }

    #[test]
    fn host_keys_recorded_by_earlier_versions_are_added_once() {
        let root = TempRoot::new("earlier");
        let store = NativeHostKeyStore::new(&root.path().join("App Data")).expect("store");
        let earlier = root.path().join("App");
        let ed = |fill| sample_key("ssh-ed25519", fill);
        let (old, kept, new) = (ed(1), ed(2), ed(3));
        let far = sample_key("ssh-rsa", 5);
        let contents = format!(
            "# note\n\nknown.example ssh-ed25519 {old}\n\
             Only.Example,192.0.2.7 ssh-ed25519 {kept}\n[far.example]:2222 ssh-rsa {far}\n\
             torn.example ssh-ed\nbad.example ssh-ed25519 not*base64\n|1|a|b ssh-rsa {far}\n\
             cut.example ssh-ed25519 {}\nother.example ssh-rsa {kept}\n\
             *.example,plain.example,!x.example ssh-ed25519 {old}\n\
             web?.example ssh-ed25519 {old}\n@cert-authority * ssh-ed25519 {old}\n",
            &kept[..32]
        );
        fs::write(&earlier, &contents).expect("earlier file");
        fs::write(store.path(), format!("known.example ssh-ed25519 {new}\n")).expect("seed");

        assert_eq!(add_earlier(&store), Ok(3));
        assert_eq!(pin_lines(&store).len(), 4);

        for (host, key) in [
            ("known.example", &new),
            ("only.example", &kept),
            ("192.0.2.7", &kept),
            ("[far.example]:2222", &far),
        ] {
            assert_eq!(
                store.verify_or_pin(host, "ssh-ed25519", key),
                Ok(HostKeyVerdict::Matches),
                "{host}"
            );
            assert!(matches!(
                store.verify_or_pin(host, "ssh-ed25519", "AAAACHANGED"),
                Ok(HostKeyVerdict::Mismatch { .. })
            ));
        }
        assert_eq!(
            fs::read_to_string(&earlier).expect("earlier file"),
            contents
        );

        // A record the user removes later is not brought back.
        fs::remove_file(store.path()).expect("remove");
        assert_eq!(add_earlier(&store), Ok(0));
        assert!(!store.path().exists());
    }

    #[test]
    #[cfg(unix)]
    fn an_unreadable_earlier_file_stops_first_use_only() {
        let root = TempRoot::new("earlier-unreadable");
        let store = NativeHostKeyStore::new(&root.path().join("App Data")).expect("store");
        let earlier = root.path().join("App");
        let (kept, known) = (sample_key("ssh-ed25519", 1), sample_key("ssh-ed25519", 2));
        fs::write(&earlier, format!("earlier.example ssh-ed25519 {kept}\n")).expect("earlier");
        fs::write(store.path(), format!("known.example ssh-ed25519 {known}\n")).expect("seed");
        fs::set_permissions(&earlier, fs::Permissions::from_mode(0o000)).expect("permissions");

        for refused in [
            store
                .verify_or_pin("earlier.example", "ssh-ed25519", "AAAACHANGED")
                .map(|_| ()),
            store.path_for_openssh("earlier.example").map(|_| ()),
        ] {
            let error = refused.expect_err("first use should be refused");
            assert!(error.contains(&earlier.display().to_string()), "{error}");
            assert!(
                error.contains("scan and trust this host in Keys"),
                "{error}"
            );
        }
        assert_eq!(
            store.verify_or_pin("known.example", "ssh-ed25519", &known),
            Ok(HostKeyVerdict::Matches)
        );
        assert_eq!(store.path_for_openssh("known.example"), Ok(store.path()));
        assert_eq!(pin_lines(&store).len(), 1);

        // It recovers by itself once the file can be read.
        fs::set_permissions(&earlier, fs::Permissions::from_mode(0o600)).expect("permissions");
        assert!(matches!(
            store.verify_or_pin("earlier.example", "ssh-ed25519", "AAAACHANGED"),
            Ok(HostKeyVerdict::Mismatch { .. })
        ));
        assert_eq!(store.path_for_openssh("earlier.example"), Ok(store.path()));
    }

    #[test]
    fn openssh_gets_the_store_only_when_every_line_is_readable() {
        let root = TempRoot::new("torn");
        let store = NativeHostKeyStore::new(&root.path().join("App Data")).expect("store");
        let whole = sample_key("ssh-ed25519", 1);
        let earlier = format!("earlier.example ssh-ed25519 {whole}");
        fs::write(root.path().join("App"), format!("{earlier}\n")).expect("earlier file");
        fs::write(store.path(), "torn.example ssh-ed\n").expect("seed");

        let error = store
            .path_for_openssh("earlier.example")
            .expect_err("a torn line should be refused");
        assert!(error.contains("malformed at line 1"), "{error}");
        assert!(error.contains("Remove that line"), "{error}");

        fs::write(store.path(), "").expect("repair");
        assert_eq!(store.path_for_openssh("earlier.example"), Ok(store.path()));
        assert_eq!(pin_lines(&store), [earlier]);

        // A key cut short, a key of another type and one that is not base64.
        let rsa = sample_key("ssh-rsa", 1);
        let blob = BASE64_STANDARD.decode(&rsa).expect("sample key");
        let two_parts = BASE64_STANDARD.encode(&blob[..blob.len() - 36]);
        for (algorithm, key) in [
            ("ssh-ed25519", &whole[..32]),
            ("ssh-ed25519", &whole[..whole.len() - 1]),
            // The end of the first part, and the end of the second.
            ("ssh-rsa", "AAAAB3NzaC1yc2E="),
            ("ssh-rsa", &two_parts),
            ("ssh-ed25519", &rsa),
            ("ssh-ed25519", "not*base64"),
        ] {
            fs::write(
                store.path(),
                format!("# note\nWeb.example {algorithm} {key}\n"),
            )
            .expect("seed");
            let error = store
                .path_for_openssh("web.example")
                .expect_err("an incomplete key should be refused");
            assert!(error.contains("malformed at line 2"), "{error}");
            // It says nothing about other hosts.
            assert_eq!(store.path_for_openssh("other.example"), Ok(store.path()));
        }
    }

    #[test]
    fn a_list_that_revokes_a_key_is_not_used() {
        let root = TempRoot::new("revoked");
        let store = NativeHostKeyStore::new(&root.path().join("App Data")).expect("store");
        let earlier = root.path().join("App");
        let key = sample_key("ssh-ed25519", 1);
        let listed = format!("known.example ssh-ed25519 {key}\n");
        let revoking = format!("{listed}\n@revoked * ssh-ed25519 AAAA\n");

        for (path, list, earlier_list) in [
            (store.path(), &revoking, &listed),
            (earlier.as_path(), &listed, &revoking),
        ] {
            fs::write(store.path(), list).expect("app list");
            fs::write(&earlier, earlier_list).expect("earlier list");
            for host in ["known.example", "new.example"] {
                for refused in [
                    store.verify_or_pin(host, "ssh-ed25519", &key).map(|_| ()),
                    store.path_for_openssh(host).map(|_| ()),
                ] {
                    let error = refused.expect_err("only approved hosts can connect");
                    let place = format!("{} revokes a key at line 3", path.display());
                    assert!(error.contains(&place), "{error}");
                }
            }
            assert_eq!(
                &fs::read_to_string(store.path()).expect("app list"),
                list,
                "nothing is copied"
            );
        }
    }

    #[test]
    fn a_recorded_certificate_counts_as_the_key_inside_it() {
        let (_root, store) = temp_store("certificate");
        let key = sample_key("ssh-ed25519", 1);
        let certificate = sample_certificate("ssh-ed25519", &[&[1; 32]]);
        fs::write(
            store.path(),
            format!(
                "Web.example unknown {}\n",
                BASE64_STANDARD.encode(certificate)
            ),
        )
        .expect("seed");
        assert_eq!(
            store.verify_or_pin("web.example", "ssh-ed25519", &key),
            Ok(HostKeyVerdict::Matches)
        );
        assert_eq!(
            store.verify_or_pin("web.example", "ssh-ed25519", &sample_key("ssh-ed25519", 2)),
            Ok(HostKeyVerdict::Mismatch {
                pinned: key.clone()
            })
        );
        assert_eq!(pin_lines(&store).len(), 1);

        // OpenSSH needs the key itself, once.
        for _ in 0..2 {
            assert_eq!(store.path_for_openssh("web.example"), Ok(store.path()));
        }
        assert_eq!(
            pin_lines(&store)[1..],
            [format!("web.example ssh-ed25519 {key}")]
        );

        fs::write(store.path(), "web.example unknown AAAACERT\n").expect("seed");
        assert!(store.path_for_openssh("web.example").is_err());
    }

    #[test]
    fn a_numeric_address_is_found_in_the_spelling_of_openssh() {
        for (app, openssh) in [
            ("2001:db8:0:0::7", "2001:db8::7"),
            ("[0:0:0:0:0:0:0:1]:2222", "[::1]:2222"),
            ("[fe80:0::1%en0]:2222", "[fe80::1%en0]:2222"),
            ("127.1", "127.0.0.1"),
            ("web.example", "web.example"),
        ] {
            assert_eq!(openssh_spelling(app), openssh);
        }

        let dir = TempRoot::new("openssh-spelling");
        let store = NativeHostKeyStore::new(dir.path()).expect("store");
        let (key, other) = (sample_key("ssh-ed25519", 1), sample_key("ssh-ed25519", 2));
        let third = sample_key("ssh-ed25519", 3);
        let (app, openssh) = ("2001:db8:0:0::7", "2001:db8::7");
        fs::write(store.path(), format!("{openssh} ssh-ed25519 {key}\n")).expect("list");
        assert_eq!(
            store.recorded_algorithm(app).as_deref(),
            Some("ssh-ed25519")
        );
        assert_eq!(
            store.verify_or_pin(app, "ssh-ed25519", &key),
            Ok(HostKeyVerdict::Matches)
        );
        assert!(matches!(
            store.verify_or_pin(app, "ssh-ed25519", &other),
            Ok(HostKeyVerdict::Mismatch { .. })
        ));

        // OpenSSH gets the app's record, unless it has its own.
        let app_record = format!("{app} ssh-ed25519 {other}");
        for (own, expected) in [(None, &other), (Some(&key), &key)] {
            let own = own.map(|key| format!("{openssh} ssh-ed25519 {key}\n"));
            let list = format!("{}{app_record}\n", own.unwrap_or_default());
            fs::write(store.path(), list).expect("list");
            store.path_for_openssh(app).expect("path");
            let mut lines = pin_lines(&store);
            lines.sort();
            let mut both = [
                format!("{openssh} ssh-ed25519 {expected}"),
                app_record.clone(),
            ];
            both.sort();
            assert_eq!(lines, both);
        }

        // Records under other spellings count too, and stay as they are.
        let long = "2001:db8:0:0:0:0:0:7";
        fs::write(store.path(), format!("{app_record}\n")).expect("list");
        for name in [openssh, long] {
            assert!(matches!(
                store.verify_or_pin(name, "ssh-ed25519", &key),
                Ok(HostKeyVerdict::Mismatch { .. })
            ));
            assert_eq!(
                store.verify_or_pin(name, "ssh-ed25519", &other),
                Ok(HostKeyVerdict::Matches)
            );
        }
        assert_eq!(pin_lines(&store), std::slice::from_ref(&app_record));
        store.path_for_openssh(openssh).expect("one key");
        assert!(pin_lines(&store).contains(&format!("{openssh} ssh-ed25519 {other}")));

        // Different keys: no third one is accepted, and OpenSSH is given neither.
        let list = format!("{app_record}\n{long} ssh-ed25519 {key}\n");
        fs::write(store.path(), &list).expect("list");
        for (key, held) in [(&key, true), (&other, true), (&third, false)] {
            assert_eq!(
                store.verify_or_pin(openssh, "ssh-ed25519", key) == Ok(HostKeyVerdict::Matches),
                held
            );
        }
        let error = store.path_for_openssh(openssh).expect_err("two keys");
        assert!(error.contains("different keys"), "{error}");
        assert_eq!(fs::read_to_string(store.path()).expect("list"), list);

        // OpenSSH skips a record that is cut short, as if the host were new.
        let torn = format!("{app_record}\n{openssh} ssh-ed25519 {}\n", &key[..32]);
        fs::write(store.path(), &torn).expect("list");
        let error = store.path_for_openssh(app).expect_err("a torn record");
        assert!(error.contains("malformed at line 2"), "{error}");
        let whole = format!("{torn}{openssh} ssh-ed25519 {key}\n");
        fs::write(store.path(), whole).expect("list");
        store.path_for_openssh(app).expect("a whole one after it");
    }

    /// A certificate for this key, with more after it as real ones have.
    fn sample_certificate(algorithm: &str, key: &[&[u8]]) -> Vec<u8> {
        let name = format!("{algorithm}-cert-v01@openssh.com");
        let mut parts: Vec<&[u8]> = vec![name.as_bytes(), &[9; 32]];
        parts.extend(key);
        parts.push(b"more");
        BASE64_STANDARD
            .decode(encode_parts(&parts))
            .expect("sample certificate")
    }

    #[test]
    fn a_certificate_gives_the_whole_key_inside_it_or_nothing() {
        let (one, two): (&[u8], &[u8]) = (&[1; 32], &[2; 65]);
        for (algorithm, key) in [
            ("ssh-ed25519", vec![one]),
            ("ssh-rsa", vec![one, two]),
            ("ecdsa-sha2-nistp256", vec![one, two]),
            ("ecdsa-sha2-nistp384", vec![one, two]),
            ("ecdsa-sha2-nistp521", vec![one, two]),
        ] {
            let certificate = sample_certificate(algorithm, &key);
            let (found, plain) = key_in_certificate(&certificate).expect(algorithm);
            assert_eq!(found, algorithm);
            assert!(is_complete_key(algorithm, &plain), "{algorithm}");
            let mut parts = vec![algorithm.as_bytes()];
            parts.extend(&key);
            assert_eq!(plain, encode_parts(&parts), "{algorithm}");

            let end_of_key = certificate.len() - "more".len() - 4;
            for length in 0..end_of_key {
                assert_eq!(key_in_certificate(&certificate[..length]), None, "{length}");
            }
        }
        for algorithm in [
            "ssh-dss",
            "sk-ssh-ed25519",
            "sk-ecdsa-sha2-nistp256",
            "ssh-later",
        ] {
            let certificate = sample_certificate(algorithm, &[one, two, one, two]);
            assert_eq!(key_in_certificate(&certificate), None, "{algorithm}");
        }
        let plain = BASE64_STANDARD
            .decode(sample_key("ssh-ed25519", 1))
            .expect("key");
        assert_eq!(key_in_certificate(&plain), None);
    }

    #[test]
    fn openssh_does_not_choose_between_two_keys_for_a_host() {
        let (_root, store) = temp_store("two-keys");
        let (first, later) = (sample_key("ssh-ed25519", 1), sample_key("ssh-ed25519", 2));
        fs::write(
            store.path(),
            format!(
                "web.example ssh-ed25519 {first}\nWeb.Example ssh-ed25519 {later}\n\
                 same.example ssh-ed25519 {first}\nSame.Example ssh-ed25519 {first}\n"
            ),
        )
        .expect("seed");
        let error = store
            .path_for_openssh("WEB.example")
            .expect_err("two keys should be refused");
        assert!(error.contains("Remove the outdated line"), "{error}");
        for host in ["same.example", "other.example"] {
            assert_eq!(store.path_for_openssh(host), Ok(store.path()), "{host}");
        }
    }

    #[test]
    fn nothing_is_added_without_an_earlier_file() {
        let root = TempRoot::new("no-earlier");
        let plain = NativeHostKeyStore::new(&root.path().join("AppData")).expect("store");
        assert_eq!(add_earlier(&plain), Ok(0));

        let spaced = NativeHostKeyStore::new(&root.path().join("App Data")).expect("store");
        assert_eq!(add_earlier(&spaced), Ok(0));
        fs::create_dir(root.path().join("App")).expect("a folder of that name");
        assert_eq!(add_earlier(&spaced), Ok(0));
        assert!(!spaced.path().exists());
    }

    #[test]
    fn keeps_separate_pins_per_host_and_port() {
        let (_dir, store) = temp_store("per-port");
        store
            .verify_or_pin("example", "ssh-ed25519", "AAAAKEY1")
            .expect("pin 22");
        assert_eq!(
            store.verify_or_pin("[example]:2222", "ssh-ed25519", "AAAAKEY2"),
            Ok(HostKeyVerdict::Pinned)
        );
        assert_eq!(
            store.verify_or_pin("example", "ssh-ed25519", "AAAAKEY1"),
            Ok(HostKeyVerdict::Matches)
        );
    }

    #[test]
    fn fails_closed_on_a_malformed_store() {
        let (_dir, store) = temp_store("malformed");
        store
            .verify_or_pin("example", "ssh-ed25519", "AAAAKEY1")
            .expect("pin");
        fs::write(store.path(), "this-line-has-only-one-field\n").expect("corrupt");

        let error = store
            .verify_or_pin("example", "ssh-ed25519", "AAAAKEY1")
            .expect_err("malformed store must not read as empty");
        assert!(error.contains("malformed"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_an_empty_presented_key() {
        let (_dir, store) = temp_store("empty-key");
        assert!(store.verify_or_pin("example", "ssh-ed25519", "").is_err());
        assert!(store.verify_or_pin("example", "", "AAAAKEY1").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn writes_the_store_with_owner_only_permissions() {
        let (_dir, store) = temp_store("perms");
        store
            .verify_or_pin("example", "ssh-ed25519", "AAAAKEY1")
            .expect("pin");
        let mode = fs::metadata(store.path())
            .expect("stat")
            .permissions()
            .mode();
        assert_eq!(
            mode & 0o777,
            0o600,
            "store must not be group/world readable"
        );
    }
}
