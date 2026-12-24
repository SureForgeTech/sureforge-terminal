use super::*;
use serde_json::Value;
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use time::{format_description::well_known::Rfc3339, Date, Month, OffsetDateTime};

/// Reject any private-key path the renderer hands us that escapes the user's
/// home directory (or the small set of test/system roots we explicitly allow).
/// Without this guard, a renderer-side XSS could call
/// `terminal_workspace_inspect_private_key` with `/etc/passwd` (or another user's home)
/// to probe file existence and leak metadata via ssh-keygen error messages.
/// See docs/parity-and-hardening-review.md §3.S-6.
/// Lexically collapse `.` and `..` components without touching the filesystem.
/// Used to neutralize `..` traversal in key paths whose leaf (or directory) may
/// not exist yet, so the allowlist check below can't be bypassed via a literal,
/// un-normalized path like `/tmp/../etc/x`.
fn lexically_normalize_absolute(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub(crate) fn validate_user_owned_key_path(
    path: &Path,
    requested_path: &str,
) -> Result<(), KeyCommandFailure> {
    if path.as_os_str().is_empty() {
        return Err(KeyCommandFailure::PathRequired);
    }

    if !path.is_absolute() {
        return Err(KeyCommandFailure::PathMustBeAbsolute {
            path: requested_path.to_string(),
        });
    }

    let mut allowed_roots: Vec<PathBuf> = Vec::new();
    let mut push_with_canonical = |path: PathBuf| {
        // Push both the literal path and its canonical form. macOS commonly
        // exposes `/var/folders/...` (literal) and `/private/var/folders/...`
        // (canonical) for the same directory because /var → /private/var is a
        // symlink. When the input path does not yet exist (e.g. we are about
        // to write a new key), canonicalize fails on the leaf, so the literal
        // form is what we end up comparing against.
        let canonical = fs::canonicalize(&path).ok();
        if !allowed_roots.contains(&path) {
            allowed_roots.push(path);
        }
        if let Some(canonical) = canonical {
            if !allowed_roots.contains(&canonical) {
                allowed_roots.push(canonical);
            }
        }
    };

    if let Some(home) = env::var_os("HOME") {
        push_with_canonical(PathBuf::from(home));
    }
    // The user's per-process temp dir. On macOS this is something like
    // /var/folders/<userhash>/T/ (canonicalizes to /private/var/folders/...).
    // Tools that stage a key for import or fixtures that exercise key flows
    // legitimately write here, and the directory is owned by the current user.
    if let Some(tmpdir) = env::var_os("TMPDIR") {
        push_with_canonical(PathBuf::from(tmpdir));
    }
    // System SSH config dirs: read-only system keys are sometimes referenced.
    push_with_canonical(PathBuf::from("/etc/ssh"));
    // Security: world-writable /tmp is intentionally NOT allowlisted — it would
    // let a renderer-XSS read or stage keys that a same-uid attacker can plant.
    // The per-user TMPDIR (0700) pushed above covers legitimate staging and
    // fixture flows.

    validate_user_owned_key_path_against_roots(path, requested_path, &allowed_roots)
}

fn validate_user_owned_key_path_against_roots(
    path: &Path,
    requested_path: &str,
    allowed_roots: &[PathBuf],
) -> Result<(), KeyCommandFailure> {
    // Defeat `..` traversal and symlink trickery before the allowlist check.
    // First collapse `.`/`..` lexically so a literal path like `/tmp/../etc/x`
    // cannot escape the allowlist even when its leaf/dir does not exist yet
    // (the generate-new-key flow stages into a not-yet-created directory).
    // Then resolve symlinks when the path actually exists; otherwise fall back
    // to the normalized (already `..`-free) path, which is matched against both
    // the literal and canonical allowlist roots below.
    let normalized = lexically_normalize_absolute(path);
    let canonical = fs::canonicalize(&normalized).unwrap_or(normalized);

    if allowed_roots.iter().any(|root| canonical.starts_with(root)) {
        Ok(())
    } else {
        Err(KeyCommandFailure::PathOutsideAllowedRoots {
            path: requested_path.to_string(),
        })
    }
}

pub(crate) fn normalize_remote_path(pathname: &str) -> String {
    let mut segments = Vec::new();

    for segment in pathname.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                let _ = segments.pop();
            }
            _ => segments.push(segment),
        }
    }

    if segments.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", segments.join("/"))
    }
}

pub(crate) fn resolve_remote_path(root_path: &str, pathname: &str) -> String {
    if pathname.trim().is_empty() {
        return normalize_remote_path(root_path);
    }

    if pathname.starts_with('/') {
        return normalize_remote_path(pathname);
    }

    let base = root_path.trim_end_matches('/');
    let combined = if base.is_empty() || base == "/" {
        format!("/{pathname}")
    } else {
        format!("{base}/{pathname}")
    };

    normalize_remote_path(&combined)
}

pub(crate) fn escape_sftp_argument(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

pub(crate) fn sanitize_filename(value: &str) -> String {
    let sanitized = value
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-') {
                character
            } else {
                '_'
            }
        })
        .collect::<String>();

    if sanitized.is_empty() {
        "download".to_string()
    } else {
        sanitized
    }
}

pub(crate) fn is_valid_environment_key(value: &str) -> bool {
    let mut characters = value.chars();
    match characters.next() {
        Some(first) if first.is_ascii_alphabetic() || first == '_' => {}
        _ => return false,
    }

    characters.all(|character| character.is_ascii_alphanumeric() || character == '_')
}

pub(crate) fn get_channel_environment(
    environment: &Option<HashMap<String, String>>,
) -> Option<Vec<(String, String)>> {
    let environment = environment.as_ref()?;
    let mut entries = environment
        .iter()
        .filter(|(key, _)| is_valid_environment_key(key))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect::<Vec<_>>();
    // #155: sorted. This iterates a HashMap, whose order is unspecified and
    // randomly seeded per process, so the export prefix built from it was
    // textually unstable RUN TO RUN and could never match the JS backend.
    // Ordering carries no meaning here — the exports are independent
    // assignments of unique keys — but an unstable command string defeats
    // reproducibility and makes cross-backend conformance impossible to assert.
    entries.sort_by(|(left, _), (right, _)| left.cmp(right));

    if entries.is_empty() {
        None
    } else {
        Some(entries)
    }
}

pub(crate) fn encode_session_message(message_type: &str, payload: Value) -> String {
    let mut object = serde_json::Map::new();
    object.insert("type".to_string(), Value::String(message_type.to_string()));
    if let Value::Object(fields) = payload {
        object.extend(fields);
    }
    Value::Object(object).to_string()
}

pub(crate) fn build_environment_export_prefix(
    environment: &Option<HashMap<String, String>>,
) -> String {
    get_channel_environment(environment)
        .unwrap_or_default()
        .into_iter()
        .map(|(key, value)| format!("export {key}={}", shell_single_quote(&value)))
        .collect::<Vec<_>>()
        .join("; ")
}

pub(crate) fn build_interactive_shell_command(
    environment: &Option<HashMap<String, String>>,
) -> Option<String> {
    let export_prefix = build_environment_export_prefix(environment);
    if export_prefix.is_empty() {
        None
    } else {
        Some(format!(r#"{export_prefix}; exec "${{SHELL:-/bin/sh}}" -l"#))
    }
}

pub(crate) fn build_exec_command(
    command: &str,
    environment: &Option<HashMap<String, String>>,
) -> String {
    let export_prefix = build_environment_export_prefix(environment);
    if export_prefix.is_empty() {
        command.to_string()
    } else {
        format!("{export_prefix}; {command}")
    }
}

pub(crate) fn normalize_key_algorithm(value: &str) -> String {
    let algorithm = value.to_ascii_uppercase();

    if algorithm.contains("ED25519") {
        "ED25519".to_string()
    } else if algorithm.contains("ECDSA") {
        "ECDSA".to_string()
    } else if algorithm.contains("RSA") {
        "RSA".to_string()
    } else {
        "UNKNOWN".to_string()
    }
}

pub(crate) fn parse_ssh_keygen_summary(
    summary: &str,
    resolved_path: &str,
    requested_path: &str,
) -> Result<KeyMetadata, KeyCommandFailure> {
    let trimmed = summary.trim();
    let parts = trimmed.split_whitespace().collect::<Vec<_>>();
    if parts.len() < 4 {
        return Err(KeyCommandFailure::InvalidKeyMetadata {
            path: requested_path.to_string(),
        });
    }

    let bits = parts[0]
        .parse::<u32>()
        .map_err(|_| KeyCommandFailure::InvalidKeyMetadata {
            path: requested_path.to_string(),
        })?;
    let fingerprint = parts[1].to_string();
    let (comment_prefix, algorithm_suffix) =
        trimmed
            .rsplit_once(" (")
            .ok_or_else(|| KeyCommandFailure::InvalidKeyMetadata {
                path: requested_path.to_string(),
            })?;
    let algorithm_raw = algorithm_suffix.strip_suffix(')').ok_or_else(|| {
        KeyCommandFailure::InvalidKeyMetadata {
            path: requested_path.to_string(),
        }
    })?;
    let comment = comment_prefix
        .strip_prefix(&format!("{} {} ", parts[0], fingerprint))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            PathBuf::from(resolved_path)
                .file_name()
                .map(|value| value.to_string_lossy().into_owned())
                .unwrap_or_else(|| "Imported key".to_string())
        });
    let public_key_path = {
        let candidate = PathBuf::from(format!("{resolved_path}.pub"));
        if candidate.exists() {
            Some(candidate.to_string_lossy().into_owned())
        } else {
            None
        }
    };

    Ok(KeyMetadata {
        algorithm: normalize_key_algorithm(algorithm_raw),
        bits,
        fingerprint,
        comment,
        private_key_path: resolved_path.to_string(),
        public_key_path,
    })
}

/// M01 / #83: write a pasted private key body to disk with 0600 perms,
/// then run the same inspect path generate_key_pair uses on success.
///
/// Refuses to overwrite an existing file (caller must delete first).
/// Normalizes line endings + ensures the body ends with a single LF
/// — some clipboards strip the trailing newline and ssh-keygen
/// rejects keys without it.
pub(crate) fn import_private_key_from_body(
    path: &str,
    body: &str,
) -> Result<KeyMetadata, KeyCommandFailure> {
    if path.trim().is_empty() {
        return Err(KeyCommandFailure::PathRequired);
    }
    if body.trim().is_empty() {
        return Err(KeyCommandFailure::KeyBodyRequired);
    }
    let resolved_path = expand_home(path);
    validate_user_owned_key_path(&resolved_path, path)?;
    if let Some(parent) = resolved_path.parent() {
        fs::create_dir_all(parent).map_err(|_| KeyCommandFailure::ParentDirectoryUnavailable {
            path: path.to_string(),
        })?;
    }
    if resolved_path.exists() {
        return Err(KeyCommandFailure::PathAlreadyExists {
            path: path.to_string(),
        });
    }

    let mut normalized = body.replace("\r\n", "\n").replace('\r', "\n");
    while normalized.ends_with('\n') {
        normalized.pop();
    }
    normalized.push('\n');

    // Atomic create (O_EXCL, 0600) closes the check->write TOCTOU window above:
    // a file or symlink planted between the exists() check and here makes the
    // create fail rather than overwriting or following it. Mirrors
    // write_private_file (which the write path already uses).
    write_private_file(&resolved_path, normalized.as_bytes(), 0o600).map_err(|_| {
        KeyCommandFailure::PrivateKeyWriteFailed {
            path: path.to_string(),
        }
    })?;

    inspect_private_key_at(&resolved_path, path)
}

pub(crate) fn inspect_private_key(pathname: &str) -> Result<KeyMetadata, KeyCommandFailure> {
    let resolved_path = expand_home(pathname);
    inspect_private_key_at(&resolved_path, pathname)
}

fn inspect_private_key_at(
    resolved_path: &Path,
    requested_path: &str,
) -> Result<KeyMetadata, KeyCommandFailure> {
    validate_user_owned_key_path(resolved_path, requested_path)?;
    fs::metadata(resolved_path).map_err(|_| KeyCommandFailure::PrivateKeyUnreadable {
        path: requested_path.to_string(),
    })?;
    let resolved_path = resolved_path.to_string_lossy().into_owned();
    let stdout = run_ssh_keygen(
        &["-lf".to_string(), resolved_path.clone()],
        KeyCommandOperation::Inspect,
        requested_path,
    )?;

    parse_ssh_keygen_summary(&stdout, &resolved_path, requested_path)
}

fn run_ssh_keygen(
    args: &[String],
    operation: KeyCommandOperation,
    requested_path: &str,
) -> Result<String, KeyCommandFailure> {
    let output = Command::new("/usr/bin/ssh-keygen")
        .args(args)
        .output()
        .map_err(|_| KeyCommandFailure::SshKeygenUnavailable {
            operation,
            path: requested_path.to_string(),
        })?;
    let stdout = trim_ssh_output(&String::from_utf8_lossy(&output.stdout));

    if !output.status.success() {
        return Err(KeyCommandFailure::SshKeygenFailed {
            operation,
            path: requested_path.to_string(),
        });
    }

    Ok(stdout)
}

pub(crate) fn generate_key_pair(
    request: &GenerateKeyRequest,
) -> Result<KeyMetadata, KeyCommandFailure> {
    if request.path.trim().is_empty() {
        return Err(KeyCommandFailure::PathRequired);
    }

    let key_type = request.key_type.trim().to_ascii_lowercase();
    if !matches!(key_type.as_str(), "ed25519" | "ecdsa" | "rsa") {
        return Err(KeyCommandFailure::UnsupportedKeyType);
    }

    if request.passphrase.contains(['\n', '\r']) {
        return Err(KeyCommandFailure::PassphraseContainsNewline);
    }

    let resolved_path = expand_home(&request.path);
    validate_user_owned_key_path(&resolved_path, &request.path)?;
    if let Some(parent) = resolved_path.parent() {
        fs::create_dir_all(parent).map_err(|_| KeyCommandFailure::ParentDirectoryUnavailable {
            path: request.path.clone(),
        })?;
    }

    if resolved_path.exists() {
        return Err(KeyCommandFailure::PathAlreadyExists {
            path: request.path.clone(),
        });
    }

    let resolved_path_string = resolved_path.to_string_lossy().into_owned();
    let mut args = vec![
        "-q".to_string(),
        "-t".to_string(),
        key_type.clone(),
        "-f".to_string(),
        resolved_path_string.clone(),
        "-C".to_string(),
        request.comment.clone(),
    ];

    if key_type == "rsa" {
        args.splice(3..3, ["-b".to_string(), "4096".to_string()]);
    } else if key_type == "ecdsa" {
        args.splice(3..3, ["-b".to_string(), "521".to_string()]);
    }

    // #319: the passphrase must never be on argv (`ps` exposes it to every
    // local process). An empty passphrase is a literal `-N ""`; a real one is
    // handed to ssh-keygen through SSH_ASKPASS from a 0600 file in a private
    // session dir, the same way the rekey path (`prepare_native_identity_file`)
    // already does it. ssh-keygen asks twice ("enter" / "again"); the askpass
    // script prints the same file both times.
    if request.passphrase.is_empty() {
        args.push("-N".to_string());
        args.push(String::new());
        run_ssh_keygen(&args, KeyCommandOperation::Generate, &request.path)?;
    } else {
        let askpass = StagedAskpass::stage("keygen", &request.passphrase).map_err(|_| {
            KeyCommandFailure::SshKeygenFailed {
                operation: KeyCommandOperation::Generate,
                path: request.path.clone(),
            }
        })?;
        let result = run_ssh_keygen_with_askpass(
            &args,
            &askpass,
            KeyCommandOperation::Generate,
            &request.path,
        );
        askpass.scrub();
        result?;
    }

    inspect_private_key_at(&resolved_path, &request.path)
}

/// A passphrase staged for `SSH_ASKPASS`: a 0600 file holding the secret and a
/// 0700 script that prints it, both inside a fresh 0700 session directory that
/// is removed by `scrub`.
struct StagedAskpass {
    session_dir: PathBuf,
    pass_path: PathBuf,
    script_path: PathBuf,
    passphrase_len: usize,
}

impl StagedAskpass {
    fn stage(label: &str, passphrase: &str) -> Result<Self, String> {
        let session_dir = create_native_ssh_session_dir(label)?;
        let pass_path = session_dir.join("pass");
        let script_path = session_dir.join("askpass.sh");
        let staged = Self {
            session_dir,
            pass_path,
            script_path,
            passphrase_len: passphrase.len(),
        };
        if let Err(error) = write_private_file(&staged.pass_path, passphrase.as_bytes(), 0o600) {
            staged.scrub();
            return Err(format!("failed to stage passphrase: {error}"));
        }
        // `cat` the file rather than embedding the secret in the script body,
        // so the script itself can be read without leaking it.
        let body = format!(
            "#!/bin/sh\nexec /bin/cat -- {}\n",
            shell_single_quote(&staged.pass_path.to_string_lossy())
        );
        if let Err(error) = write_private_file(&staged.script_path, body, 0o700) {
            staged.scrub();
            return Err(format!("failed to stage askpass: {error}"));
        }
        Ok(staged)
    }

    /// Overwrite then unlink the passphrase, remove the script and the dir.
    /// Idempotent: `Drop` calls it too, so an unwind (a panic while waiting
    /// on ssh-keygen) cannot leave the plaintext file behind.
    fn scrub(&self) {
        if self.pass_path.exists() {
            scrub_passphrase_file(&self.pass_path, self.passphrase_len);
        }
        let _ = fs::remove_file(&self.script_path);
        let _ = fs::remove_dir_all(&self.session_dir);
    }
}

impl Drop for StagedAskpass {
    fn drop(&mut self) {
        self.scrub();
    }
}

fn run_ssh_keygen_with_askpass(
    args: &[String],
    askpass: &StagedAskpass,
    operation: KeyCommandOperation,
    requested_path: &str,
) -> Result<String, KeyCommandFailure> {
    let output = Command::new("/usr/bin/ssh-keygen")
        .args(args)
        .env("SSH_ASKPASS", &askpass.script_path)
        // Prefer the askpass even with a TTY attached (OpenSSH >= 8.4).
        .env("SSH_ASKPASS_REQUIRE", "force")
        // ssh-keygen only consults SSH_ASKPASS when DISPLAY is set.
        .env("DISPLAY", ":0")
        .stdin(Stdio::null())
        .output()
        .map_err(|_| KeyCommandFailure::SshKeygenUnavailable {
            operation,
            path: requested_path.to_string(),
        })?;
    let stdout = trim_ssh_output(&String::from_utf8_lossy(&output.stdout));
    if !output.status.success() {
        return Err(KeyCommandFailure::SshKeygenFailed {
            operation,
            path: requested_path.to_string(),
        });
    }
    Ok(stdout)
}

pub(crate) fn compute_public_key_fingerprint(public_key: &str) -> Result<String, String> {
    let decoded_key = BASE64_STANDARD
        .decode(public_key.as_bytes())
        .map_err(|error| error.to_string())?;
    let digest = Sha256::digest(decoded_key);
    Ok(format!(
        "SHA256:{}",
        BASE64_STANDARD.encode(digest).trim_end_matches('=')
    ))
}

pub(crate) fn scan_known_host(
    request: &KnownHostScanRequest,
) -> Result<KnownHostScanResponse, String> {
    if request.hostname.trim().is_empty() {
        return Err("Hostname is required for host key scans".to_string());
    }
    validate_remote_hostname(&request.hostname)?;

    if request.port == 0 {
        return Err("Port must be greater than zero".to_string());
    }

    let output = Command::new("/usr/bin/ssh-keyscan")
        .args([
            "-p",
            &request.port.to_string(),
            "-T",
            "5",
            "--",
            &request.hostname,
        ])
        .output()
        .map_err(|error| error.to_string())?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = trim_ssh_output(&String::from_utf8_lossy(&output.stderr));

    let mut refused_only = false;
    let entries = stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let _scanned_host = parts.next()?;
            let algorithm = parts.next()?.to_string();
            let public_key = parts.next()?.to_string();
            Some((algorithm, public_key))
        })
        // #475: never offer a refused algorithm for approval.
        .filter(|(algorithm, _)| {
            let refused = crate::native_host_keys::is_refused_host_key_algorithm(algorithm);
            refused_only |= refused;
            !refused
        })
        .map(|(algorithm, public_key)| {
            Ok(KnownHostScanResult {
                algorithm,
                fingerprint: compute_public_key_fingerprint(&public_key)?,
                hostname: request.hostname.clone(),
                port: request.port,
                public_key,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;

    if entries.is_empty() {
        if refused_only {
            return Err(crate::native_host_keys::weak_host_key_message(
                &request.hostname,
                request.port,
            ));
        }
        return Err(if stderr.is_empty() {
            "No host keys returned from ssh-keyscan".to_string()
        } else {
            stderr
        });
    }

    Ok(KnownHostScanResponse { entries })
}

/// Host names are case-insensitive and OpenSSH records them in lower case, so
/// the app does too. Otherwise one server would have two records.
pub(crate) fn known_hosts_host_pattern(host: &BackendHostConnection) -> String {
    let hostname = host.hostname.to_ascii_lowercase();
    if host.port == 22 {
        hostname
    } else {
        format!("[{hostname}]:{}", host.port)
    }
}

/// The one check for the address of a remote host, for targets, jump hosts and
/// key scans alike: a DNS name, or an IPv4 or IPv6 address with an optional
/// zone id.
///
/// Internationalised names are accepted as typed (the system resolver converts
/// them), and so are their `xn--` forms. `_` is accepted because names on
/// private networks use it.
pub(crate) fn validate_remote_hostname(hostname: &str) -> Result<(), String> {
    if is_ip_literal(hostname) || is_dns_name(hostname) {
        return Ok(());
    }
    Err(format!(
        "{hostname:?} is not a valid host name or IP address. Edit the host's address: use only \
         letters, digits, dots, hyphens and underscores, or an IP address without brackets."
    ))
}

fn is_ip_literal(value: &str) -> bool {
    if value.parse::<std::net::IpAddr>().is_ok() {
        return true;
    }
    value.split_once('%').is_some_and(|(address, zone)| {
        address.parse::<std::net::Ipv6Addr>().is_ok()
            && !zone.is_empty()
            && zone
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
    })
}

fn is_dns_name(value: &str) -> bool {
    let name = value.strip_suffix('.').unwrap_or(value);
    value.len() <= 1024
        && !name.starts_with('-')
        && name.split('.').all(|label| {
            !label.is_empty()
                && label.chars().all(|ch| {
                    if ch.is_ascii() {
                        ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_')
                    } else {
                        // Letters, digits and marks of any script. The block
                        // left out holds typographic punctuation and invisible
                        // formatting; the two joiners in it are part of names.
                        !ch.is_control()
                            && !ch.is_whitespace()
                            && (!('\u{2000}'..='\u{206f}').contains(&ch)
                                || matches!(ch, '\u{200c}' | '\u{200d}'))
                    }
                })
        })
}

/// The approved host key of a connection as `(algorithm, key)`, or `None` when
/// none was approved. A record with a missing or malformed part is an error.
pub(crate) fn approved_host_key(
    host: &BackendHostConnection,
) -> Result<Option<(&str, &str)>, String> {
    let Some(key) = host.known_host_public_key.as_deref() else {
        return Ok(None);
    };
    let is_field = |value: &str| !value.is_empty() && value.chars().all(|ch| ch.is_ascii_graphic());
    match host.known_host_algorithm.as_deref() {
        Some(algorithm) if is_field(algorithm) && is_field(key) => Ok(Some((algorithm, key))),
        _ => Err(format!(
            "The trusted key saved for {}:{} is incomplete. Scan and trust the host again.",
            host.hostname, host.port
        )),
    }
}

pub(crate) fn append_connection_chain<'a>(
    host: &'a BackendHostConnection,
    chain: &mut Vec<&'a BackendHostConnection>,
) {
    if let Some(jump_host) = host.jump_host.as_deref() {
        append_connection_chain(jump_host, chain);
    }

    chain.push(host);
}

pub(crate) fn build_connection_chain(host: &BackendHostConnection) -> Vec<&BackendHostConnection> {
    let mut chain = Vec::new();
    append_connection_chain(host, &mut chain);
    chain
}

pub(crate) fn build_ssh_host_alias(index: usize, last_index: usize) -> String {
    if index == last_index {
        "terminal-workspace-target".to_string()
    } else {
        format!("terminal-workspace-hop-{index}")
    }
}

pub(crate) fn build_prompt_responses(host: &BackendHostConnection) -> Vec<PromptResponse> {
    let mut responses = Vec::new();

    for connection in build_connection_chain(host) {
        if connection.auth_method == "privateKey" && !connection.passphrase.is_empty() {
            responses.push(PromptResponse {
                kind: PromptResponseKind::Passphrase,
                value: connection.passphrase.clone(),
            });
        }

        if connection.auth_method == "password" && !connection.password.is_empty() {
            responses.push(PromptResponse {
                kind: PromptResponseKind::Password,
                value: connection.password.clone(),
            });
        }
    }

    responses
}

/// `[u8]` has `contains` for a single byte but not for a subslice, so the
/// substring search is spelled out.
fn contains_ascii_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

/// #194: matches on raw bytes so the caller can keep an undecoded prompt
/// window.
///
/// Safe because every token below is pure ASCII, and UTF-8 encodes every
/// non-ASCII scalar entirely in bytes >= 0x80. A multi-byte character therefore
/// cannot contribute a byte that forges an ASCII match, and a window trimmed
/// mid-character cannot produce a false positive. Only these literal English
/// tokens were ever recognised; localized prompts were unsupported before this
/// change and remain so. If that ever changes, this needs a real decoder and a
/// character-safe window rather than byte matching.
pub(crate) fn detect_prompt_kind(buffer: &[u8]) -> Option<PromptResponseKind> {
    let lowercase = buffer.to_ascii_lowercase();

    if contains_ascii_subslice(&lowercase, b"passphrase for key") && lowercase.contains(&b':') {
        return Some(PromptResponseKind::Passphrase);
    }

    if contains_ascii_subslice(&lowercase, b"password:") {
        return Some(PromptResponseKind::Password);
    }

    None
}

pub(crate) fn take_prompt_response(
    responses: &mut Vec<PromptResponse>,
    kind: PromptResponseKind,
) -> Option<PromptResponse> {
    let index = responses
        .iter()
        .position(|response| response.kind == kind)?;
    Some(responses.remove(index))
}

pub(crate) fn create_native_ssh_session_dir(session_id: &str) -> Result<PathBuf, String> {
    create_native_ssh_session_dir_with_suffixes(session_id, std::iter::empty::<String>())
}

#[cfg(unix)]
pub(crate) fn native_ssh_session_root() -> Result<PathBuf, String> {
    let home = env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "HOME env var is not set".to_string())?;
    native_ssh_session_root_from(env::temp_dir(), home)
}

/// Whether a path has only letters, digits and characters common in file names.
fn is_plain_path(path: &Path) -> bool {
    path.to_str().is_some_and(|path| {
        path.chars().all(|ch| {
            ch.is_alphanumeric() || matches!(ch, '/' | '.' | '_' | '-' | '+' | '@' | ',' | ':')
        })
    })
}

#[cfg(unix)]
fn native_ssh_session_root_from(temp_root: PathBuf, home: PathBuf) -> Result<PathBuf, String> {
    let home_metadata = fs::metadata(&home).map_err(|error| error.to_string())?;
    let user_uid = home_metadata.uid();

    if let Ok(metadata) = fs::metadata(&temp_root) {
        if metadata.uid() == user_uid && metadata.mode() & 0o002 == 0 && is_plain_path(&temp_root) {
            return Ok(temp_root);
        }
    }

    let fallback_root = home.join(".terminal-workspace").join("tmp");
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    builder.mode(0o700);
    builder
        .create(&fallback_root)
        .map_err(|error| error.to_string())?;
    fs::set_permissions(&fallback_root, fs::Permissions::from_mode(0o700))
        .map_err(|error| error.to_string())?;

    let metadata = fs::metadata(&fallback_root).map_err(|error| error.to_string())?;
    if metadata.uid() != user_uid || metadata.mode() & 0o002 != 0 {
        return Err("Refusing to stage SSH material in an insecure temp root".to_string());
    }

    Ok(fallback_root)
}

#[cfg(not(unix))]
pub(crate) fn native_ssh_session_root() -> Result<PathBuf, String> {
    Ok(env::temp_dir())
}

// Kept deliberately short: the session dir holds the ControlMaster socket
// (control.sock), and a macOS AF_UNIX path must stay under 104 bytes. A long
// prefix here plus the per-user TMPDIR root (/var/folders/.../T on macOS) and a
// random suffix overflows that limit and breaks ssh multiplexing. See #150.
pub(crate) const NATIVE_SSH_DIR_PREFIX: &str = "tw-ssh-";

fn create_native_ssh_session_dir_with_suffixes(
    session_id: &str,
    suffixes: impl IntoIterator<Item = String>,
) -> Result<PathBuf, String> {
    let temp_root = native_ssh_session_root()?;
    create_native_ssh_session_dir_in_root(&temp_root, session_id, suffixes)
}

fn create_native_ssh_session_dir_in_root(
    temp_root: &Path,
    session_id: &str,
    suffixes: impl IntoIterator<Item = String>,
) -> Result<PathBuf, String> {
    let mut suffixes = suffixes.into_iter();
    let mut last_error = None;

    for attempt in 0..8 {
        let suffix = suffixes
            .next()
            .unwrap_or_else(|| random_session_suffix(session_id, attempt));
        let directory = temp_root.join(format!("{NATIVE_SSH_DIR_PREFIX}{suffix}"));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        builder.mode(0o700);

        match builder.create(&directory) {
            Ok(()) => return Ok(directory),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                last_error = Some(error);
            }
            Err(error) => return Err(error.to_string()),
        }
    }

    Err(last_error
        .map(|error| error.to_string())
        .unwrap_or_else(|| "failed to create native SSH session directory".to_string()))
}

// 8 bytes (16 hex chars) of entropy: 2^64 is unguessable, and the real defense
// against pre-planting is the exclusive 0700 create — this only needs to avoid
// collision and prediction. Kept short so the control.sock path stays < 104
// bytes (see NATIVE_SSH_DIR_PREFIX / #150).
fn random_session_suffix(session_id: &str, attempt: usize) -> String {
    let mut bytes = [0u8; 8];
    if fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes))
        .is_ok()
    {
        return hex_encode(&bytes);
    }

    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(session_id.as_bytes());
    hasher.update(std::process::id().to_ne_bytes());
    hasher.update(timestamp.to_ne_bytes());
    hasher.update(attempt.to_ne_bytes());
    hex_encode(&hasher.finalize()[..8])
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn sanitized_staging_stem(alias: &str) -> String {
    let mut stem = alias
        .chars()
        .map(|ch| {
            if ch == '/' || ch == '\\' || ch.is_control() {
                '_'
            } else {
                ch
            }
        })
        .collect::<String>();

    if stem.trim_matches('.').is_empty() {
        stem = "identity".to_string();
    }

    stem
}

fn write_private_file(path: &Path, contents: impl AsRef<[u8]>, mode: u32) -> Result<(), String> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(mode);
    #[cfg(not(unix))]
    let _ = mode;
    let mut file = options.open(path).map_err(|error| error.to_string())?;
    file.write_all(contents.as_ref())
        .map_err(|error| error.to_string())
}

fn scrub_passphrase_file(path: &Path, len: usize) {
    // A passphrase file that fails to zero/unlink leaves plaintext key material
    // on disk — surface it instead of swallowing, so the failure is diagnosable.
    if let Err(error) = fs::write(path, vec![0u8; len]) {
        eprintln!(
            "warning: failed to overwrite passphrase file {}: {error}",
            path.display()
        );
    }
    if let Err(error) = fs::remove_file(path) {
        eprintln!(
            "warning: failed to remove passphrase file {}: {error}",
            path.display()
        );
    }
}

/// #157: the control-session opener hands back three things that must travel
/// together — the context, the child, and the PTY master. Naming the triple
/// keeps the signature readable without changing what is returned.
pub(crate) type NativeSshControlParts = (
    NativeSshControlContext,
    Box<dyn Child + Send + Sync>,
    Box<dyn MasterPty + Send>,
);

pub(crate) fn write_native_known_hosts(
    host: &BackendHostConnection,
    session_dir: &Path,
) -> Result<PathBuf, String> {
    let known_hosts_path = session_dir.join("known_hosts");
    let chain = build_connection_chain(host);

    for (index, connection) in chain.iter().enumerate() {
        let entry = approved_host_key(connection)?
            .map(|(algorithm, public_key)| {
                let pattern = known_hosts_host_pattern(connection);
                format!("{pattern} {algorithm} {public_key}\n")
            })
            .unwrap_or_default();
        let path = approved_key_path(&known_hosts_path, index, chain.len() - 1);
        write_private_file(&path, entry, 0o600)?;
    }
    Ok(known_hosts_path)
}

/// Each host in the chain has a file of its own for its approved key, as two of
/// them can have the same name and port. The final host has `known_hosts_path`.
fn approved_key_path(known_hosts_path: &Path, index: usize, last_index: usize) -> PathBuf {
    if index == last_index {
        known_hosts_path.to_path_buf()
    } else {
        known_hosts_path.with_file_name(format!("known_hosts-{index}"))
    }
}

/// OpenSSH's names for a kind of host key, to ask for that kind before its usual
/// order: a server can have several kinds, and a certificate for another one.
/// This only chooses the key to ask for, and it is checked as any other.
fn openssh_host_key_names(algorithm: &str) -> Option<String> {
    let names = match algorithm {
        "ssh-rsa" => vec!["rsa-sha2-512", "rsa-sha2-256"],
        "ssh-ed25519" | "ecdsa-sha2-nistp256" | "ecdsa-sha2-nistp384" | "ecdsa-sha2-nistp521" => {
            vec![algorithm]
        }
        _ => return None,
    };
    let keys = names.join(",");
    let certificates = names.join("-cert-v01@openssh.com,");
    Some(format!("^{keys},{certificates}-cert-v01@openssh.com"))
}

pub(crate) fn prepare_native_identity_file(
    connection: &BackendHostConnection,
    session_dir: &Path,
    alias: &str,
) -> Result<String, String> {
    let resolved_path = expand_home(&connection.private_key_path);
    if connection.passphrase.trim().is_empty() {
        return Ok(resolved_path.to_string_lossy().into_owned());
    }

    let staging_stem = sanitized_staging_stem(alias);
    let target_path = session_dir.join(format!("{staging_stem}-identity"));
    let mut source_file = fs::File::open(&resolved_path).map_err(|error| error.to_string())?;
    let mut target_options = fs::OpenOptions::new();
    target_options.write(true).create_new(true);
    #[cfg(unix)]
    target_options.mode(0o600);
    let mut target_file = target_options
        .open(&target_path)
        .map_err(|error| error.to_string())?;
    io::copy(&mut source_file, &mut target_file).map_err(|error| error.to_string())?;

    let target_path_string = target_path.to_string_lossy().into_owned();

    // The passphrase MUST NOT appear in argv (`ps` would expose it). Instead
    // write it to a 0600 sibling file in our session-private temp dir, then
    // hand ssh-keygen an SSH_ASKPASS script that prints the file. We scrub
    // both files before returning. See parity-and-hardening-review.md §3.S-2.
    let pass_path = session_dir.join(format!("{staging_stem}-pass"));
    let askpass_path = session_dir.join(format!("{staging_stem}-askpass.sh"));

    write_private_file(&pass_path, connection.passphrase.as_bytes(), 0o600)
        .map_err(|error| format!("failed to stage passphrase: {error}"))?;

    // The askpass script must print the passphrase to stdout and nothing else.
    // We use `cat` rather than embedding the passphrase in the script body so
    // the script itself can be read without leaking the secret.
    let askpass_body = format!(
        "#!/bin/sh\nexec /bin/cat -- {}\n",
        shell_single_quote(&pass_path.to_string_lossy())
    );
    if let Err(error) = write_private_file(&askpass_path, askpass_body, 0o700) {
        scrub_passphrase_file(&pass_path, connection.passphrase.len());
        return Err(format!("failed to stage askpass: {error}"));
    }

    let output_result = Command::new("/usr/bin/ssh-keygen")
        .args(["-p", "-N", "", "-f", &target_path_string])
        .env("SSH_ASKPASS", &askpass_path)
        // SSH_ASKPASS_REQUIRE=force makes ssh-keygen prefer the askpass even
        // when a TTY is attached. Available in OpenSSH >= 8.4 (macOS 12+).
        .env("SSH_ASKPASS_REQUIRE", "force")
        // ssh-keygen historically only consults SSH_ASKPASS when DISPLAY is
        // set. Any non-empty value suffices; the askpass script ignores it.
        .env("DISPLAY", ":0")
        // Detach from any inherited TTY so ssh-keygen falls through to askpass.
        .stdin(Stdio::null())
        .output();

    // Best-effort scrub: overwrite then unlink. We do this whether ssh-keygen
    // succeeded or failed, before returning either path.
    scrub_passphrase_file(&pass_path, connection.passphrase.len());
    let _ = fs::remove_file(&askpass_path);

    let output = output_result.map_err(|error| error.to_string())?;
    let stdout = trim_ssh_output(&String::from_utf8_lossy(&output.stdout));
    let stderr = trim_ssh_output(&String::from_utf8_lossy(&output.stderr));

    if !output.status.success() {
        return Err(if stderr.is_empty() {
            if stdout.is_empty() {
                format!("ssh-keygen exited with status {}", output.status)
            } else {
                stdout
            }
        } else {
            stderr
        });
    }

    Ok(target_path_string)
}

/// Single-quote a string for safe inclusion in a POSIX shell script.
/// Single-quoted strings have no escapes except for `'` itself, which we
/// handle by closing the quote, inserting `\'`, and reopening.
pub(crate) fn shell_single_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

/// Quote one value for an OpenSSH config line or `-o` option, so that spaces,
/// `#`, quotes and backslashes stay part of the value.
///
/// Inside double quotes OpenSSH reads `\"` and `\\` as the literal character.
/// A line break cannot be represented at all, so control characters are refused.
fn openssh_config_value(value: &str) -> Result<String, String> {
    if value.chars().any(char::is_control) {
        return Err("SSH settings cannot contain control characters".to_string());
    }
    Ok(format!(
        "\"{}\"",
        value.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}

/// Keep `%` literal in a value where OpenSSH expands `%` tokens.
fn escape_openssh_tokens(value: &str) -> String {
    value.replace('%', "%%")
}

/// A file path as an OpenSSH config or `-o` value. File options also expand
/// `${NAME}`, for which OpenSSH has no escape, so such a path is refused rather
/// than silently turned into a different one.
pub(crate) fn openssh_config_path(path: &Path) -> Result<String, String> {
    let path = path.to_string_lossy();
    if path.contains("${") {
        return Err(
            "OpenSSH cannot use a file path that contains \"${\". Rename the file or folder."
                .to_string(),
        );
    }
    openssh_config_value(&escape_openssh_tokens(&path))
}

pub(crate) fn build_native_ssh_config(
    host: &BackendHostConnection,
    session_dir: &Path,
    known_hosts_path: &Path,
    control_path: Option<&PathBuf>,
) -> Result<(PathBuf, String), String> {
    let config_path = session_dir.join("ssh_config");
    let chain = build_connection_chain(host);
    let last_index = chain.len().saturating_sub(1);
    let jump_aliases = chain
        .iter()
        .enumerate()
        .filter(|(index, _)| *index != last_index)
        .map(|(index, _)| build_ssh_host_alias(index, last_index))
        .collect::<Vec<_>>();
    let target_alias = build_ssh_host_alias(last_index, last_index);
    // OpenSSH passes this path on when it connects to a jump host, and needs it
    // to be a plain one.
    if !jump_aliases.is_empty() && !is_plain_path(&config_path) {
        return Err(
            "Jump hosts need a temporary folder and a home folder without spaces or symbols in \
             their paths."
                .to_string(),
        );
    }
    let mut lines = Vec::new();

    for (index, connection) in chain.iter().enumerate() {
        validate_remote_hostname(connection.hostname.trim())?;
        let alias = build_ssh_host_alias(index, last_index);
        lines.push(format!("Host {alias}"));
        lines.push(format!(
            "  HostName {}",
            openssh_config_value(&escape_openssh_tokens(connection.hostname.trim()))?
        ));
        // `%` is left alone here: whether OpenSSH expands it in `User`, and so
        // whether `%%` means `%`, depends on the installed version.
        lines.push(format!(
            "  User {}",
            openssh_config_value(connection.username.trim())?
        ));
        lines.push(format!("  Port {}", connection.port));
        lines.push("  RequestTTY force".to_string());
        lines.push("  LogLevel ERROR".to_string());
        lines.push("  BatchMode no".to_string());
        lines.push("  ServerAliveInterval 15".to_string());
        lines.push("  ServerAliveCountMax 3".to_string());
        // #173: bound the TCP/handshake phase so a dead or filtered host fails
        // fast instead of hanging on the OS default connect timeout (~2 min).
        lines.push("  ConnectTimeout 15".to_string());
        lines.push("  GlobalKnownHostsFile /dev/null".to_string());
        // #151 slice 2: a hop with an explicit pin uses the per-session file
        // written from that pin. A hop WITHOUT one is the accept-new case, and
        // the per-session file is deleted on teardown — so OpenSSH re-pinned on
        // every connect and the hop was first-use-forever, the same defect the
        // direct path had. Point those at the durable store instead so the pin
        // survives.
        //
        // #151 slice 3: if setup never resolved the durable location this now
        // REFUSES rather than falling back to the per-session file. The fallback
        // reinstated first-use-forever precisely when something had already gone
        // wrong, which is the worst moment to quietly downgrade trust.
        let pattern = known_hosts_host_pattern(connection);
        let approved = approved_host_key(connection)?;
        let hop_is_pinned = approved.is_some();
        let (hop_known_hosts, algorithm) = if let Some((algorithm, _)) = approved {
            // Otherwise OpenSSH looks an IPv6 address up in its own spelling.
            lines.push(format!(
                "  HostKeyAlias {}",
                openssh_config_value(&pattern)?
            ));
            let path = approved_key_path(known_hosts_path, index, last_index);
            (path, Some(algorithm.to_string()))
        } else {
            let (path, algorithm) = crate::native_host_keys::durable_known_hosts(&pattern)?;
            (path.to_path_buf(), algorithm)
        };
        if let Some(names) = algorithm.as_deref().and_then(openssh_host_key_names) {
            lines.push(format!("  HostKeyAlgorithms {names}"));
        }
        lines.push(format!(
            "  UserKnownHostsFile {}",
            openssh_config_path(&hop_known_hosts)?
        ));
        // Never let OpenSSH add or rotate keys behind our back after auth.
        lines.push("  UpdateHostKeys no".to_string());
        // #151 slice 3: this file is shared with our own writer, which records
        // plain hostnames. A host whose /etc/ssh/ssh_config turns HashKnownHosts
        // on would have ssh write `|1|salt|hash` entries here — parseable, but
        // never matchable against a plain pattern, so the two writers would stop
        // seeing each other's pins and each keep appending its own. Pin the form
        // rather than inherit it.
        lines.push("  HashKnownHosts no".to_string());
        // Connection sharing is for the final host, where commands run.
        if let Some(control_path) = control_path.filter(|_| index == last_index) {
            lines.push("  ControlMaster auto".to_string());
            lines.push(format!(
                "  ControlPath {}",
                openssh_config_path(control_path)?
            ));
            lines.push("  ControlPersist no".to_string());
        }

        if hop_is_pinned {
            lines.push("  StrictHostKeyChecking yes".to_string());
        } else {
            // Security: never `no` (which silently accepts CHANGED keys too).
            // `accept-new` trusts an unknown key on first use but still fails on
            // a changed key. requireTrusted hops are gated earlier in
            // validate_ssh_host and take the `yes` branch above.
            lines.push("  StrictHostKeyChecking accept-new".to_string());
        }

        if connection.agent_forwarding {
            lines.push("  ForwardAgent yes".to_string());
        } else {
            lines.push("  ForwardAgent no".to_string());
        }

        match connection.auth_method.as_str() {
            "privateKey" => {
                let identity_path = prepare_native_identity_file(connection, session_dir, &alias)?;
                lines.push(format!(
                    "  IdentityFile {}",
                    openssh_config_path(Path::new(&identity_path))?
                ));
                lines.push("  IdentitiesOnly yes".to_string());
                lines.push("  PreferredAuthentications publickey".to_string());
            }
            "password" => {
                lines.push("  PubkeyAuthentication no".to_string());
                lines.push("  PreferredAuthentications keyboard-interactive,password".to_string());
                lines.push("  NumberOfPasswordPrompts 1".to_string());
            }
            _ => {}
        }

        if index == last_index && !jump_aliases.is_empty() {
            lines.push(format!("  ProxyJump {}", jump_aliases.join(",")));
        }

        lines.push(String::new());
    }

    write_private_file(&config_path, lines.join("\n"), 0o600)?;
    Ok((config_path, target_alias))
}

pub(crate) fn symbolic_permissions_to_octal(value: &str) -> Option<String> {
    let mode = value.as_bytes();
    if mode.len() < 10 {
        return None;
    }

    let triads = [&mode[1..4], &mode[4..7], &mode[7..10]];
    let digits = triads
        .iter()
        .map(|triad| {
            let mut digit = 0;
            if triad[0] != b'-' {
                digit += 4;
            }
            if triad[1] != b'-' {
                digit += 2;
            }
            if triad[2] != b'-' {
                digit += 1;
            }
            char::from(b'0' + digit)
        })
        .collect::<String>();

    Some(digits)
}

fn format_utc_timestamp(timestamp: OffsetDateTime) -> Result<String, time::error::Format> {
    let mut formatted = timestamp.format(&Rfc3339)?;
    if formatted.ends_with('Z') {
        formatted.pop();
        formatted.push_str("+00:00");
    }
    Ok(formatted)
}

pub(crate) fn parse_sftp_modified_at(month: &str, day: &str, time_or_year: &str) -> Option<String> {
    let month = match month {
        "Jan" => Month::January,
        "Feb" => Month::February,
        "Mar" => Month::March,
        "Apr" => Month::April,
        "May" => Month::May,
        "Jun" => Month::June,
        "Jul" => Month::July,
        "Aug" => Month::August,
        "Sep" => Month::September,
        "Oct" => Month::October,
        "Nov" => Month::November,
        "Dec" => Month::December,
        _ => return None,
    };
    let day = day.parse::<u8>().ok()?;

    if let Some((hour, minute)) = time_or_year.split_once(':') {
        let hour = hour.parse::<u8>().ok()?;
        let minute = minute.parse::<u8>().ok()?;
        let now = OffsetDateTime::now_utc();
        let timestamp_for_year = |year| {
            Date::from_calendar_date(year, month, day)
                .ok()?
                .with_hms(hour, minute, 0)
                .ok()
                .map(|datetime| datetime.assume_utc())
        };
        let mut timestamp = timestamp_for_year(now.year())?;
        if timestamp > now + time::Duration::days(1) {
            timestamp = timestamp_for_year(now.year() - 1)?;
        }
        return format_utc_timestamp(timestamp).ok();
    }

    let year = time_or_year.parse::<i32>().ok()?;
    let date = Date::from_calendar_date(year, month, day).ok()?;
    format_utc_timestamp(date.midnight().assume_utc()).ok()
}

pub(crate) fn parse_sftp_directory_listing(
    target_path: &str,
    output: &str,
) -> Vec<RemoteFileEntry> {
    let mut entries = output
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty()
                || trimmed.starts_with("Connected to ")
                || trimmed.starts_with("Remote working directory:")
            {
                return None;
            }

            // Read only the eight metadata fields as whitespace-separated tokens.
            // OpenSSH separates the timestamp and name with one space; everything
            // after that separator belongs to the name, including whitespace.
            let mut rest = line.trim_start();
            let mut parts = Vec::with_capacity(8);
            for _ in 0..8 {
                let end = rest.find(char::is_whitespace)?;
                parts.push(&rest[..end]);
                rest = &rest[end..];
                if parts.len() < 8 {
                    rest = rest.trim_start();
                }
            }
            let mode = parts[0];
            let raw_name = &rest[rest.chars().next()?.len_utf8()..];
            let raw_name = if mode.starts_with('l') {
                raw_name.split(" -> ").next().unwrap_or(raw_name)
            } else {
                raw_name
            };
            let name = raw_name.rsplit('/').next().unwrap_or(raw_name).to_string();
            if name.is_empty() || name == "." || name == ".." {
                return None;
            }

            let size = parts[4].parse::<u64>().ok()?;
            // A link's own mode says it is a link, not what it points at, so
            // the kind is resolved by the caller from the target's mode.
            let linked = mode.starts_with('l');
            let kind = if mode.starts_with('d') {
                "directory"
            } else {
                "file"
            };

            Some(RemoteFileEntry {
                kind: kind.to_string(),
                linked,
                modified_at: parse_sftp_modified_at(parts[5], parts[6], parts[7]),
                name: name.clone(),
                path: normalize_remote_path(&format!(
                    "{}/{}",
                    target_path.trim_end_matches('/'),
                    name
                )),
                permissions: symbolic_permissions_to_octal(mode),
                size,
            })
        })
        .collect::<Vec<_>>();

    sort_sftp_entries(&mut entries);

    entries
}

/// Directories first, then names, case-insensitively.
pub(crate) fn sort_sftp_entries(entries: &mut [RemoteFileEntry]) {
    entries.sort_by(
        |left, right| match (left.kind.as_str(), right.kind.as_str()) {
            ("directory", "file") => std::cmp::Ordering::Less,
            ("file", "directory") => std::cmp::Ordering::Greater,
            _ => left.name.to_lowercase().cmp(&right.name.to_lowercase()),
        },
    );
}

pub(crate) fn trim_ssh_output(value: &str) -> String {
    value
        .lines()
        .map(str::trim_end)
        .filter(|line| !line.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn validate_sftp_batch_commands(commands: &[String]) -> Result<(), String> {
    if commands
        .iter()
        .any(|command| command.chars().any(char::is_control))
    {
        return Err("SFTP paths cannot contain control characters".to_string());
    }
    Ok(())
}

pub(crate) fn run_sftp_batch_commands(
    host: &BackendHostConnection,
    context: &NativeSshControlContext,
    commands: &[String],
) -> Result<String, String> {
    // Paths are data, but this client reads commands through a terminal.
    // Quotes do not contain newlines; other terminal controls can edit or
    // interrupt the line before sftp parses it. Refuse the whole batch before
    // starting a process or sending any command.
    validate_sftp_batch_commands(commands)?;
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: DEFAULT_TERMINAL_ROWS,
            cols: DEFAULT_TERMINAL_COLS,
            pixel_width: DEFAULT_TERMINAL_PIXEL_WIDTH,
            pixel_height: DEFAULT_TERMINAL_PIXEL_HEIGHT,
        })
        .map_err(|error| error.to_string())?;

    let mut command = CommandBuilder::new("/usr/bin/sftp");
    command.arg("-q");
    command.arg("-o");
    command.arg("RequestTTY=no");
    command.arg("-F");
    command.arg(context.config_path.to_string_lossy().into_owned());
    command.arg(context.target_alias.clone());

    let mut child = pair
        .slave
        .spawn_command(command)
        .map_err(|error| error.to_string())?;
    drop(pair.slave);

    let writer = Arc::new(Mutex::new(
        pair.master
            .take_writer()
            .map_err(|error| error.to_string())?,
    ));
    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|error| error.to_string())?;
    let master = pair.master;
    // Bounded, like the live session loops (#205; this comment used to call
    // the channel unbounded, which #193 made it and #205 reversed). The
    // receiver is reused across prompt waits and is not drained while the next
    // command is issued, so a full queue makes the reader wait, which holds
    // back the sftp process's output until the next wait drains it; nothing is
    // lost. The capture still accumulates into an unbounded String, so the
    // channel size is not this path's memory bound.
    let (output_sender, output_receiver) =
        std::sync::mpsc::sync_channel(NATIVE_SESSION_EVENT_CHANNEL_CAPACITY);
    spawn_jump_session_reader(
        reader,
        writer.clone(),
        build_prompt_responses(host),
        output_sender,
    );

    let result = (|| -> Result<String, String> {
        let mut session_output = wait_for_sftp_prompt(&mut child, &output_receiver, "")?;

        for command in commands {
            let interactive_command = command.trim_start_matches('@');
            write_jump_session_input(&writer, &format!("{interactive_command}\n"))?;
            let command_output =
                wait_for_sftp_prompt(&mut child, &output_receiver, interactive_command)?;
            if let Some(failure) = sftp_command_failure(interactive_command, &command_output) {
                return Err(failure);
            }
            session_output.push_str(&command_output);
        }

        write_jump_session_input(&writer, "bye\n")?;
        // Listing names may end in spaces. Do not apply diagnostic-output
        // trimming to successful SFTP data before the listing parser sees it.
        Ok(session_output)
    })();

    let _ = child.kill();
    let _ = child.wait();
    drop(master);

    result
}

pub(crate) fn check_native_ssh_control_session(
    config_path: &Path,
    target_alias: &str,
) -> Result<(), String> {
    let output = Command::new("/usr/bin/ssh")
        .arg("-F")
        .arg(config_path)
        .arg("-o")
        .arg("RequestTTY=no")
        .arg("-O")
        .arg("check")
        .arg(target_alias)
        .output()
        .map_err(|error| error.to_string())?;
    let stdout = trim_ssh_output(&String::from_utf8_lossy(&output.stdout));
    let stderr = trim_ssh_output(&String::from_utf8_lossy(&output.stderr));

    if output.status.success() {
        Ok(())
    } else if stderr.is_empty() {
        if stdout.is_empty() {
            Err(format!(
                "ssh control check exited with status {}",
                output.status
            ))
        } else {
            Err(stdout)
        }
    } else {
        Err(stderr)
    }
}

/// Interactive sftp reports a failed command by printing a line and showing
/// the prompt again, and still exits 0, so the prompt alone does not mean
/// success. With `-q`, a successful mkdir, rename, rm, rmdir, put or get
/// prints nothing, so any text from them is the error; `ls` prints its listing
/// on success and "Can't ls: ..." (or a readdir error) on failure. Checked
/// against OpenSSH's sftp on macOS:
///   remote mkdir "/x": Failure
///   remote rename "/a" to "/b": No such file or directory
///   remote delete /a: No such file or directory
///   dest open "/x": Permission denied        (put)
///   File "/x" not found.                     (get)
///   Can't ls: "/x" not found
pub(crate) fn sftp_command_failure(command: &str, output: &str) -> Option<String> {
    let text = output.trim();
    if text.is_empty() {
        return None;
    }
    let verb = command.split_whitespace().next().unwrap_or("");
    if verb == "ls" {
        let failed = text.lines().any(|line| {
            let line = line.trim_start();
            line.starts_with("Can't ls")
                || line.starts_with("remote readdir")
                || line.starts_with("Couldn't")
        });
        return failed.then(|| text.to_string());
    }
    Some(text.to_string())
}

pub(crate) fn extract_sftp_prompt_output(output: &str, pending_command: &str) -> Option<String> {
    let normalized = output.replace("\r", "");
    let prompt_index = normalized.rfind("sftp>")?;
    let command_echo = pending_command.trim();
    let mut body = normalized[..prompt_index].to_string();

    if !command_echo.is_empty() {
        let trimmed = body.trim_start_matches('\n');
        let echo_with_newline = format!("{command_echo}\n");
        if let Some(remainder) = trimmed.strip_prefix(&echo_with_newline) {
            body = remainder.to_string();
        } else if trimmed == command_echo {
            body.clear();
        }
    }

    Some(body)
}

/// How long a capture keeps reading after its process exited. The PTY normally
/// drains in milliseconds; the bound covers a process that left a child
/// holding it open, and an sftp client that handed its terminal to a running
/// SSH control master (ControlMaster auto), which may close it later. Only a
/// failed operation pays this wait.
const EXITED_PROCESS_DRAIN_LIMIT: Duration = Duration::from_millis(500);

/// After the process has exited, collect the output the reader still has, so
/// an error built from it carries ssh's own reason ("Permission denied ...")
/// rather than only "exited with status 255". The exit can be seen before the
/// reader delivers its last output, most often on a busy machine. A read error
/// at this point is the PTY closing and is not added to the text.
pub(crate) fn drain_exited_process_output(
    receiver: &std::sync::mpsc::Receiver<JumpSessionEvent>,
    decoder: &mut crate::Utf8StreamDecoder,
    captured: &mut String,
    limit: Duration,
) {
    let deadline = Instant::now() + limit;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match receiver.recv_timeout(remaining) {
            Ok(JumpSessionEvent::Output(output)) => captured.push_str(&decoder.decode(&output)),
            Ok(JumpSessionEvent::Eof) | Ok(JumpSessionEvent::Error(_)) | Err(_) => break,
        }
    }
    captured.push_str(&decoder.finish());
}

/// How long one sftp command may take before the batch gives up. Listing,
/// mkdir, rename and delete keep the control timeout. A transfer gets the
/// budgets the browser runtime uses (backend-deadline.mjs): 222 s for an
/// upload (about 48 MiB at a pessimistic 256 KiB/s, the browser runtime's
/// request cap; the native path has no such cap, so a larger upload over a
/// slow link can still time out) and a 30-minute ceiling for a download,
/// whose size is not known up front. The browser runtime also stops a
/// download after 30 s with no data; the native path cannot see progress, so
/// it has only the ceiling, and a server that stays connected but stops
/// sending holds a download for up to 30 minutes (keep-alives still end a
/// dead connection in about 45 s). With `-q` sftp prints nothing while a transfer runs,
/// so there is no progress to measure; the fixed 15 s used to cut off any
/// transfer that took longer and leave a partial remote file.
pub(crate) fn sftp_command_timeout(command: &str) -> Duration {
    match command.split_whitespace().next().unwrap_or("") {
        "put" => Duration::from_millis(222_000),
        "get" => Duration::from_millis(1_800_000),
        _ => Duration::from_millis(NATIVE_SSH_CONTROL_READY_TIMEOUT_MS),
    }
}

/// What the user reads when an sftp step runs out of time: a transfer names
/// itself and its limit, rather than the generic prompt wait.
pub(crate) fn sftp_timeout_message(command: &str, timeout: Duration) -> String {
    let limit = if timeout.as_secs() >= 120 {
        format!("{} minutes", timeout.as_secs().div_ceil(60))
    } else {
        format!("{} seconds", timeout.as_secs())
    };
    match command.split_whitespace().next().unwrap_or("") {
        "put" => format!("The upload did not finish within {limit}, so it was stopped."),
        "get" => format!("The download did not finish within {limit}, so it was stopped."),
        _ => "Timed out while waiting for the sftp prompt".to_string(),
    }
}

pub(crate) fn wait_for_sftp_prompt(
    child: &mut Box<dyn Child + Send + Sync>,
    output_receiver: &std::sync::mpsc::Receiver<JumpSessionEvent>,
    pending_command: &str,
) -> Result<String, String> {
    let timeout = sftp_command_timeout(pending_command);
    let started_at = Instant::now();
    let mut captured_output = String::new();
    // #194: the reader now sends raw bytes, so this capture decodes through one
    // stateful decoder rather than per chunk — otherwise the boundary bug just
    // moves here.
    let mut decoder = crate::Utf8StreamDecoder::default();

    loop {
        loop {
            match output_receiver.try_recv() {
                Ok(JumpSessionEvent::Output(output)) => {
                    captured_output.push_str(&decoder.decode(&output));
                    if let Some(prompt_output) =
                        extract_sftp_prompt_output(&captured_output, pending_command)
                    {
                        return Ok(prompt_output);
                    }
                }
                Ok(JumpSessionEvent::Error(error)) => {
                    captured_output.push_str(&decoder.finish());
                    captured_output.push_str(&error);
                    return Err(trim_ssh_output(&captured_output));
                }
                Ok(JumpSessionEvent::Eof) => {
                    captured_output.push_str(&decoder.finish());
                    let message = trim_ssh_output(&captured_output);
                    return Err(if message.is_empty() {
                        "sftp exited before becoming ready".to_string()
                    } else {
                        message
                    });
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    let message = trim_ssh_output(&captured_output);
                    return Err(if message.is_empty() {
                        "sftp output stream disconnected unexpectedly".to_string()
                    } else {
                        message
                    });
                }
            }
        }

        match child.try_wait() {
            Ok(Some(status)) => {
                drain_exited_process_output(
                    output_receiver,
                    &mut decoder,
                    &mut captured_output,
                    EXITED_PROCESS_DRAIN_LIMIT,
                );
                let message = trim_ssh_output(&captured_output);
                return Err(if message.is_empty() {
                    format!("sftp exited with status {status}")
                } else {
                    message
                });
            }
            Ok(None) => {}
            Err(error) => return Err(error.to_string()),
        }

        if started_at.elapsed() > timeout {
            let message = trim_ssh_output(&captured_output);
            return Err(if message.is_empty() {
                sftp_timeout_message(pending_command, timeout)
            } else {
                message
            });
        }

        let remaining = timeout.saturating_sub(started_at.elapsed());
        match output_receiver.recv_timeout(remaining) {
            Ok(JumpSessionEvent::Output(output)) => {
                captured_output.push_str(&decoder.decode(&output));
                if let Some(prompt_output) =
                    extract_sftp_prompt_output(&captured_output, pending_command)
                {
                    return Ok(prompt_output);
                }
            }
            Ok(JumpSessionEvent::Error(error)) => {
                captured_output.push_str(&decoder.finish());
                captured_output.push_str(&error);
                return Err(trim_ssh_output(&captured_output));
            }
            Ok(JumpSessionEvent::Eof) => {
                captured_output.push_str(&decoder.finish());
                let message = trim_ssh_output(&captured_output);
                return Err(if message.is_empty() {
                    "sftp exited before becoming ready".to_string()
                } else {
                    message
                });
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                let message = trim_ssh_output(&captured_output);
                return Err(if message.is_empty() {
                    "sftp output stream disconnected unexpectedly".to_string()
                } else {
                    message
                });
            }
        }
    }
}

pub(crate) fn open_native_ssh_control_session(
    host: &BackendHostConnection,
    session_label: &str,
) -> Result<NativeSshControlParts, String> {
    let session_dir = create_native_ssh_session_dir(session_label)?;
    let result = (|| -> Result<NativeSshControlParts, String> {
        let known_hosts_path = write_native_known_hosts(host, &session_dir)?;
        let control_path = session_dir.join("control.sock");
        let (config_path, target_alias) =
            build_native_ssh_config(host, &session_dir, &known_hosts_path, Some(&control_path))?;

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: DEFAULT_TERMINAL_ROWS,
                cols: DEFAULT_TERMINAL_COLS,
                pixel_width: DEFAULT_TERMINAL_PIXEL_WIDTH,
                pixel_height: DEFAULT_TERMINAL_PIXEL_HEIGHT,
            })
            .map_err(|error| error.to_string())?;

        let mut command = CommandBuilder::new("/usr/bin/ssh");
        command.arg("-F");
        command.arg(config_path.to_string_lossy().into_owned());
        command.arg("-N");
        command.arg(target_alias.clone());

        let mut child = pair
            .slave
            .spawn_command(command)
            .map_err(|error| error.to_string())?;
        drop(pair.slave);

        let writer = Arc::new(Mutex::new(
            pair.master
                .take_writer()
                .map_err(|error| error.to_string())?,
        ));
        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|error| error.to_string())?;
        let master = pair.master;
        // #205: bounded like the live session event path. The ready loop now
        // blocks on recv_timeout, so a producer that outruns it backpressures
        // the PTY instead of queueing output here without limit.
        let (output_sender, output_receiver) =
            std::sync::mpsc::sync_channel(NATIVE_SESSION_EVENT_CHANNEL_CAPACITY);
        spawn_jump_session_reader(reader, writer, build_prompt_responses(host), output_sender);

        let started_at = Instant::now();
        let mut captured_output = String::new();
        // #194: same reason as wait_for_sftp_prompt — one decoder for the stream.
        let mut decoder = crate::Utf8StreamDecoder::default();
        loop {
            loop {
                match output_receiver.try_recv() {
                    Ok(JumpSessionEvent::Output(output)) => {
                        captured_output.push_str(&decoder.decode(&output));
                    }
                    Ok(JumpSessionEvent::Error(error)) => {
                        captured_output.push_str(&decoder.finish());
                        captured_output.push_str(&error);
                        return Err(trim_ssh_output(&captured_output));
                    }
                    Ok(JumpSessionEvent::Eof) => {
                        break;
                    }
                    Err(std::sync::mpsc::TryRecvError::Empty) => break,
                    Err(std::sync::mpsc::TryRecvError::Disconnected) => break,
                }
            }

            if control_path.exists()
                && check_native_ssh_control_session(&config_path, &target_alias).is_ok()
            {
                break;
            }

            if started_at.elapsed() > Duration::from_millis(NATIVE_SSH_CONTROL_READY_TIMEOUT_MS) {
                let _ = child.kill();
                let _ = child.wait();
                let message = trim_ssh_output(&captured_output);
                return Err(if message.is_empty() {
                    "Timed out while opening native SSH control session".to_string()
                } else {
                    message
                });
            }

            match child.try_wait() {
                Ok(Some(status)) => {
                    drain_exited_process_output(
                        &output_receiver,
                        &mut decoder,
                        &mut captured_output,
                        EXITED_PROCESS_DRAIN_LIMIT,
                    );
                    let message = trim_ssh_output(&captured_output);
                    return Err(if message.is_empty() {
                        format!("SSH control session exited with status {status}")
                    } else {
                        message
                    });
                }
                Ok(None) => {}
                Err(error) => return Err(error.to_string()),
            }

            let remaining = Duration::from_millis(NATIVE_SSH_CONTROL_READY_TIMEOUT_MS)
                .saturating_sub(started_at.elapsed());
            match output_receiver.recv_timeout(remaining.min(Duration::from_millis(50))) {
                Ok(JumpSessionEvent::Output(output)) => {
                    captured_output.push_str(&decoder.decode(&output));
                }
                Ok(JumpSessionEvent::Error(error)) => {
                    captured_output.push_str(&decoder.finish());
                    captured_output.push_str(&error);
                    return Err(trim_ssh_output(&captured_output));
                }
                Ok(JumpSessionEvent::Eof) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {}
            }
        }

        Ok((
            NativeSshControlContext {
                config_path,
                session_dir: session_dir.clone(),
                target_alias,
            },
            child,
            master,
        ))
    })();

    if result.is_err() {
        let _ = fs::remove_dir_all(&session_dir);
    }

    result
}

pub(crate) fn with_native_ssh_control_session<T, F>(
    host: &BackendHostConnection,
    session_label: &str,
    operation: F,
) -> Result<T, String>
where
    F: FnOnce(&NativeSshControlContext) -> Result<T, String>,
{
    let (context, mut child, master) = open_native_ssh_control_session(host, session_label)?;
    let result = operation(&context);
    let _ = child.kill();
    let _ = child.wait();
    drop(master);
    let _ = fs::remove_dir_all(&context.session_dir);
    result
}

/// Wall-clock ceiling for a single snippet command. `run_native_ssh_command`
/// used `Command::output()`, which reads to EOF with no timeout, so a target
/// whose command never terminates (`tail -f`, a stuck pager, a wedged network
/// after the TCP handshake) blocked the worker forever and — via the blind
/// `join()` in `execute_native_snippet_request` — froze the whole fan-out
/// uncancellably. The child is killed once this deadline passes (#173).
const NATIVE_SNIPPET_COMMAND_TIMEOUT_MS: u64 = 60_000;

/// How long a link's target may take to answer before the link is treated as a
/// file. The browser runtime gives up on the same question after two seconds;
/// the native probe has to start an ssh process as well, so it waits a little
/// longer, but it must never wait as long as an interactive snippet does —
/// a listing that holds links would otherwise hang for a minute per link.
const NATIVE_LINK_TARGET_TIMEOUT_MS: u64 = 5_000;

/// Poll cadence while waiting for a snippet child to exit or time out.
const NATIVE_SNIPPET_POLL_INTERVAL_MS: u64 = 50;

/// Upper bound on concurrent snippet targets. Each in-flight target holds an
/// OS thread, an ssh control-master process, and a private session dir; an
/// unbounded fan-out over a large fleet risks fd/process exhaustion (#173).
const NATIVE_SNIPPET_MAX_CONCURRENCY: usize = 8;

/// Result of running a child under a wall-clock deadline.
enum TimedCommand {
    Completed(Output),
    TimedOut,
}

enum NativeSnippetCommandFailure {
    ExecRequest,
    TimedOut,
}

/// Run `command`, capturing stdout/stderr, but kill the child if it has not
/// exited within `timeout`. Dedicated reader threads drain the pipes so a
/// child that produces more output than the pipe buffer holds cannot deadlock
/// before the deadline fires.
fn run_command_with_timeout(
    mut command: Command,
    timeout: Duration,
) -> Result<TimedCommand, String> {
    use std::io::Read;

    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    let mut stdout_pipe = child.stdout.take().expect("stdout was piped");
    let mut stderr_pipe = child.stderr.take().expect("stderr was piped");
    let stdout_reader = thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = stdout_pipe.read_to_end(&mut buffer);
        buffer
    });
    let stderr_reader = thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = stderr_pipe.read_to_end(&mut buffer);
        buffer
    });

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait().map_err(|error| error.to_string())? {
            Some(status) => break status,
            None => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let status = child.wait().map_err(|error| error.to_string())?;
                    timed_out = true;
                    break status;
                }
                thread::sleep(Duration::from_millis(NATIVE_SNIPPET_POLL_INTERVAL_MS));
            }
        }
    };

    let stdout = stdout_reader.join().unwrap_or_default();
    let stderr = stderr_reader.join().unwrap_or_default();
    if timed_out {
        Ok(TimedCommand::TimedOut)
    } else {
        Ok(TimedCommand::Completed(Output {
            status,
            stdout,
            stderr,
        }))
    }
}

fn run_native_ssh_command_typed(
    context: &NativeSshControlContext,
    command: &str,
    timeout: Duration,
) -> Result<Output, NativeSnippetCommandFailure> {
    let mut ssh = Command::new("/usr/bin/ssh");
    ssh.arg("-F")
        .arg(&context.config_path)
        .arg("-o")
        .arg("RequestTTY=no")
        .arg(&context.target_alias)
        .arg(format!("sh -lc {}", shell_single_quote(command)));
    match run_command_with_timeout(ssh, timeout)
        .map_err(|_| NativeSnippetCommandFailure::ExecRequest)?
    {
        TimedCommand::Completed(output) => Ok(output),
        TimedCommand::TimedOut => Err(NativeSnippetCommandFailure::TimedOut),
    }
}

/// Whether the remote host says a path is a directory.
///
/// `test -d` follows the link, so the answer is the target's, and the answer
/// is the command's exit status. A host that cannot answer — a link that
/// points at nothing, a command that fails, a command that does not finish in
/// time — leaves the path a file, as a failed stat does in the browser
/// runtime.
pub(crate) fn remote_path_is_directory(context: &NativeSshControlContext, path: &str) -> bool {
    let probe = format!("test -d {}", shell_quote(path));
    let timeout = Duration::from_millis(NATIVE_LINK_TARGET_TIMEOUT_MS);
    match run_native_ssh_command_typed(context, &probe, timeout) {
        Ok(output) => output.status.success(),
        Err(_) => false,
    }
}

#[cfg(test)]
pub(crate) fn run_native_ssh_command(
    context: &NativeSshControlContext,
    command: &str,
) -> Result<Output, String> {
    let timeout = Duration::from_millis(NATIVE_SNIPPET_COMMAND_TIMEOUT_MS);
    let outcome = run_native_ssh_command_typed(context, command, timeout);
    outcome.map_err(|failure| match failure {
        NativeSnippetCommandFailure::ExecRequest => {
            "Could not start the native SSH command".to_string()
        }
        NativeSnippetCommandFailure::TimedOut => format!(
            "Command did not finish within {}s and was terminated",
            NATIVE_SNIPPET_COMMAND_TIMEOUT_MS / 1000
        ),
    })
}

pub(crate) fn run_native_ssh_control_command(
    context: &NativeSshControlContext,
    control_command: &str,
    forward_flag: &str,
    forward_spec: &str,
) -> Result<String, String> {
    let output = Command::new("/usr/bin/ssh")
        .arg("-F")
        .arg(&context.config_path)
        .arg("-o")
        .arg("RequestTTY=no")
        .arg("-O")
        .arg(control_command)
        .arg(forward_flag)
        .arg(forward_spec)
        .arg(&context.target_alias)
        .output()
        .map_err(|error| error.to_string())?;
    let stdout = trim_ssh_output(&String::from_utf8_lossy(&output.stdout));
    let stderr = trim_ssh_output(&String::from_utf8_lossy(&output.stderr));

    if output.status.success() {
        if stdout.is_empty() {
            Ok(stderr)
        } else {
            Ok(stdout)
        }
    } else if stderr.is_empty() {
        if stdout.is_empty() {
            Err(format!(
                "ssh control command exited with status {}",
                output.status
            ))
        } else {
            Err(stdout)
        }
    } else {
        Err(stderr)
    }
}

pub(crate) fn validate_forward_payload(payload: &CreateForwardPayload) -> Result<(), String> {
    if payload.session_id.trim().is_empty() {
        return Err("Forward is missing a session id".to_string());
    }

    if payload.local_host.trim().is_empty() || payload.remote_host.trim().is_empty() {
        return Err("Forward hostnames are required".to_string());
    }

    if payload.direction != "local" && payload.direction != "remote" {
        return Err("Unsupported forward direction".to_string());
    }

    if payload.direction == "local" && payload.remote_port == 0 {
        return Err("Remote destination port must be 1-65535".to_string());
    }
    if payload.direction == "remote" && payload.local_port == 0 {
        return Err("Local destination port must be 1-65535".to_string());
    }

    Ok(())
}

pub(crate) fn format_forward_host(value: &str) -> String {
    if value.contains(':') && !value.starts_with('[') {
        format!("[{value}]")
    } else {
        value.to_string()
    }
}

pub(crate) fn build_forward_spec(payload: &CreateForwardPayload) -> String {
    match payload.direction.as_str() {
        "remote" => format!(
            "{}:{}:{}:{}",
            format_forward_host(&payload.remote_host),
            payload.remote_port,
            format_forward_host(&payload.local_host),
            payload.local_port
        ),
        _ => format!(
            "{}:{}:{}:{}",
            format_forward_host(&payload.local_host),
            payload.local_port,
            format_forward_host(&payload.remote_host),
            payload.remote_port
        ),
    }
}

/// Whether the app's list is usable for every host in the chain that has no
/// approved key of its own.
fn unapproved_hosts_can_be_checked(host: &BackendHostConnection) -> Result<(), String> {
    for connection in build_connection_chain(host) {
        if approved_host_key(connection)?.is_none() {
            crate::native_host_keys::durable_known_hosts(&known_hosts_host_pattern(connection))?;
        }
    }
    Ok(())
}

pub(crate) fn execute_native_snippet_target(
    target: SnippetExecutionTarget,
    command: String,
) -> SnippetExecutionResult {
    if validate_ssh_host(&target.host).is_err() {
        return SnippetExecutionResult {
            target_id: target.id,
            label: target.label,
            ok: false,
            stdout: String::new(),
            stderr: String::new(),
            exit_code: None,
            failure: Some(RemoteCommandFailure::SshFailed {
                stage: SshFailureStage::Configuration,
            }),
        };
    }

    if unapproved_hosts_can_be_checked(&target.host).is_err() {
        return SnippetExecutionResult {
            target_id: target.id,
            label: target.label,
            ok: false,
            stdout: String::new(),
            stderr: String::new(),
            exit_code: None,
            failure: Some(RemoteCommandFailure::SshFailed {
                stage: SshFailureStage::HostKeyVerification,
            }),
        };
    }

    let session_label = next_native_session_id();
    let resolved_command = build_exec_command(&command, &target.host.environment);
    let output = match with_native_ssh_control_session(&target.host, &session_label, |context| {
        let timeout = Duration::from_millis(NATIVE_SNIPPET_COMMAND_TIMEOUT_MS);
        Ok(run_native_ssh_command_typed(
            context,
            &resolved_command,
            timeout,
        ))
    }) {
        Ok(Ok(output)) => output,
        Ok(Err(NativeSnippetCommandFailure::TimedOut)) => {
            return SnippetExecutionResult {
                target_id: target.id,
                label: target.label,
                ok: false,
                stdout: String::new(),
                stderr: String::new(),
                exit_code: None,
                failure: Some(RemoteCommandFailure::TimedOut {
                    timeout_seconds: NATIVE_SNIPPET_COMMAND_TIMEOUT_MS / 1000,
                }),
            };
        }
        Ok(Err(NativeSnippetCommandFailure::ExecRequest)) => {
            return SnippetExecutionResult {
                target_id: target.id,
                label: target.label,
                ok: false,
                stdout: String::new(),
                stderr: String::new(),
                exit_code: None,
                failure: Some(RemoteCommandFailure::SshFailed {
                    stage: SshFailureStage::ExecRequest,
                }),
            };
        }
        Err(_) => {
            return SnippetExecutionResult {
                target_id: target.id,
                label: target.label,
                ok: false,
                stdout: String::new(),
                stderr: String::new(),
                exit_code: None,
                // Native snippets use OpenSSH's ControlMaster rather than
                // libssh2. Pre-ready failures are therefore opaque here and
                // are assigned structurally to the control-session connect.
                failure: Some(RemoteCommandFailure::SshFailed {
                    stage: SshFailureStage::Connect,
                }),
            };
        }
    };

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    // Native snippets capture `/usr/bin/ssh` fd 2 directly. That usually
    // carries the remote command's stderr, but OpenSSH client diagnostics share
    // the same pipe when the client emits them, so the field's provenance is
    // "ssh process stderr" rather than "remote stderr only".
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let exit_code = output.status.code();

    SnippetExecutionResult {
        target_id: target.id,
        label: target.label,
        ok: output.status.success(),
        stdout,
        stderr,
        exit_code,
        failure: if output.status.success() {
            None
        } else {
            Some(RemoteCommandFailure::RemoteCommandExited { exit_code })
        },
    }
}

pub(crate) fn list_session_forwards(
    native_forwards: &NativeForwardRegistry,
    session_id: &str,
) -> ListForwardsResponse {
    ListForwardsResponse {
        forwards: list_native_forwards(native_forwards, session_id),
    }
}

// OpenSSH supports port 0 for remote listeners only. Select a local port
// through the OS before requesting its bind; ssh still reports a bind failure
// if another process claims it between releasing this listener and forwarding.
fn assign_local_forward_port(request: &mut CreateForwardPayload) -> Result<(), String> {
    if request.direction == "local" && request.local_port == 0 {
        let listener = std::net::TcpListener::bind((request.local_host.as_str(), 0))
            .map_err(|error| format!("Could not select a local-forward port: {error}"))?;
        request.local_port = listener
            .local_addr()
            .map_err(|error| format!("Could not read the local-forward port: {error}"))?
            .port();
    }
    Ok(())
}

pub(crate) fn create_native_forward(
    native_sessions: &NativeSessionRegistry,
    native_forwards: &NativeForwardRegistry,
    mut request: CreateForwardPayload,
) -> Result<PortForwardRecord, String> {
    validate_forward_payload(&request)?;
    let session = get_native_session(native_sessions, &request.session_id)
        .ok_or_else(|| "Session not found".to_string())?;
    let created_at = format_utc_timestamp(OffsetDateTime::now_utc())
        .map_err(|error| format!("Could not format the forward creation time: {error}"))?;
    let forward_id = next_native_forward_id();
    let (context, mut child, master) = open_native_ssh_control_session(&session.host, &forward_id)?;
    let forward_flag = if request.direction == "remote" {
        "-R"
    } else {
        "-L"
    };
    let forward_output = assign_local_forward_port(&mut request).and_then(|()| {
        run_native_ssh_control_command(
            &context,
            "forward",
            forward_flag,
            &build_forward_spec(&request),
        )
    });

    let assigned_remote_port = match forward_output {
        Ok(output) => {
            if request.direction == "remote" && request.remote_port == 0 {
                // A dynamically-assigned remote port that fails to parse means
                // we cannot report the working forward's real port; surface it
                // as an error rather than misreporting port 0.
                match output.trim().parse::<u16>() {
                    Ok(port) if port != 0 => port,
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        drop(master);
                        let _ = fs::remove_dir_all(&context.session_dir);
                        return Err(format!(
                            "Could not parse the assigned remote-forward port from ssh output: {}",
                            output.trim()
                        ));
                    }
                }
            } else {
                request.remote_port
            }
        }
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            drop(master);
            let _ = fs::remove_dir_all(&context.session_dir);
            return Err(error);
        }
    };

    let record = PortForwardRecord {
        created_at,
        direction: request.direction.clone(),
        id: forward_id.clone(),
        local_host: request.local_host.clone(),
        local_port: request.local_port,
        remote_host: request.remote_host.clone(),
        remote_port: assigned_remote_port,
        session_id: request.session_id.clone(),
    };
    let killer = Arc::new(Mutex::new(child.clone_killer()));
    let registry = native_forwards.clone();
    let forward_id_for_thread = forward_id.clone();
    let session_dir = context.session_dir.clone();

    thread::spawn(move || {
        let _ = child.wait();
        drop(master);
        let _ = remove_native_forward(&registry, &forward_id_for_thread);
        let _ = fs::remove_dir_all(&session_dir);
    });

    insert_native_forward(
        native_forwards,
        &forward_id,
        NativeForwardHandle {
            killer,
            record: record.clone(),
        },
    );

    // Opening the forward's connection can take seconds. If the session
    // closed meanwhile, its cleanup ran before this forward was registered
    // and could not close it, so it would outlive the session, unlisted,
    // until the app quit.
    if discard_forward_if_session_closed(
        native_sessions,
        native_forwards,
        &request.session_id,
        &forward_id,
    ) {
        return Err("The session closed while the port forward was starting.".to_string());
    }

    Ok(record)
}

/// Close and remove a just-registered forward whose session is gone. Session
/// teardown removes the session before closing its forwards, so together with
/// this check every forward is closed by one side or the other.
pub(crate) fn discard_forward_if_session_closed(
    native_sessions: &NativeSessionRegistry,
    native_forwards: &NativeForwardRegistry,
    session_id: &str,
    forward_id: &str,
) -> bool {
    if get_native_session(native_sessions, session_id).is_some() {
        return false;
    }
    if let Some(handle) = remove_native_forward(native_forwards, forward_id) {
        close_native_forward_handle(handle);
    }
    true
}

pub(crate) fn delete_native_forward(
    native_forwards: &NativeForwardRegistry,
    forward_id: &str,
) -> BackendBooleanResponse {
    if let Some(handle) = remove_native_forward(native_forwards, forward_id) {
        close_native_forward_handle(handle);
    }

    BackendBooleanResponse {
        ok: true,
        pending: None,
    }
}

/// Run `worker` over `items` on at most `max_concurrency` OS threads and return
/// the results in the original item order. This replaces the previous
/// thread-per-item fan-out so a large fleet can no longer exhaust fds/processes
/// (#173). `worker` must not panic: callers wrap panicky work and return a value
/// that represents the failure (see `execute_native_snippet_request`).
fn run_bounded<T, R>(
    items: Vec<T>,
    max_concurrency: usize,
    worker: Arc<dyn Fn(T) -> R + Send + Sync>,
) -> Vec<R>
where
    T: Send + 'static,
    R: Send + 'static,
{
    use std::sync::mpsc;

    let total = items.len();
    if total == 0 {
        return Vec::new();
    }
    let concurrency = max_concurrency.max(1).min(total);

    let (task_tx, task_rx) = mpsc::channel::<(usize, T)>();
    let task_rx = Arc::new(Mutex::new(task_rx));
    let (result_tx, result_rx) = mpsc::channel::<(usize, R)>();

    let mut handles = Vec::with_capacity(concurrency);
    for _ in 0..concurrency {
        let task_rx = Arc::clone(&task_rx);
        let result_tx = result_tx.clone();
        let worker = Arc::clone(&worker);
        handles.push(thread::spawn(move || loop {
            // Release the queue lock before running the (slow) worker so the
            // other threads keep pulling — the lock only guards `recv`.
            let next = {
                let guard = task_rx.lock().expect("task queue mutex poisoned");
                guard.recv()
            };
            match next {
                Ok((index, item)) => {
                    let _ = result_tx.send((index, worker(item)));
                }
                Err(_) => break,
            }
        }));
    }

    for (index, item) in items.into_iter().enumerate() {
        let _ = task_tx.send((index, item));
    }
    drop(task_tx);
    drop(result_tx);

    let mut slots: Vec<Option<R>> = (0..total).map(|_| None).collect();
    for (index, result) in result_rx {
        slots[index] = Some(result);
    }
    for handle in handles {
        let _ = handle.join();
    }

    slots
        .into_iter()
        .map(|slot| slot.expect("every task produced a result"))
        .collect()
}

pub(crate) fn execute_native_snippet_request(
    request: SnippetExecutionRequest,
) -> Result<SnippetExecutionResponse, String> {
    let command = request.command.trim().to_string();
    if command.is_empty() {
        return Err("Snippet command is required".to_string());
    }

    if request.targets.is_empty() {
        return Err("At least one target host is required".to_string());
    }

    let command = Arc::new(command);
    let worker: Arc<dyn Fn(SnippetExecutionTarget) -> SnippetExecutionResult + Send + Sync> = {
        let command = Arc::clone(&command);
        Arc::new(move |target: SnippetExecutionTarget| {
            let target_id = target.id.clone();
            let label = target.label.clone();
            let next_command = (*command).clone();
            // A panic in one target must not poison the shared worker thread or
            // drop that target's result slot — turn it into a failed result.
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
                execute_native_snippet_target(target, next_command)
            }))
            .unwrap_or_else(|_| SnippetExecutionResult {
                target_id,
                label,
                ok: false,
                stdout: String::new(),
                stderr: String::new(),
                exit_code: None,
                failure: Some(RemoteCommandFailure::WorkerFailed),
            })
        })
    };

    let results = run_bounded(request.targets, NATIVE_SNIPPET_MAX_CONCURRENCY, worker);
    Ok(SnippetExecutionResponse { results })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn forward_request(direction: &str, local_port: u16, remote_port: u16) -> CreateForwardPayload {
        CreateForwardPayload {
            direction: direction.to_string(),
            local_host: "127.0.0.1".to_string(),
            remote_host: "127.0.0.1".to_string(),
            local_port,
            remote_port,
            session_id: "test-session".to_string(),
        }
    }

    #[test]
    fn forward_zero_is_allowed_only_on_the_listener() {
        assert!(validate_forward_payload(&forward_request("local", 0, 65535)).is_ok());
        assert!(validate_forward_payload(&forward_request("remote", 65535, 0)).is_ok());
        assert_eq!(
            validate_forward_payload(&forward_request("local", 1, 0)),
            Err("Remote destination port must be 1-65535".to_string())
        );
        assert_eq!(
            validate_forward_payload(&forward_request("remote", 0, 1)),
            Err("Local destination port must be 1-65535".to_string())
        );
    }

    #[test]
    fn automatic_local_forward_port_is_reported_in_the_spec() {
        let mut request = forward_request("local", 0, 443);
        assign_local_forward_port(&mut request).unwrap();
        assert_ne!(request.local_port, 0);
        assert_eq!(
            build_forward_spec(&request),
            format!("127.0.0.1:{}:127.0.0.1:443", request.local_port)
        );
        let mut remote = forward_request("remote", 443, 0);
        assign_local_forward_port(&mut remote).unwrap();
        assert_eq!(remote.remote_port, 0);
    }

    #[test]
    fn the_link_probe_waits_far_less_than_a_snippet() {
        // A listing resolves its links one after another, so a probe that
        // waited as long as an interactive snippet would hold the listing for
        // a minute per link. The two timeouts are compared as the durations
        // the code builds, not as the constants, so the check is about the
        // behaviour rather than a fact the compiler already knows.
        let probe_timeout = Duration::from_millis(NATIVE_LINK_TARGET_TIMEOUT_MS);
        let snippet_timeout = Duration::from_millis(NATIVE_SNIPPET_COMMAND_TIMEOUT_MS);
        assert!(probe_timeout < snippet_timeout);
        assert!(probe_timeout <= Duration::from_millis(10_000));
    }

    #[test]
    fn sftp_listing_preserves_filename_whitespace() {
        for name in [
            "two  spaces.txt",
            " leading.txt",
            "trailing.txt  ",
            "  ",
            "file -> name",
            "unicode  café.txt",
        ] {
            let output = format!("-rw-r--r-- 1 test test 12 Jan 1 12:00 {name}\n");
            let entries = parse_sftp_directory_listing("/files", &output);
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0].name, name);
            assert_eq!(entries[0].path, format!("/files/{name}"));
        }
        let entries = parse_sftp_directory_listing(
            "/files",
            "lrwxr-xr-x 1 test test 12 Jan 1 2026 link  name -> target  name\n",
        );
        assert_eq!(entries[0].name, "link  name");
    }

    #[test]
    fn sftp_listing_marks_links_as_links() {
        let output = "lrwxr-xr-x 1 test test 12 Jan 1 2026 link -> target\n";
        let entries = parse_sftp_directory_listing("/files", output);
        assert_eq!(entries.len(), 1);
        assert!(entries[0].linked);
        assert_eq!(entries[0].kind, "file");
    }

    #[test]
    fn sftp_command_failure_reads_the_text_sftp_prints() {
        // Success: nothing printed (with -q), or an ls listing.
        for command in [
            "mkdir /x",
            "rename /a /b",
            "rm /a",
            "rmdir /d",
            "put /l /r",
            "get /r /l",
        ] {
            assert_eq!(sftp_command_failure(command, "\n"), None, "{command}");
        }
        assert_eq!(
            sftp_command_failure("ls -la /d", "drwxr-xr-x    ? u g 64 Nov 14 21:49 /d/.\n"),
            None
        );
        // Failure: the lines OpenSSH's sftp prints.
        for (command, output) in [
            ("mkdir /x", "remote mkdir \"/x\": Failure"),
            (
                "rename /a /b",
                "remote rename \"/a\" to \"/b\": No such file or directory",
            ),
            ("rm /a", "remote delete /a: No such file or directory"),
            ("rmdir /d", "remote rmdir \"/d\": Failure"),
            ("put /l /r", "dest open \"/r\": Permission denied"),
            ("get /r /l", "File \"/r\" not found."),
            ("ls -la /x", "Can't ls: \"/x\" not found"),
        ] {
            assert_eq!(
                sftp_command_failure(command, &format!("{output}\n")).as_deref(),
                Some(output),
                "{command}"
            );
        }
    }

    #[test]
    fn sftp_timeout_message_names_the_transfer_and_its_limit() {
        assert_eq!(
            sftp_timeout_message("put /l /r", Duration::from_secs(222)),
            "The upload did not finish within 4 minutes, so it was stopped."
        );
        assert_eq!(
            sftp_timeout_message("get /r /l", Duration::from_secs(1800)),
            "The download did not finish within 30 minutes, so it was stopped."
        );
        assert_eq!(
            sftp_timeout_message("ls -la /d", Duration::from_secs(15)),
            "Timed out while waiting for the sftp prompt"
        );
    }

    #[test]
    fn sftp_transfers_get_longer_time_limits_than_other_commands() {
        let control = Duration::from_millis(NATIVE_SSH_CONTROL_READY_TIMEOUT_MS);
        assert_eq!(sftp_command_timeout(""), control);
        assert_eq!(sftp_command_timeout("ls -la /d"), control);
        assert_eq!(sftp_command_timeout("mkdir /d"), control);
        assert_eq!(sftp_command_timeout("put /l /r"), Duration::from_secs(222));
        assert_eq!(sftp_command_timeout("get /r /l"), Duration::from_secs(1800));
    }

    #[test]
    fn drain_after_exit_keeps_the_last_output_and_drops_the_pty_close_error() {
        let (sender, receiver) = std::sync::mpsc::channel();
        sender
            .send(JumpSessionEvent::Output(
                b"ops@db: Permission denied ".to_vec(),
            ))
            .unwrap();
        sender
            .send(JumpSessionEvent::Output(b"(publickey).\r\n".to_vec()))
            .unwrap();
        sender
            .send(JumpSessionEvent::Error("Input/output error".to_string()))
            .unwrap();
        let mut decoder = crate::Utf8StreamDecoder::default();
        let mut captured = String::new();
        drain_exited_process_output(
            &receiver,
            &mut decoder,
            &mut captured,
            Duration::from_secs(5),
        );
        assert_eq!(captured, "ops@db: Permission denied (publickey).\r\n");
    }

    #[test]
    fn drain_after_exit_is_bounded_when_the_reader_never_ends() {
        let (_sender, receiver) = std::sync::mpsc::channel::<JumpSessionEvent>();
        let mut decoder = crate::Utf8StreamDecoder::default();
        let mut captured = String::new();
        let started = Instant::now();
        drain_exited_process_output(
            &receiver,
            &mut decoder,
            &mut captured,
            Duration::from_millis(100),
        );
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(captured.is_empty());
    }
    #[cfg(unix)]
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::{
        process,
        time::{SystemTime, UNIX_EPOCH},
    };

    #[test]
    fn sftp_refuses_control_characters_before_starting_a_client() {
        let host = test_host(Path::new("/unused-fixture-key"), "");
        let context = NativeSshControlContext {
            config_path: PathBuf::from("/unused-fixture-config"),
            session_dir: PathBuf::from("/unused-fixture-directory"),
            target_alias: "unused-fixture".to_string(),
        };
        for control in [
            '\n', '\r', '\0', '\t', '\u{3}', '\u{15}', '\u{1b}', '\u{7f}', '\u{9b}',
        ] {
            let path = format!("/remote/file{control}!printf fixture");
            for verb in ["ls -la", "mkdir", "rm", "rmdir", "get", "put", "rename"] {
                let commands = vec![format!("@{verb} {}", escape_sftp_argument(&path))];
                assert_eq!(
                    run_sftp_batch_commands(&host, &context, &commands).unwrap_err(),
                    "SFTP paths cannot contain control characters"
                );
            }
        }
        assert!(validate_sftp_batch_commands(&[
            format!(
                "@get {} {}",
                escape_sftp_argument("/remote/a file-雪"),
                escape_sftp_argument("/local/a file")
            ),
            format!(
                "@rename {} {}",
                escape_sftp_argument("/remote/old"),
                escape_sftp_argument("/remote/new")
            ),
        ])
        .is_ok());
    }

    /// Run `/bin/sh -c <script>` and return trimmed-free stdout verbatim.
    fn sh_stdout(script: &str) -> String {
        let output = Command::new("/bin/sh")
            .arg("-c")
            .arg(script)
            .output()
            .expect("sh should execute");
        assert!(
            output.status.success(),
            "sh exited non-zero for script {script:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).expect("stdout should be utf8")
    }

    #[test]
    fn shell_single_quote_wraps_and_escapes_embedded_quote() {
        // POSIX form: a single quote becomes '\'' (close, escaped quote, reopen).
        assert_eq!(shell_single_quote("abc"), "'abc'");
        assert_eq!(shell_single_quote("a'b"), "'a'\\''b'");
        assert_eq!(shell_single_quote(""), "''");
    }

    #[test]
    fn shell_single_quote_round_trips_hostile_values_through_sh() {
        // Every value must reach the shell as a single, literal word — no
        // corruption on ordinary quotes and no breakout on metacharacters.
        // This mirrors run_native_ssh_command's `sh -lc <quoted>` and
        // build_environment_export_prefix's `export k=<quoted>`.
        for value in [
            "it's done",
            "awk '{print $1}'",
            "plain",
            "x'; id #",
            "`id`",
            "$(id)",
            "a\"b",
            "line1\nline2",
            "semi;colon && echo pwned",
        ] {
            let script = format!("printf '%s' {}", shell_single_quote(value));
            assert_eq!(
                sh_stdout(&script),
                value,
                "value {value:?} was corrupted or broke out of quoting"
            );
        }
    }

    #[test]
    fn build_environment_export_prefix_quotes_injection_values() {
        let mut env = HashMap::new();
        env.insert("TOKEN".to_string(), "x'; id #".to_string());
        let prefix = build_environment_export_prefix(&Some(env));
        // The export line, when evaluated, must set TOKEN to the literal value
        // rather than executing the injected `id`.
        let script = format!("{prefix}; printf '%s' \"$TOKEN\"");
        assert_eq!(sh_stdout(&script), "x'; id #");
    }

    /// #274: the counter is what makes this unique, not the clock.
    ///
    /// This used to be label + pid + nanos. The pid is shared by every test in
    /// the binary, so uniqueness rested entirely on the timestamp — and macOS's
    /// clock is coarse enough that two tests starting together read the SAME
    /// nanos. Same label then meant the same directory, and write_private_file
    /// opens with create_new, so the loser died with "File exists". It failed
    /// about 1 run in 10, which is worse than failing every time.
    static TEST_ROOT_SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

    fn test_suffix(label: &str) -> String {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be after unix epoch")
            .as_nanos();
        let seq = TEST_ROOT_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        format!("{label}-{}-{nanos}-{seq}", process::id())
    }

    fn test_root(label: &str) -> PathBuf {
        let root = native_ssh_session_root()
            .expect("native SSH session root should be available")
            .join(format!(
                "terminal-workspace-native-test-{}",
                test_suffix(label)
            ));
        fs::create_dir_all(&root).expect("test root should be created");
        root
    }

    /// #319: the generated key must be encrypted with the requested passphrase
    /// even though the passphrase never appears on ssh-keygen's argv. Proven by
    /// asking ssh-keygen for the public key: the right passphrase succeeds, a
    /// wrong one is refused. (The `-P` here is a test literal, not a secret.)
    #[test]
    fn generated_key_is_encrypted_with_passphrase_supplied_via_askpass() {
        let root = test_root("keygen-askpass");
        let key_path = root.join("id_ed25519");
        let passphrase = "askpass-fixture-passphrase";
        generate_key_pair(&GenerateKeyRequest {
            comment: "terminal-workspace-askpass-test".to_string(),
            passphrase: passphrase.to_string(),
            path: key_path.to_string_lossy().into_owned(),
            key_type: "ed25519".to_string(),
        })
        .expect("key generation with a passphrase should succeed");

        let with_right = Command::new("/usr/bin/ssh-keygen")
            .args(["-y", "-P", passphrase, "-f", &key_path.to_string_lossy()])
            .output()
            .expect("ssh-keygen should run");
        assert!(
            with_right.status.success(),
            "the requested passphrase must unlock the key: {}",
            String::from_utf8_lossy(&with_right.stderr)
        );
        let with_wrong = Command::new("/usr/bin/ssh-keygen")
            .args([
                "-y",
                "-P",
                "not-the-passphrase",
                "-f",
                &key_path.to_string_lossy(),
            ])
            .output()
            .expect("ssh-keygen should run");
        assert!(
            !with_wrong.status.success(),
            "a wrong passphrase must be refused, so the key really is encrypted"
        );

        // Scrubbing of the staging itself is proven by
        // staged_askpass_is_scrubbed_on_drop_and_on_panic; generate_key_pair
        // holds the StagedAskpass in scope, so Drop runs on every path. (A
        // global scan of the shared temp root for leftovers raced with
        // concurrent test binaries staging their own askpass and was flaky.)
        let _ = fs::remove_dir_all(&root);
    }

    /// #319: the staging is cleaned up on every path, including an unwind.
    #[test]
    fn staged_askpass_is_scrubbed_on_drop_and_on_panic() {
        let staged = StagedAskpass::stage("keygen-drop-probe", "probe").expect("stage");
        let (dir, pass) = (staged.session_dir.clone(), staged.pass_path.clone());
        assert!(pass.exists());
        drop(staged);
        assert!(!pass.exists(), "passphrase file must be unlinked on drop");
        assert!(!dir.exists(), "session dir must be removed on drop");

        let staged = StagedAskpass::stage("keygen-panic-probe", "probe").expect("stage");
        let (dir, pass) = (staged.session_dir.clone(), staged.pass_path.clone());
        let unwound = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _hold = staged;
            panic!("simulated failure while ssh-keygen runs");
        }));
        assert!(unwound.is_err());
        assert!(!pass.exists(), "passphrase file must be unlinked on unwind");
        assert!(!dir.exists(), "session dir must be removed on unwind");
    }

    /// #274: uniqueness must come from the counter, not the clock.
    ///
    /// Asserting on a repeated label in a tight loop is the point: any run fast
    /// enough to read the same nanos twice is exactly the case that used to
    /// collide, and write_private_file's create_new turned that into a
    /// "File exists" failure about 1 run in 10.
    #[test]
    fn test_roots_are_unique_even_for_a_repeated_label() {
        let mut seen = std::collections::HashSet::new();
        for _ in 0..1000 {
            assert!(
                seen.insert(test_suffix("same-label")),
                "test_suffix must never repeat for the same label"
            );
        }
    }

    #[test]
    fn parse_ssh_keygen_summary_rejects_non_numeric_bits() {
        // A non-numeric bit length must error rather than silently become 0.
        let bad = "notanumber SHA256:abcdef testkey (ED25519)";
        assert!(parse_ssh_keygen_summary(bad, "/tmp/key", "~/.ssh/key").is_err());
    }

    #[test]
    fn parse_ssh_keygen_summary_parses_valid_bits() {
        let good = "256 SHA256:abcdef testkey (ED25519)";
        let meta =
            parse_ssh_keygen_summary(good, "/tmp/key", "~/.ssh/key").expect("valid summary parses");
        assert_eq!(meta.bits, 256);
    }

    #[test]
    #[cfg(unix)]
    fn key_path_rejections_keep_expanded_and_canonical_paths_private() {
        let root = test_root("key-path-rejections");
        let allowed_root = root.join("allowed");
        fs::create_dir(&allowed_root).expect("allowed root should be created");
        let requested_path = "~/.ssh/requested-key";

        // This simulates the already-expanded path handed to the validator.
        // Its sentinel must be present before serialization, or the assertion
        // below could pass without proving that expansion output was removed.
        let expanded_sentinel = "EXPANDED_KEY_PATH_SENTINEL";
        let expanded_path = root.join(expanded_sentinel).join("missing-key");
        assert!(expanded_path.to_string_lossy().contains(expanded_sentinel));
        let expanded_failure = validate_user_owned_key_path_against_roots(
            &expanded_path,
            requested_path,
            std::slice::from_ref(&allowed_root),
        )
        .expect_err("expanded path outside the allowlist must be rejected");
        let expanded_serialized =
            serde_json::to_string(&expanded_failure).expect("failure must serialize");
        assert!(expanded_serialized.contains(requested_path));
        assert!(!expanded_serialized.contains(expanded_sentinel));

        // The visible path is inside the allowlist, but its symlink target is
        // not. Prove canonicalization reaches the sentinel-bearing target,
        // then prove the rejection still contains only the caller's spelling.
        let canonical_sentinel = "CANONICAL_KEY_PATH_SENTINEL";
        let canonical_target_root = root.join(canonical_sentinel);
        fs::create_dir(&canonical_target_root).expect("canonical target root should be created");
        let canonical_target = canonical_target_root.join("private-key");
        fs::write(&canonical_target, "not a private key")
            .expect("canonical target should be created");
        let visible_path = allowed_root.join("visible-key");
        symlink(&canonical_target, &visible_path).expect("validator symlink should be created");
        let canonical_path =
            fs::canonicalize(&visible_path).expect("validator symlink should canonicalize");
        assert!(canonical_path
            .to_string_lossy()
            .contains(canonical_sentinel));
        let canonical_failure = validate_user_owned_key_path_against_roots(
            &visible_path,
            requested_path,
            std::slice::from_ref(&allowed_root),
        )
        .expect_err("symlink escaping the allowlist must be rejected");
        let canonical_serialized =
            serde_json::to_string(&canonical_failure).expect("failure must serialize");
        assert!(canonical_serialized.contains(requested_path));
        assert!(!canonical_serialized.contains(canonical_sentinel));

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn ssh_keygen_failure_does_not_relay_output_or_the_resolved_path() {
        assert!(
            ssh_keygen_available(),
            "the native key-command regression test requires /usr/bin/ssh-keygen"
        );

        let root = test_root("keygen-relay");
        let relay_sentinel = "SSH_KEYGEN_RELAY_SENTINEL";
        let hidden_root = root.join(relay_sentinel);
        fs::create_dir(&hidden_root).expect("hidden key root should be created");
        let resolved_path = hidden_root.join("invalid-key");
        fs::write(&resolved_path, "not a private key").expect("invalid key should be created");

        // Verify the fixture gets past metadata and reaches a real ssh-keygen
        // failure whose output contains the hidden resolved path. Without both
        // checks, the sanitization assertion could pass through an earlier arm.
        fs::metadata(&resolved_path).expect("invalid key must exist before inspection");
        let raw_output = Command::new("/usr/bin/ssh-keygen")
            .args(["-lf", &resolved_path.to_string_lossy()])
            .output()
            .expect("ssh-keygen should start");
        assert!(!raw_output.status.success());
        let raw_diagnostic = format!(
            "{}{}",
            String::from_utf8_lossy(&raw_output.stderr),
            String::from_utf8_lossy(&raw_output.stdout)
        );
        assert!(
            raw_diagnostic.contains(relay_sentinel),
            "fixture must prove ssh-keygen would relay the resolved path: {raw_diagnostic}"
        );

        let requested_path = "~/.ssh/invalid-key";
        let failure = match inspect_private_key_at(&resolved_path, requested_path) {
            Ok(_) => panic!("invalid key must fail inspection"),
            Err(failure) => failure,
        };
        assert_eq!(
            failure,
            KeyCommandFailure::SshKeygenFailed {
                operation: KeyCommandOperation::Inspect,
                path: requested_path.to_string(),
            }
        );
        let serialized = serde_json::to_string(&failure).expect("failure must serialize");
        assert!(serialized.contains(requested_path));
        assert!(!serialized.contains(relay_sentinel));

        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn write_private_file_refuses_existing_path() {
        // The O_EXCL (create_new) guarantee import_private_key_from_body now
        // relies on: a second write to the same path must fail, not overwrite.
        let root = test_root("write-private");
        let path = root.join("key");
        write_private_file(&path, b"first", 0o600).expect("first write should succeed");
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600,
            "file should be created 0600"
        );
        assert!(
            write_private_file(&path, b"second", 0o600).is_err(),
            "writing over an existing path must fail"
        );
        assert_eq!(
            fs::read(&path).unwrap(),
            b"first",
            "original content preserved"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn scrub_passphrase_file_zeroes_and_removes() {
        let root = test_root("scrub");
        let path = root.join("passphrase");
        fs::write(&path, b"super-secret").unwrap();
        scrub_passphrase_file(&path, "super-secret".len());
        assert!(
            !path.exists(),
            "passphrase file must be removed after scrub"
        );
        let _ = fs::remove_dir_all(&root);
    }

    fn ssh_keygen_available() -> bool {
        PathBuf::from("/usr/bin/ssh-keygen").exists()
    }

    fn generate_test_key(path: &Path, passphrase: &str) {
        if !ssh_keygen_available() {
            eprintln!("skipping ssh-keygen-dependent assertion: /usr/bin/ssh-keygen missing");
            return;
        }

        let output = Command::new("/usr/bin/ssh-keygen")
            .args([
                "-q",
                "-t",
                "ed25519",
                "-C",
                "terminal-workspace-native-test",
                "-N",
                passphrase,
                "-f",
                &path.to_string_lossy(),
            ])
            .output()
            .expect("ssh-keygen should run");
        assert!(
            output.status.success(),
            "ssh-keygen failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn sshd_available() -> bool {
        PathBuf::from("/usr/sbin/sshd").exists()
    }

    fn reserve_port() -> Result<u16, std::io::Error> {
        std::net::TcpListener::bind(("127.0.0.1", 0))
            .and_then(|listener| listener.local_addr().map(|address| address.port()))
    }

    fn wait_for_fixture(label: &str, mut ready: impl FnMut() -> bool) {
        let timeout = Duration::from_secs(15);
        let poll_interval = Duration::from_millis(50);
        let started = Instant::now();
        loop {
            if ready() {
                return;
            }
            assert!(
                started.elapsed() < timeout,
                "{label} did not become ready within {:?}",
                timeout
            );
            thread::sleep(poll_interval);
        }
    }

    fn parse_public_key(path: &Path) -> (String, String) {
        let contents = fs::read_to_string(path).expect("public key should be readable");
        let mut parts = contents.split_whitespace();
        let algorithm = parts
            .next()
            .expect("public key should include an algorithm")
            .to_string();
        let public_key = parts
            .next()
            .expect("public key should include a key blob")
            .to_string();
        (algorithm, public_key)
    }

    fn generate_fixture_keypair(path: &Path, passphrase: Option<&str>) {
        let output = Command::new("/usr/bin/ssh-keygen")
            .args([
                "-q",
                "-t",
                "ed25519",
                "-C",
                "terminal-workspace-native-stderr-fixture",
                "-N",
                passphrase.unwrap_or(""),
                "-f",
                &path.to_string_lossy(),
            ])
            .output()
            .expect("ssh-keygen should run");
        assert!(
            output.status.success(),
            "ssh-keygen failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn spawn_stderr_fixture_sshd(
        root: &Path,
        port: u16,
        username: &str,
        authorized_keys: &Path,
        host_key: &Path,
    ) -> process::Child {
        let config_path = root.join("sshd_config");
        let log_path = root.join("sshd.log");
        fs::write(
            &config_path,
            format!(
                "Port {port}\n\
ListenAddress 127.0.0.1\n\
HostKey {}\n\
PidFile {}\n\
AuthorizedKeysFile {}\n\
PasswordAuthentication no\n\
KbdInteractiveAuthentication no\n\
ChallengeResponseAuthentication no\n\
UsePAM no\n\
PubkeyAuthentication yes\n\
PermitRootLogin no\n\
AllowUsers {username}\n\
StrictModes no\n\
PrintMotd no\n\
PermitTTY yes\n\
UseDNS no\n\
LogLevel VERBOSE\n",
                host_key.to_string_lossy(),
                root.join("sshd.pid").to_string_lossy(),
                authorized_keys.to_string_lossy()
            ),
        )
        .expect("sshd config should be written");

        let mut sshd = Command::new("/usr/sbin/sshd")
            .arg("-D")
            .arg("-f")
            .arg(&config_path)
            .arg("-E")
            .arg(&log_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("sshd should spawn");

        wait_for_fixture("fixture sshd", || {
            if sshd
                .try_wait()
                .expect("sshd status should be readable")
                .is_some()
            {
                let log_output = fs::read_to_string(&log_path).unwrap_or_default();
                panic!("fixture sshd exited early: {log_output}");
            }

            fs::read_to_string(&log_path)
                .map(|output| {
                    output.contains(&format!("Server listening on 127.0.0.1 port {port}"))
                })
                .unwrap_or(false)
        });

        sshd
    }

    fn test_host(private_key_path: &Path, passphrase: &str) -> BackendHostConnection {
        BackendHostConnection {
            agent_forwarding: false,
            auth_method: "privateKey".to_string(),
            environment: None,
            host_key_policy: None,
            hostname: "host.internal".to_string(),
            jump_host: None,
            known_host_algorithm: Some("ssh-ed25519".to_string()),
            known_host_public_key: Some("AAAATEST".to_string()),
            password: String::new(),
            passphrase: passphrase.to_string(),
            port: 22,
            private_key_path: private_key_path.to_string_lossy().into_owned(),
            protocol: "ssh".to_string(),
            sandbox_conversation: None,
            sftp_root: None,
            username: "deploy".to_string(),
        }
    }

    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "requires an unsandboxed localhost sshd runtime"]
    fn localhost_ssh_transport_fixture_native_snippet_stderr_can_mix_remote_and_client_output() {
        assert!(sshd_available(), "fixture requires /usr/sbin/sshd");
        assert!(
            ssh_keygen_available(),
            "fixture requires /usr/bin/ssh-keygen"
        );

        let root = test_root("native-stderr-fixture");
        let client_key_path = root.join("client_key");
        let host_key_path = root.join("ssh_host_ed25519_key");
        let authorized_keys_path = root.join("authorized_keys");
        let username = std::env::var("USER").expect("USER should be set for localhost sshd");
        let port = match reserve_port() {
            Ok(port) => port,
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                eprintln!("skipping localhost stderr fixture in this sandbox: {error}");
                let _ = fs::remove_dir_all(&root);
                return;
            }
            Err(error) => panic!("fixture port should bind: {error}"),
        };
        let remote_stderr_marker = "REMOTE_STDERR_PROBE_299";

        generate_fixture_keypair(&client_key_path, Some(""));
        generate_fixture_keypair(&host_key_path, Some(""));
        fs::write(
            &authorized_keys_path,
            fs::read_to_string(format!("{}.pub", client_key_path.to_string_lossy()))
                .expect("client public key should be readable"),
        )
        .expect("authorized_keys should be written");
        let (known_host_algorithm, known_host_public_key) = parse_public_key(&PathBuf::from(
            format!("{}.pub", host_key_path.to_string_lossy()),
        ));

        let mut sshd = spawn_stderr_fixture_sshd(
            &root,
            port,
            &username,
            &authorized_keys_path,
            &host_key_path,
        );
        let host = BackendHostConnection {
            agent_forwarding: false,
            auth_method: "privateKey".to_string(),
            environment: None,
            host_key_policy: None,
            hostname: "127.0.0.1".to_string(),
            jump_host: None,
            known_host_algorithm: Some(known_host_algorithm),
            known_host_public_key: Some(known_host_public_key),
            password: String::new(),
            passphrase: String::new(),
            port: u32::from(port),
            private_key_path: client_key_path.to_string_lossy().into_owned(),
            protocol: "ssh".to_string(),
            sandbox_conversation: None,
            sftp_root: None,
            username,
        };

        let session_result =
            with_native_ssh_control_session(&host, &next_native_session_id(), |context| {
                let mut ssh = Command::new("/usr/bin/ssh");
                ssh.arg("-v")
                    .arg("-F")
                    .arg(&context.config_path)
                    .arg("-o")
                    .arg("RequestTTY=no")
                    .arg(&context.target_alias)
                    .arg(format!(
                        "sh -lc {}",
                        shell_single_quote(&format!("printf '%s\\n' '{remote_stderr_marker}' >&2"))
                    ));
                match run_command_with_timeout(
                    ssh,
                    Duration::from_millis(NATIVE_SNIPPET_COMMAND_TIMEOUT_MS),
                ) {
                    Ok(TimedCommand::Completed(output)) => Ok(output),
                    Ok(TimedCommand::TimedOut) => Err("fixture ssh command timed out".to_string()),
                    Err(error) => Err(error),
                }
            });

        let _ = sshd.kill();
        let _ = sshd.wait();
        let _ = fs::remove_dir_all(&root);

        let output = session_result.expect("fixture ssh command should succeed");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains(remote_stderr_marker),
            "captured stderr must contain the remote command's stderr: {stderr}"
        );
        assert!(
            stderr.contains("debug1:")
                || stderr.contains("mux_client_")
                || stderr.contains("Authenticated to "),
            "captured stderr must also contain an OpenSSH client diagnostic: {stderr}"
        );
    }

    #[test]
    fn native_snippet_host_rejection_is_typed_without_validation_prose() {
        let sentinel = "TS_NATIVE_SNIPPET_VALIDATION_PROBE";
        let mut host = test_host(Path::new("/nonexistent/id_ed25519"), "");
        host.hostname = format!("host.internal\n  ProxyCommand {sentinel}");
        let result = execute_native_snippet_target(
            SnippetExecutionTarget {
                host,
                id: "target-1".to_string(),
                label: "Build host".to_string(),
            },
            "uptime".to_string(),
        );

        assert_eq!(
            result.failure.as_ref(),
            Some(&RemoteCommandFailure::SshFailed {
                stage: SshFailureStage::Configuration,
            })
        );
        let serialized = serde_json::to_string(&result).expect("result must serialize");
        assert!(!serialized.contains(sentinel));
    }

    #[test]
    #[cfg(unix)]
    fn native_ssh_config_sets_connect_and_keepalive_timeouts() {
        let session_dir = create_native_ssh_session_dir("native-connect-timeout")
            .expect("session dir should be created");
        let mut host = test_host(Path::new("/nonexistent/id_ed25519"), "");
        // password auth avoids staging an identity file for a missing key.
        host.auth_method = "password".to_string();
        let known_hosts_path = session_dir.join("known_hosts");
        let (config_path, _) =
            build_native_ssh_config(&host, &session_dir, &known_hosts_path, None)
                .expect("ssh config should be generated");
        let config = fs::read_to_string(&config_path).expect("config should be readable");

        assert!(
            config.contains("ConnectTimeout 15"),
            "generated config is missing ConnectTimeout:\n{config}"
        );
        assert!(config.contains("ServerAliveInterval 15"));

        let _ = fs::remove_dir_all(session_dir);
    }

    #[test]
    #[cfg(unix)]
    fn run_command_with_timeout_kills_a_hung_child() {
        let mut command = Command::new("/bin/sh");
        command.arg("-c").arg("sleep 30");
        let started = Instant::now();
        let outcome = run_command_with_timeout(command, Duration::from_millis(200))
            .expect("spawning sleep should succeed");

        assert!(matches!(outcome, TimedCommand::TimedOut));
        // The watchdog must return promptly rather than waiting out the child.
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "run_command_with_timeout blocked past its deadline"
        );
    }

    #[test]
    #[cfg(unix)]
    fn run_command_with_timeout_captures_a_fast_command() {
        let mut command = Command::new("/bin/sh");
        command.arg("-c").arg("printf hello");
        let outcome = run_command_with_timeout(command, Duration::from_secs(10))
            .expect("spawning printf should succeed");

        match outcome {
            TimedCommand::Completed(output) => {
                assert!(output.status.success());
                assert_eq!(String::from_utf8_lossy(&output.stdout), "hello");
            }
            TimedCommand::TimedOut => panic!("a fast command must not time out"),
        }
    }

    #[test]
    fn run_bounded_preserves_order_and_caps_concurrency() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let inflight = Arc::new(AtomicUsize::new(0));
        let max_seen = Arc::new(AtomicUsize::new(0));
        let inflight_worker = Arc::clone(&inflight);
        let max_seen_worker = Arc::clone(&max_seen);
        let worker: Arc<dyn Fn(usize) -> usize + Send + Sync> = Arc::new(move |value: usize| {
            let current = inflight_worker.fetch_add(1, Ordering::SeqCst) + 1;
            max_seen_worker.fetch_max(current, Ordering::SeqCst);
            thread::sleep(Duration::from_millis(20));
            inflight_worker.fetch_sub(1, Ordering::SeqCst);
            value * 2
        });

        let results = run_bounded((0..12).collect(), 3, worker);

        assert_eq!(results, (0..12).map(|value| value * 2).collect::<Vec<_>>());
        let peak = max_seen.load(Ordering::SeqCst);
        assert!(peak <= 3, "concurrency {peak} exceeded the cap of 3");
        assert!(peak >= 2, "expected the pool to run targets in parallel");
    }

    #[test]
    #[cfg(unix)]
    fn test_session_dir_root_is_per_user_tmpdir() {
        let root = native_ssh_session_root().expect("native SSH session root should resolve");
        let dir = create_native_ssh_session_dir("native-7")
            .expect("session dir should be created under private root");

        assert!(dir.starts_with(&root));
        assert_ne!(
            dir,
            PathBuf::from("/tmp/terminal-workspace-native-ssh-native-7")
        );
        assert_ne!(
            dir.file_name().and_then(|name| name.to_str()),
            Some(format!("{NATIVE_SSH_DIR_PREFIX}native-7").as_str())
        );

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn test_session_dir_name_is_unpredictable() {
        let first = create_native_ssh_session_dir("native-7").expect("first dir should be created");
        let second =
            create_native_ssh_session_dir("native-7").expect("second dir should be created");

        assert_ne!(first, second);
        assert_ne!(
            first.file_name().and_then(|name| name.to_str()),
            Some(format!("{NATIVE_SSH_DIR_PREFIX}native-7").as_str())
        );
        assert_ne!(
            second.file_name().and_then(|name| name.to_str()),
            Some(format!("{NATIVE_SSH_DIR_PREFIX}native-7").as_str())
        );

        let _ = fs::remove_dir_all(first);
        let _ = fs::remove_dir_all(second);
    }

    #[test]
    #[cfg(unix)]
    fn test_control_socket_path_within_unix_limit() {
        // ssh ControlMaster binds session_dir/control.sock, and a macOS AF_UNIX
        // path must stay under 104 bytes. Guard the total path length so the
        // dir prefix + random suffix can never overflow it again (#150).
        let dir =
            create_native_ssh_session_dir("native-ctlpath").expect("session dir should be created");
        let control_len = dir.join("control.sock").to_string_lossy().len();
        assert!(
            control_len < 104,
            "control socket path is {control_len} bytes (must be < 104): {}",
            dir.display()
        );

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    #[cfg(unix)]
    fn test_session_dir_is_0700() {
        let dir =
            create_native_ssh_session_dir("native-mode").expect("session dir should be created");
        let mode = fs::metadata(&dir)
            .expect("session dir metadata should be readable")
            .permissions()
            .mode()
            & 0o777;

        assert_eq!(mode, 0o700);

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    #[cfg(unix)]
    fn test_session_dir_creation_is_exclusive_no_symlink_follow() {
        let root = native_ssh_session_root().expect("native SSH session root should resolve");
        let attacker_dir = test_root("attacker");
        let first_suffix = test_suffix("preplanted");
        let second_suffix = test_suffix("retry");
        let planted_path = root.join(format!("{NATIVE_SSH_DIR_PREFIX}{first_suffix}"));
        symlink(&attacker_dir, &planted_path).expect("attacker symlink should be planted");

        let dir = create_native_ssh_session_dir_with_suffixes(
            "native-7",
            vec![first_suffix, second_suffix.clone()],
        )
        .expect("session dir creation should retry after symlink collision");

        assert_eq!(
            dir.file_name().and_then(|name| name.to_str()),
            Some(format!("{NATIVE_SSH_DIR_PREFIX}{second_suffix}").as_str())
        );
        assert!(fs::read_dir(&attacker_dir)
            .expect("attacker dir should be readable")
            .next()
            .is_none());

        let _ = fs::remove_file(planted_path);
        let _ = fs::remove_dir_all(attacker_dir);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn test_session_dir_collision_retries() {
        let root = native_ssh_session_root().expect("native SSH session root should resolve");
        let first_suffix = test_suffix("collision");
        let second_suffix = test_suffix("collision-retry");
        let collision_path = root.join(format!("{NATIVE_SSH_DIR_PREFIX}{first_suffix}"));
        fs::create_dir(&collision_path).expect("collision dir should be created");

        let dir = create_native_ssh_session_dir_with_suffixes(
            "native-7",
            vec![first_suffix, second_suffix.clone()],
        )
        .expect("session dir creation should retry after existing dir");

        assert_eq!(
            dir.file_name().and_then(|name| name.to_str()),
            Some(format!("{NATIVE_SSH_DIR_PREFIX}{second_suffix}").as_str())
        );

        let _ = fs::remove_dir_all(collision_path);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn test_no_plaintext_key_at_predictable_path() {
        if !ssh_keygen_available() {
            eprintln!("skipping test: /usr/bin/ssh-keygen missing");
            return;
        }

        let root = test_root("plaintext-key");
        let key_path = root.join("id_ed25519");
        let passphrase = "fixture-passphrase";
        generate_test_key(&key_path, passphrase);
        let session_id = format!("native-keytest-{}", test_suffix("predictable"));
        let predictable_path =
            PathBuf::from(format!("/tmp/terminal-workspace-native-ssh-{session_id}"));
        let session_dir =
            create_native_ssh_session_dir(&session_id).expect("session dir should be created");
        let staged_path = prepare_native_identity_file(
            &test_host(&key_path, passphrase),
            &session_dir,
            "native-0",
        )
        .expect("identity should be staged");

        assert!(PathBuf::from(staged_path).exists());
        assert!(!predictable_path.exists());

        let _ = fs::remove_dir_all(session_dir);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn test_empty_passphrase_returns_original_path() {
        let root = test_root("empty-passphrase");
        let key_path = root.join("id_ed25519");
        fs::write(&key_path, "not-used").expect("key placeholder should be written");
        let session_dir =
            create_native_ssh_session_dir("native-empty").expect("session dir should be created");

        let returned =
            prepare_native_identity_file(&test_host(&key_path, " \t\n"), &session_dir, "native-0")
                .expect("empty passphrase should return original path");

        assert_eq!(returned, key_path.to_string_lossy());
        assert!(fs::read_dir(&session_dir)
            .expect("session dir should be readable")
            .next()
            .is_none());

        let _ = fs::remove_dir_all(session_dir);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn test_identity_alias_with_unicode() {
        let root = test_root("unicode-alias");
        let key_path = root.join("id_ed25519");
        fs::write(&key_path, "not-a-real-key").expect("key placeholder should be written");
        let session_dir =
            create_native_ssh_session_dir("native-unicode").expect("session dir should be created");

        let result = prepare_native_identity_file(
            &test_host(&key_path, "passphrase"),
            &session_dir,
            "natïve/../☃\n",
        );

        assert!(result.is_err());
        assert!(fs::read_dir(&session_dir)
            .expect("session dir should be readable")
            .any(|entry| {
                entry
                    .expect("dir entry should be readable")
                    .file_name()
                    .to_string_lossy()
                    .contains("natïve_.._☃_")
            }));

        let _ = fs::remove_dir_all(session_dir);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn test_concurrent_sessions_get_distinct_dirs() {
        let handles = (0..8)
            .map(|_| {
                thread::spawn(|| {
                    create_native_ssh_session_dir("native-7")
                        .expect("session dir should be created")
                })
            })
            .collect::<Vec<_>>();
        let mut dirs = handles
            .into_iter()
            .map(|handle| handle.join().expect("thread should not panic"))
            .collect::<Vec<_>>();
        dirs.sort();
        dirs.dedup();

        assert_eq!(dirs.len(), 8);

        for dir in dirs {
            let _ = fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn remote_hostnames_are_dns_names_or_ip_addresses() {
        for name in [
            "example.com",
            "Example.COM.",
            "web-1",
            "prod_db",
            "_ssh.internal",
            "192.0.2.10",
            "::1",
            "2001:db8::1",
            "fe80::1%en0",
            "bücher.example",
            "例え.テスト",
            "xn--bcher-kva.example",
        ] {
            assert_eq!(validate_remote_hostname(name), Ok(()), "{name}");
        }
        for name in [
            "",
            "-q",
            ".",
            "a..b",
            " example.com",
            "two words",
            "user@example.com",
            "example.com:22",
            "[::1]",
            "fe80::1%",
            "fe80::1%en 0",
            "example.com%en0",
            "it's",
            "a\"b",
            "a\\b",
            "a$b",
            "a`b",
            "a;b",
            "a/b",
            "a\u{2028}b",
            "a\u{202e}b",
        ] {
            assert!(validate_remote_hostname(name).is_err(), "{name:?}");
        }
    }

    #[test]
    fn every_host_in_a_chain_needs_a_valid_hostname() {
        let mut jump = test_host(Path::new("/keys/jump"), "");
        jump.hostname = "two words".to_string();
        let mut target = test_host(Path::new("/keys/target"), "");
        target.jump_host = Some(Box::new(jump.clone()));

        for host in [&jump, &target] {
            let error = validate_ssh_host(host).expect_err("the name should be refused");
            assert!(error.contains("two words"), "{error}");
            assert!(error.contains("Edit the host's address"), "{error}");
            let root = test_root("hostname");
            build_native_ssh_config(host, &root, &root.join("known_hosts"), None)
                .expect_err("no config should be written either");
            let _ = fs::remove_dir_all(root);
        }
        assert!(scan_known_host(&KnownHostScanRequest {
            hostname: "-q".to_string(),
            port: 22,
        })
        .is_err_and(|error| error.contains("not a valid host name")));
    }

    #[test]
    fn an_approved_key_is_complete_or_refused() {
        let complete = test_host(Path::new("/keys/id"), "");
        assert!(approved_host_key(&complete).is_ok_and(|key| key.is_some()));

        let mut none = complete.clone();
        none.known_host_public_key = None;
        assert_eq!(approved_host_key(&none), Ok(None));

        for (algorithm, key) in [
            (None, "AAAATEST"),
            (Some(""), "AAAATEST"),
            (Some("ssh-ed25519"), ""),
            (Some("ssh-ed25519"), "AAAA\nother.example ssh-ed25519 AAAA"),
            (Some("ssh-ed25519 x"), "AAAATEST"),
        ] {
            for policy in [None, Some("allowUnknown".to_string())] {
                let mut host = complete.clone();
                host.host_key_policy = policy;
                host.known_host_algorithm = algorithm.map(str::to_string);
                host.known_host_public_key = Some(key.to_string());
                let error = validate_ssh_host(&host).expect_err("should be refused");
                assert!(error.contains("Scan and trust"), "{error}");
                let root = test_root("approved-key");
                assert!(write_native_known_hosts(&host, &root).is_err());
                let _ = fs::remove_dir_all(root);
            }
        }
    }

    #[test]
    fn hosts_with_one_name_are_each_checked_against_their_own_key() {
        let root = test_root("own-key");
        let mut target = test_host(Path::new("/keys/target"), "");
        target.known_host_public_key = Some("AAAATARGET".to_string());
        let mut jump = target.clone();
        jump.hostname = target.hostname.to_uppercase();
        jump.known_host_public_key = Some("AAAAJUMP".to_string());
        target.jump_host = Some(Box::new(jump));

        let known_hosts = write_native_known_hosts(&target, &root).expect("keys");
        let (path, _) =
            build_native_ssh_config(&target, &root, &known_hosts, None).expect("config");
        let config = fs::read_to_string(path).expect("config should be readable");
        let files: Vec<_> = config
            .lines()
            .filter_map(|line| line.trim().strip_prefix("UserKnownHostsFile "))
            .map(|file| fs::read_to_string(file.trim_matches('"')).expect("key file"))
            .collect();
        let pattern = known_hosts_host_pattern(&target);
        assert_eq!(
            files,
            ["AAAAJUMP", "AAAATARGET"].map(|key| format!("{pattern} ssh-ed25519 {key}\n"))
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn only_the_final_host_shares_its_connection() {
        let root = test_root("shared-connection");
        let mut host = test_host(Path::new("/keys/target"), "");
        host.jump_host = Some(Box::new(test_host(Path::new("/keys/jump"), "")));
        let (path, _) = build_native_ssh_config(
            &host,
            &root,
            &root.join("known_hosts"),
            Some(&root.join("control.sock")),
        )
        .expect("config should be written");
        let config = fs::read_to_string(path).expect("config should be readable");
        let (jump, target) = config
            .split_once("Host terminal-workspace-target")
            .expect("config should have a target section");
        assert!(!jump.contains("Control"), "{config}");
        assert!(target.contains("ControlPath"), "{config}");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    #[cfg(unix)]
    fn a_temporary_folder_with_a_space_is_not_used_for_sessions() {
        let home = test_root("plain-home");
        let spaced = home.join("tmp dir");
        fs::create_dir_all(&spaced).expect("folder should be created");
        fs::set_permissions(&spaced, fs::Permissions::from_mode(0o700))
            .expect("folder permissions should be set");
        assert_eq!(
            native_ssh_session_root_from(spaced, home.clone()),
            Ok(home.join(".terminal-workspace").join("tmp"))
        );
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    #[cfg(unix)]
    fn test_tmpdir_unset_falls_back_safely() {
        let home = test_root("home");
        fs::set_permissions(&home, fs::Permissions::from_mode(0o700))
            .expect("test home permissions should be set");

        let root = native_ssh_session_root_from(PathBuf::from("/tmp"), home.clone())
            .expect("native SSH session root should fall back from world-writable /tmp");
        let dir = create_native_ssh_session_dir_in_root(
            &root,
            "native-unset-tmpdir",
            std::iter::empty::<String>(),
        )
        .expect("session dir should be created with simulated TMPDIR unset");
        let root_metadata = fs::metadata(&root).expect("root metadata should be readable");
        let dir_mode = fs::metadata(&dir)
            .expect("dir metadata should be readable")
            .permissions()
            .mode()
            & 0o777;

        assert!(dir.starts_with(&home));
        assert_eq!(root_metadata.mode() & 0o002, 0);
        assert_eq!(dir_mode, 0o700);

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn test_scrub_on_keygen_failure() {
        if !ssh_keygen_available() {
            eprintln!("skipping test: /usr/bin/ssh-keygen missing");
            return;
        }

        let root = test_root("keygen-failure");
        let key_path = root.join("invalid_key");
        fs::write(&key_path, "not-a-private-key").expect("invalid key should be written");
        let session_dir =
            create_native_ssh_session_dir("native-failure").expect("session dir should be created");

        let result =
            prepare_native_identity_file(&test_host(&key_path, "passphrase"), &session_dir, "bad");

        assert!(result.is_err());
        assert!(!session_dir.join("bad-pass").exists());
        assert!(!session_dir.join("bad-askpass.sh").exists());

        let _ = fs::remove_dir_all(session_dir);
        let _ = fs::remove_dir_all(root);
    }

    /// #151 slice 3: with no durable path published — which is the state of any
    /// unit test, and of a process whose setup never ran — an unpinned hop must
    /// REFUSE rather than build a config.
    ///
    /// This inverts the slice-2 assertion deliberately. Falling back to the
    /// per-session file looked harmless, but that file is remove_dir_all'd on
    /// teardown, so the fallback silently restored first-use-forever exactly
    /// when something had already gone wrong. Refusing is what makes the
    /// publish-before-connect ordering in main.rs setup a guarded invariant
    /// instead of a coincidence of statement order.
    #[test]
    fn unpinned_hop_refuses_without_a_durable_store() {
        let root = test_root("jump-known-hosts");
        let mut host = test_host(Path::new("/tmp/tw-unused-key"), "");
        host.known_host_public_key = None;
        host.known_host_algorithm = None;
        let known_hosts = root.join("known_hosts");
        fs::write(&known_hosts, "").expect("seed known_hosts");

        let result = build_native_ssh_config(&host, &root, &known_hosts, None);

        let error = result.expect_err("an unpinned hop must refuse, not fall back");
        assert!(
            error.contains("never initialised"),
            "the refusal should say what is missing: {error}"
        );
        let _ = fs::remove_dir_all(&root);
    }

    /// The app publishes its host-key list once per process, and the test above
    /// needs it unpublished, so the body runs in a child test process.
    #[test]
    #[cfg(unix)]
    fn openssh_connections_need_a_usable_host_key_list() {
        const CHILD: &str = "TERMSNIP_HOST_KEY_LIST_CHILD";
        if env::var_os(CHILD).is_none() {
            let output = Command::new(env::current_exe().expect("test executable"))
                .arg("openssh_connections_need_a_usable_host_key_list")
                .env(CHILD, "1")
                .output()
                .expect("child test process should run");
            assert!(
                output.status.success(),
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }

        let root = test_root("host-key-list");
        let store = crate::SharedNativeHostKeyStore::new(
            crate::NativeHostKeyStore::new(&root.join("App Data")).expect("store"),
        );
        crate::native_host_keys::publish_durable_host_keys(store.clone());
        let earlier = root.join("App");

        let mut approved = test_host(Path::new("/keys/id"), "");
        approved.auth_method = "password".to_string();
        approved.password = "unused".to_string();
        approved.host_key_policy = Some("allowUnknown".to_string());
        let mut unapproved = approved.clone();
        unapproved.known_host_algorithm = None;
        unapproved.known_host_public_key = None;
        let mut behind_unapproved = approved.clone();
        behind_unapproved.jump_host = Some(Box::new(unapproved.clone()));

        let attempt = std::cell::Cell::new(0);
        let build = |host: &BackendHostConnection| {
            attempt.set(attempt.get() + 1);
            let session = root.join(format!("session-{}", attempt.get()));
            fs::create_dir(&session).expect("session folder");
            build_native_ssh_config(host, &session, &session.join("known_hosts"), None)
        };
        let pattern = known_hosts_host_pattern(&unapproved);
        let unusable = [
            // An earlier list that cannot be read.
            (0o000, String::new(), "earlier version"),
            // A line of the app's own list that cannot be read.
            (0o600, "torn.example ssh-ed\n".to_string(), "malformed"),
            // Two different keys for this host.
            (
                0o600,
                format!(
                    "{pattern} ssh-ed25519 {}\n{pattern} ssh-ed25519 {}\n",
                    crate::native_host_keys::sample_key("ssh-ed25519", 1),
                    crate::native_host_keys::sample_key("ssh-ed25519", 2)
                ),
                "different keys",
            ),
        ];
        for (mode, list, reason) in unusable {
            fs::write(&earlier, "earlier.example ssh-ed25519 AAAAKEPT\n").expect("earlier list");
            fs::set_permissions(&earlier, fs::Permissions::from_mode(mode)).expect("mode");
            fs::write(store.path(), list).expect("app list");

            assert!(build(&approved).is_ok(), "{reason}");
            for host in [&unapproved, &behind_unapproved] {
                let error = build(host).expect_err("should be refused");
                assert!(error.contains(reason), "{error}");
                let result = execute_native_snippet_target(
                    SnippetExecutionTarget {
                        host: host.clone(),
                        id: "one".to_string(),
                        label: "one".to_string(),
                    },
                    "true".to_string(),
                );
                assert!(
                    matches!(
                        result.failure,
                        Some(RemoteCommandFailure::SshFailed {
                            stage: SshFailureStage::HostKeyVerification
                        })
                    ),
                    "{reason}"
                );
            }
            fs::set_permissions(&earlier, fs::Permissions::from_mode(0o600)).expect("mode");
        }

        fs::write(store.path(), "").expect("app list");
        for host in [&unapproved, &behind_unapproved] {
            build(host).expect("a usable list should be accepted");
        }
        let _ = fs::remove_dir_all(root);
    }

    /// A PINNED hop is unaffected by the above: it carries its own key, writes
    /// the per-session file from it, and never consults the durable store — so
    /// it must still build here, with the strict setting and the shared-format
    /// pin that keeps our writer and ssh reading the same records.
    #[test]
    fn pinned_hop_still_builds_without_a_durable_store() {
        // A label of its own, NOT "jump-known-hosts-pinned" shared with the
        // sibling pinned test. test_root disambiguates by SystemTime nanos, but
        // macOS's clock is coarse enough that two tests starting together can
        // read the same value — same label then means the same directory, and
        // write_private_file uses create_new, so the loser died with
        // "File exists". Roughly one run in ten, which is worse than always.
        let root = test_root("jump-known-hosts-pinned-no-durable");
        let host = test_host(Path::new("/tmp/tw-unused-key"), "");
        let known_hosts = root.join("known_hosts");
        fs::write(&known_hosts, "").expect("seed known_hosts");

        let (config_path, _alias) =
            build_native_ssh_config(&host, &root, &known_hosts, None).expect("config builds");
        let config = fs::read_to_string(&config_path).expect("config file");

        assert!(
            config.contains("UpdateHostKeys no"),
            "ssh must not rotate host keys behind us: {config}"
        );
        assert!(
            config.contains("HashKnownHosts no"),
            "hashed entries would be unmatchable against our plain records: {config}"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn openssh_config_values_escape_or_refuse_special_characters() {
        assert_eq!(
            openssh_config_path(Path::new("/a b/100% \"c\"\\d")),
            Ok(r#""/a b/100%% \"c\"\\d""#.to_string())
        );
        assert!(openssh_config_path(Path::new("/a/${HOME}/b")).is_err());
        for value in ["a\nb", "a\rb", "a\0b"] {
            assert!(openssh_config_value(value).is_err());
        }
    }

    /// Asks OpenSSH itself how it reads the generated file, rather than
    /// matching the text we wrote.
    #[test]
    #[cfg(target_os = "macos")]
    fn openssh_reads_generated_paths_and_names_as_single_values() {
        let root = test_root("config-values");
        let session_dir = root.join("Session \"Files\"");
        fs::create_dir_all(&session_dir).expect("session dir should be created");
        let known_hosts = session_dir.join("known hosts");
        let control_path = session_dir.join("control socket");
        let key_path = root.join("Key Files").join("it's # my\\key");
        let mut host = test_host(&key_path, "");
        host.username = "EXAMPLE\\first last".to_string();
        host.hostname = "fe80::1%en0".to_string();

        let (config_path, alias) =
            build_native_ssh_config(&host, &session_dir, &known_hosts, Some(&control_path))
                .expect("config builds");
        let output = Command::new("/usr/bin/ssh")
            .arg("-G")
            .arg("-F")
            .arg(&config_path)
            .arg(alias)
            .output()
            .expect("ssh -G should run");
        let settings = String::from_utf8_lossy(&output.stdout).into_owned();
        assert!(
            output.status.success(),
            "OpenSSH refused the config: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        for expected in [
            format!("userknownhostsfile {}", known_hosts.display()),
            format!("identityfile {}", key_path.display()),
            format!("controlpath {}", control_path.display()),
            format!("user {}", host.username),
            format!("hostname {}", host.hostname),
        ] {
            assert!(
                settings.lines().any(|line| line == expected),
                "expected `{expected}` in:\n{settings}"
            );
        }
        let _ = fs::remove_dir_all(&root);
    }

    /// A pinned hop is unchanged: session file plus StrictHostKeyChecking yes.
    #[test]
    fn pinned_hop_config_still_uses_the_session_file_and_strict_yes() {
        let root = test_root("jump-known-hosts-pinned");
        let mut host = test_host(Path::new("/tmp/tw-unused-key"), "");
        host.known_host_public_key = Some("AAAAPINNED".to_string());
        host.known_host_algorithm = Some("ssh-ed25519".to_string());
        let known_hosts = root.join("known_hosts");
        fs::write(&known_hosts, "").expect("seed known_hosts");

        let (config_path, _alias) =
            build_native_ssh_config(&host, &root, &known_hosts, None).expect("config builds");
        let config = fs::read_to_string(&config_path).expect("config file");

        assert!(config.contains("StrictHostKeyChecking yes"), "{config}");
        assert!(
            config.contains(&known_hosts.to_string_lossy().to_string()),
            "a pinned hop keeps the per-session file: {config}"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    #[cfg(unix)]
    fn test_staged_files_stay_inside_0700_dir() {
        if !ssh_keygen_available() {
            eprintln!("skipping test: /usr/bin/ssh-keygen missing");
            return;
        }

        let root = test_root("staged-files");
        let key_path = root.join("id_ed25519");
        let passphrase = "fixture-passphrase";
        generate_test_key(&key_path, passphrase);
        let session_dir =
            create_native_ssh_session_dir("native-staged").expect("session dir should be created");
        let host = test_host(&key_path, passphrase);
        let known_hosts_path =
            write_native_known_hosts(&host, &session_dir).expect("known_hosts should be staged");
        let identity_path = PathBuf::from(
            prepare_native_identity_file(&host, &session_dir, "native-0")
                .expect("identity should be staged"),
        );
        let mut config_host = host.clone();
        config_host.auth_method = "password".to_string();
        let (config_path, _) =
            build_native_ssh_config(&config_host, &session_dir, &known_hosts_path, None)
                .expect("ssh config should be staged");
        let dir_mode = fs::metadata(&session_dir)
            .expect("session dir metadata should be readable")
            .permissions()
            .mode()
            & 0o777;

        assert_eq!(dir_mode, 0o700);
        assert!(known_hosts_path.starts_with(&session_dir));
        assert!(identity_path.starts_with(&session_dir));
        assert!(config_path.starts_with(&session_dir));
        assert_eq!(
            fs::metadata(&known_hosts_path)
                .expect("known_hosts metadata should be readable")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(&identity_path)
                .expect("identity metadata should be readable")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(&config_path)
                .expect("config metadata should be readable")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        let _ = fs::remove_dir_all(session_dir);
        let _ = fs::remove_dir_all(root);
    }
}
