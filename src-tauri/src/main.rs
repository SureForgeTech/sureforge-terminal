#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    collections::{HashMap, VecDeque},
    env,
    ffi::{c_int, c_short, c_ulong, OsString},
    fs,
    io::{self, Read, Write},
    net::{TcpStream, ToSocketAddrs},
    os::{fd::AsRawFd, unix::net::UnixStream},
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        mpsc::{self, Receiver, TryRecvError},
        Arc, Condvar, Mutex, MutexGuard, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use getrandom::fill;
use portable_pty::{
    native_pty_system, Child, ChildKiller, CommandBuilder, ExitStatus, MasterPty, PtySize,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode};
use sqlx::{ConnectOptions, Connection};
use ssh2::{Channel, Session};
use tauri::menu::{AboutMetadataBuilder, Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_sql::{Migration, MigrationKind};
use tokio::sync::mpsc::{channel, error::TrySendError, Sender};
mod credential_consent;
mod ipc_error;
mod ipc_types;
mod sandbox_session;
mod web_links;
use sandbox_session::{is_sandbox_protocol, SandboxSession};
mod keychain_support;
mod native_host_keys;
mod native_transport;
mod persistence;
mod sftp;
mod sftp_listing;

use crate::native_host_keys::{HostKeyVerdict, NativeHostKeyStore, SharedNativeHostKeyStore};

use ipc_error::{classify_transport_error, IpcError, IpcErrorCode};
use ipc_types::*;
use keychain_support::*;
use native_transport::*;
#[cfg(test)]
use sftp::*;

/// #765: opened `terminal-workspace://` URLs forwarded to the renderer's
/// app-control confirmation gate. Each payload carries a monotonically
/// increasing id so a URL delivered through both the live event and the
/// cold-launch inbox is handled once.
const APP_CONTROL_URL_EVENT: &str = "terminal_workspace://app-control-url";
const APP_CONTROL_INBOX_LIMIT: usize = 64;
const SESSION_STREAM_EVENT_NAME: &str = "terminal_workspace://session-stream";
const UPDATE_INSTALL_PROGRESS_EVENT_NAME: &str = "terminal_workspace://update-install-progress";
/// #239: the updater calls back for every ~8-64 KiB network chunk. A 100 ms
/// interval caps bridge serialization and React rendering at 10 updates/second,
/// which is smooth for a progress bar without making work scale with chunk rate.
/// The completed download bypasses this interval so the final state is never lost.
const UPDATE_DOWNLOAD_PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);
// Do not rename — compatibility identity.
//
// The `com.termsnip.runtime.*` Keychain service names below are the on-disk
// identity of existing installs: the password entry, the per-host passphrase
// entry, the per-fingerprint passphrase entry and the per-identity passphrase
// entry are looked up by these exact strings in the user's Keychain. Renaming
// one silently orphans every credential already stored under it, and the
// user sees their saved passwords and passphrases disappear with no error and
// no way back.
//
// The names are legacy because the app was called term-snip when they were
// chosen. That is a reason to add new services under a current name, not a
// reason to rename these: an existing install's Keychain cannot be migrated
// by renaming, only by copying, and copying every credential is a migration
// nobody asked for.
//
// So: new Keychain services get a `com.terminalworkspace.*` name, and these
// four stay exactly as they are. The same rule covers the legacy database
// URL further down, the runtime `TERMSNIP_*` environment variables, and the
// `x-termsnip-token` header: they are compatibility identities too, so the
// current spelling is added alongside them rather than replacing them, and
// the legacy spelling keeps working.
//
// "Runtime" means the variables a user sets for the app to read — the backend
// port, the auth token, the allowed origins, the state directory, the
// agent-forwarding switch and the command-path overrides. It does not mean
// the validation opt-ins (`TERMSNIP_RUN_*`), the loader's own
// `TERMSNIP_ENV_LOADED` flag, or the test-only `TERMSNIP_FIXTURE*` and
// `TERMSNIP_KEYCHAIN_*` names, which are not read by a user's app.
//
// Before changing any of these, read the issue that tracks them.
const KEYCHAIN_PASSWORD_SERVICE: &str = "com.termsnip.runtime.password";
/// Per-host passphrase entry. Retained for backward compatibility (older
/// builds wrote here) and as the migration source. New writes go to
/// `KEYCHAIN_KEY_PASSPHRASE_SERVICE` keyed by SSH key fingerprint so that
/// multiple hosts using the same private key share a single Keychain
/// entry. See parity-and-hardening-plan.md P1-S5.
const KEYCHAIN_PASSPHRASE_SERVICE: &str = "com.termsnip.runtime.passphrase";
/// Per-key-fingerprint passphrase entry. Account is the SSH public-key
/// fingerprint (`SHA256:<base64>` form). When a key is deleted from the
/// keys store, the renderer calls `terminal_workspace_clear_key_passphrase` to GC
/// the orphaned entry.
const KEYCHAIN_KEY_PASSPHRASE_SERVICE: &str = "com.termsnip.runtime.key-passphrase";
/// Per-identity passphrase entry (P2-DM1 batch 3). Account is the
/// IdentityRecord's `id`. This is the canonical home for passphrases now
/// that hosts route through reusable identities. The two older services
/// remain for backward compatibility — `connection-secrets-store` reads
/// identity → fingerprint → host and migrates forward at each found stage.
const KEYCHAIN_IDENTITY_PASSPHRASE_SERVICE: &str = "com.termsnip.runtime.identity-passphrase";
const DEFAULT_TERMINAL_COLS: u16 = 120;
const DEFAULT_TERMINAL_ROWS: u16 = 36;
const DEFAULT_TERMINAL_PIXEL_WIDTH: u16 = DEFAULT_TERMINAL_COLS * 8;
const DEFAULT_TERMINAL_PIXEL_HEIGHT: u16 = DEFAULT_TERMINAL_ROWS * 16;
const NATIVE_SESSION_READ_CHUNK_SIZE: usize = 4096;
const NATIVE_SESSION_PROMPT_WINDOW_SIZE: usize = 512;
/// #193: bound on the reader->loop hop for jump and external sessions.
///
/// 16 x the 4 KiB read chunk is 64 KiB, one window of PTY_OUTPUT_MAX_BYTES_PER_WINDOW.
/// Smaller would backpressure before the loop can assemble one normal batch;
/// larger just holds more output without improving latency or ordering.
const NATIVE_SESSION_EVENT_CHANNEL_CAPACITY: usize = 16;
/// #205: bound on the renderer -> session-loop input channel.
///
/// It was unbounded, so a renderer feeding a session whose write path is stalled
/// could queue keystrokes and resizes without limit. 32 holds roughly half a
/// second even at 60 input events per second — well past any human typing rate,
/// and an xterm paste arrives as ONE event rather than one per character. The
/// loops drain with an inner try_recv until empty, so they consume faster than
/// this fills. A full queue therefore means the session is genuinely stalled,
/// not merely busy, and more buffering would only postpone saying so. A PTY
/// session passes input on to a queue of its own, bounded by
/// PTY_INPUT_BACKLOG_MAX_BYTES.
const NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY: usize = 32;
const NATIVE_SESSION_POLL_INTERVAL_MS: u64 = 10;
/// Max time app quit waits for native session loops to observe a queued Close,
/// reap their child process, and remove themselves from the live registry
/// before quit is forced through anyway. A queued Close wakes a session
/// loop at once, so 150 ms is for the local kill+wait bookkeeping already
/// performed on Close, without turning Quit into a human-visible hang.
const APP_EXIT_SESSION_DRAIN_TIMEOUT_MS: u64 = 150;
/// Max time a write to an SSH channel may make NO progress before it is treated
/// as a stalled remote and aborted, so it cannot wedge the session loop. This is
/// an idle timeout — a slow-but-progressing transfer of any total duration is
/// fine. See write_all_with_deadline.
const NATIVE_SESSION_WRITE_TIMEOUT_MS: u64 = 10_000;
const NATIVE_SESSION_BUFFER_LIMIT: usize = 128;
/// Terminal-output coalescing bounds. Without these, a fast producer
/// (`yes`, `cat huge.log`) makes the session loop emit one Tauri event per
/// ~4KB read — thousands/sec — flooding the webview's event queue and xterm
/// write buffer until it can OOM. Consecutive output is concatenated and
/// emitted at most once per window, or once per accumulated MAX_BYTES,
/// whichever comes first, so emit throughput is capped by time/size rather
/// than by the producer's rate. Ordering and bytes are preserved (coalescing
/// concatenates; it never drops).
const NATIVE_OUTPUT_COALESCE_WINDOW_MS: u64 = 12;
/// Output after a quiet spell is emitted once nothing more has arrived for this
/// long, or after a whole window if it keeps coming. A typed character appears
/// without a visible delay, and a screen update that arrives in several reads
/// is still drawn in one go.
const NATIVE_OUTPUT_QUIET_SETTLE_MS: u64 = 2;
/// The most output a PTY session passes on per coalescing window, about
/// 5 MB/s. The loop leaves the rest in the bounded queue, which blocks the
/// reader and slows the producer: the webview has no way to say it is behind.
const PTY_OUTPUT_MAX_BYTES_PER_WINDOW: usize = 64 * 1024;
/// How often an idle PTY session checks whether its process has exited. Input,
/// output and the end of output all wake the loop at once; only an exit that
/// leaves the PTY open (a background process still holds it) needs this check.
const PTY_EXIT_POLL_INTERVAL: Duration = Duration::from_millis(250);
/// How long a PTY session keeps reading after its process exits, so the tail
/// of the output is not lost. Normally the PTY drains in milliseconds; the
/// bound only matters when a background process keeps the PTY open.
const PTY_EXIT_DRAIN_LIMIT: Duration = Duration::from_secs(2);
/// How long a PTY session waits for its process's exit status after the
/// output ends, so a failed exit is reported rather than missed.
const PTY_EXIT_WAIT_LIMIT: Duration = Duration::from_secs(1);
const NATIVE_OUTPUT_COALESCE_MAX_BYTES: usize = 64 * 1024;

/// #194: decodes a byte stream as UTF-8 across arbitrary chunk boundaries.
///
/// Terminal output arrives in ~4KB reads that fall wherever the kernel puts
/// them, so a multi-byte character routinely straddles two reads. Decoding each
/// read on its own — which is what this code used to do — turns both halves
/// into U+FFFD permanently, because nothing downstream can tell a replacement
/// character apart from one the program really printed.
///
/// So an incomplete-but-still-valid trailing sequence is held back for the next
/// chunk instead of being decoded. Genuinely invalid bytes are NOT held: they
/// become U+FFFD immediately, so a stream that never produces valid UTF-8
/// cannot stall output waiting for a completion that will never come.
#[derive(Default)]
pub(crate) struct Utf8StreamDecoder {
    /// At most 3 bytes: a scalar is at most 4 bytes wide, so once 3 are held
    /// the next byte either completes it or makes it invalid. This is why the
    /// hold-back cannot grow without bound.
    incomplete: Vec<u8>,
}

impl Utf8StreamDecoder {
    /// Decode what is complete, retaining a valid-so-far trailing fragment.
    pub(crate) fn decode(&mut self, bytes: &[u8]) -> String {
        let mut buffer = std::mem::take(&mut self.incomplete);
        buffer.extend_from_slice(bytes);

        let mut decoded = String::new();
        let mut rest = &buffer[..];
        loop {
            match std::str::from_utf8(rest) {
                Ok(text) => {
                    decoded.push_str(text);
                    break;
                }
                Err(error) => {
                    let valid_up_to = error.valid_up_to();
                    // SAFETY-equivalent: valid_up_to() is by definition the
                    // length of a valid prefix.
                    decoded.push_str(&String::from_utf8_lossy(&rest[..valid_up_to]));
                    match error.error_len() {
                        // Genuinely malformed — emit the replacement now and
                        // carry on past it rather than waiting for more input.
                        Some(bad) => {
                            decoded.push('\u{FFFD}');
                            rest = &rest[valid_up_to + bad..];
                        }
                        // Truncated at the end of the input, still valid so far.
                        // Hold it for the next chunk.
                        None => {
                            self.incomplete.extend_from_slice(&rest[valid_up_to..]);
                            break;
                        }
                    }
                }
            }
        }
        decoded
    }

    /// End of stream: a fragment that never completed is malformed after all.
    /// Emitting it as U+FFFD keeps the last bytes of a session from vanishing.
    pub(crate) fn finish(&mut self) -> String {
        if self.incomplete.is_empty() {
            return String::new();
        }
        self.incomplete.clear();
        "\u{FFFD}".to_string()
    }

    fn buffered_len(&self) -> usize {
        self.incomplete.len()
    }
}

/// Accumulates terminal output and yields it in bounded, in-order flushes.
/// Deterministic and side-effect-free (the caller supplies `now` and performs
/// the emit) so the flush policy is unit-testable without a live session.
///
/// #194: buffers raw bytes and decodes once per flush, so the decoder above
/// sees a continuous stream rather than per-read fragments.
struct OutputCoalescer {
    pending: Vec<u8>,
    pending_since: Option<Instant>,
    /// When the buffered bytes have to be emitted; `None` while nothing waits.
    flush_due: Option<Instant>,
    last_flush: Option<Instant>,
    window: Duration,
    quiet_settle: Duration,
    max_bytes: usize,
    decoder: Utf8StreamDecoder,
}

impl OutputCoalescer {
    fn new(window: Duration, max_bytes: usize) -> Self {
        Self {
            pending: Vec::new(),
            pending_since: None,
            flush_due: None,
            last_flush: None,
            window,
            quiet_settle: window,
            max_bytes,
            decoder: Utf8StreamDecoder::default(),
        }
    }

    /// The coalescer of an interactive session: output after a quiet spell
    /// leaves after a short settle instead of waiting for the whole window.
    fn interactive(max_bytes: usize) -> Self {
        Self {
            quiet_settle: Duration::from_millis(NATIVE_OUTPUT_QUIET_SETTLE_MS),
            ..Self::new(
                Duration::from_millis(NATIVE_OUTPUT_COALESCE_WINDOW_MS),
                max_bytes,
            )
        }
    }

    /// Whether another read fits before the size threshold. A loop that stops
    /// taking output while this is false never emits early for size, so it
    /// passes on at most `max_bytes` per window.
    fn has_room(&self) -> bool {
        self.pending.len() + self.decoder.buffered_len() + NATIVE_SESSION_READ_CHUNK_SIZE
            < self.max_bytes
    }

    /// Append a chunk. Returns the coalesced buffer to emit immediately when
    /// the size threshold is reached, else `None` (still accumulating).
    fn push(&mut self, chunk: &[u8], now: Instant) -> Option<String> {
        // Not `pending.is_empty()`: the decoder may still hold a fragment from
        // the previous flush, and that fragment is not what opens a window.
        let since = *self.pending_since.get_or_insert(now);
        let settled = (now + self.quiet_settle).min(since + self.window);
        // Never sooner than one window after the previous emit, so a producer
        // that keeps writing cannot raise the emit rate.
        self.flush_due = Some(match self.last_flush {
            Some(last_flush) => settled.max(last_flush + self.window),
            None => settled,
        });
        self.pending.extend_from_slice(chunk);
        // Count held-back bytes too, so the threshold still bounds everything
        // buffered rather than just the part that happens to be decodable.
        if self.pending.len() + self.decoder.buffered_len() >= self.max_bytes {
            self.flush(now)
        } else {
            None
        }
    }

    /// Flush if the buffered bytes are due. Caps latency for a producer that
    /// streams continuously without pausing.
    fn poll_flush(&mut self, now: Instant) -> Option<String> {
        match self.flush_due {
            Some(due) if now >= due => self.flush(now),
            _ => None,
        }
    }

    fn next_flush_in(&self, now: Instant) -> Option<Duration> {
        self.flush_due.map(|due| due.saturating_duration_since(now))
    }

    /// Flush what decodes cleanly, keeping any truncated trailing character for
    /// the next chunk. Returns `None` when that leaves nothing to emit — a
    /// chunk consisting only of a partial character must not fire an empty
    /// event.
    fn flush(&mut self, now: Instant) -> Option<String> {
        self.pending_since = None;
        self.flush_due = None;
        if self.pending.is_empty() {
            return None;
        }
        let bytes = std::mem::take(&mut self.pending);
        let decoded = self.decoder.decode(&bytes);
        if decoded.is_empty() {
            None
        } else {
            self.last_flush = Some(now);
            Some(decoded)
        }
    }

    /// Final flush for a closing session. Unlike `flush`, this does not keep a
    /// truncated character back — there is no next chunk, so holding it would
    /// silently drop the last bytes the program wrote.
    fn finish(&mut self) -> Option<String> {
        let mut decoded = self.flush(Instant::now()).unwrap_or_default();
        decoded.push_str(&self.decoder.finish());
        if decoded.is_empty() {
            None
        } else {
            Some(decoded)
        }
    }
}

/// How long an idle PTY loop may sleep before it has something to do. Input and
/// output wake it sooner. `ending` is set once the process has exited or its
/// output has ended, when the bounded waits for the other one are running.
fn native_session_idle_wait(coalescer: &OutputCoalescer, ending: bool) -> Duration {
    let limit = if ending {
        Duration::from_millis(NATIVE_SESSION_POLL_INTERVAL_MS)
    } else {
        PTY_EXIT_POLL_INTERVAL
    };
    coalescer
        .next_flush_in(Instant::now())
        .map_or(limit, |due| due.min(limit))
}

fn native_session_flush_deadline(coalescer: &OutputCoalescer) -> Option<Duration> {
    coalescer.next_flush_in(Instant::now())
}

#[repr(C)]
struct PollFd {
    fd: c_int,
    events: c_short,
    revents: c_short,
}

unsafe extern "C" {
    fn poll(fds: *mut PollFd, nfds: c_ulong, timeout: c_int) -> c_int;
}

const POLLIN: c_short = 0x0001;
const POLLOUT: c_short = 0x0004;

enum NativeSessionWaitEvent {
    Command,
    SessionIo,
    Timeout,
}

impl NativeSessionCommandWakeReader {
    fn pair() -> io::Result<(Self, NativeSessionCommandWakeWriter)> {
        let (reader, writer) = UnixStream::pair()?;
        reader.set_nonblocking(true)?;
        writer.set_nonblocking(true)?;
        Ok((Self { reader }, NativeSessionCommandWakeWriter { writer }))
    }

    fn drain(&mut self) {
        let mut buffer = [0u8; 64];
        loop {
            match self.reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(_) => continue,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(_) => break,
            }
        }
    }
}

impl NativeSessionCommandWakeWriter {
    fn notify(&self) {
        let _ = (&self.writer).write(&[1]);
    }
}

fn wait_for_native_session_event(
    session: &Session,
    wake_reader: &mut NativeSessionCommandWakeReader,
    timeout: Option<Duration>,
) -> io::Result<NativeSessionWaitEvent> {
    let session_events = match session.block_directions() {
        ssh2::BlockDirections::Outbound => POLLOUT,
        ssh2::BlockDirections::Both => POLLIN | POLLOUT,
        _ => POLLIN,
    };
    let mut fds = [
        PollFd {
            fd: wake_reader.reader.as_raw_fd(),
            events: POLLIN,
            revents: 0,
        },
        PollFd {
            fd: session.as_raw_fd(),
            events: session_events,
            revents: 0,
        },
    ];
    let timeout_ms = timeout
        // Rounded up: rounding down would spin through the last millisecond.
        .map(|duration| duration.as_micros().div_ceil(1000).min(c_int::MAX as u128) as c_int)
        .unwrap_or(-1);
    let ready = unsafe { poll(fds.as_mut_ptr(), fds.len() as c_ulong, timeout_ms) };
    if ready < 0 {
        return Err(io::Error::last_os_error());
    }
    if ready == 0 {
        return Ok(NativeSessionWaitEvent::Timeout);
    }
    if (fds[0].revents & POLLIN) != 0 {
        wake_reader.drain();
        return Ok(NativeSessionWaitEvent::Command);
    }
    Ok(NativeSessionWaitEvent::SessionIo)
}

const NATIVE_SSH_CONTROL_READY_TIMEOUT_MS: u64 = 15_000;
/// Bound the native ssh2 connect/handshake/blocking-IO phases. Without these a
/// black-holed port (SYN dropped) or a server that completes TCP but stalls the
/// SSH banner pins the spawn_blocking worker until the OS TCP timeout (~75s+)
/// or forever, and repeated attempts exhaust the blocking pool. connect_timeout
/// bounds the TCP connect; Session::set_timeout bounds handshake, auth, and the
/// blocking channel reads (e.g. copy-key's read_to_string).
const NATIVE_SSH_CONNECT_TIMEOUT_MS: u64 = 15_000;
const NATIVE_SSH_IO_TIMEOUT_MS: u32 = 30_000;
const TERMINAL_WORKSPACE_DATABASE_URL: &str = "sqlite:terminalworkspace.db";
/// Do not rename — compatibility identity. The database file an existing
/// install wrote is `termsnip.db`; this URL is the migration source that
/// moves it forward, so renaming it would strand every install's data.
const LEGACY_DATABASE_URL: &str = "sqlite:termsnip.db";
static SESSION_STREAM_COUNTER: AtomicU64 = AtomicU64::new(1);
static NATIVE_SESSION_COUNTER: AtomicU64 = AtomicU64::new(1);
static NATIVE_FORWARD_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Acquire a lock, recovering from poisoning instead of propagating the
/// panic. A panic in one session's or forward's thread poisons the shared
/// registry/state mutex; without recovery, every subsequent IPC command that
/// touches that mutex would panic on `.expect()` too — one bad session would
/// brick *all* sessions until app restart. The guarded data here (session and
/// forward `HashMap`s, per-session `NativeSessionState`, the input writer) is
/// safe to continue from after a partial update, so we take the poisoned
/// guard's inner value rather than cascade the failure.
trait LockRecover<T> {
    fn lock_recover(&self) -> MutexGuard<'_, T>;
}

impl<T> LockRecover<T> for Mutex<T> {
    fn lock_recover(&self) -> MutexGuard<'_, T> {
        self.lock().unwrap_or_else(|poisoned| {
            // Only fires on the poisoned path, so the happy path is unchanged
            // and this never spams. Surface it so the original panic that
            // poisoned the lock stays observable instead of being swallowed.
            log::warn!(
                "warning: recovered from a poisoned session-registry lock; a prior panic left it poisoned — continuing with recovered state"
            );
            poisoned.into_inner()
        })
    }
}

#[derive(Clone, Default)]
struct NativeSessionRegistry {
    sessions: Arc<Mutex<HashMap<String, NativeSessionHandle>>>,
}

#[derive(Clone, Default)]
struct NativeForwardRegistry {
    forwards: Arc<Mutex<HashMap<String, NativeForwardHandle>>>,
}

#[derive(Default)]
struct AppExitDrainGuard {
    in_progress: AtomicBool,
}

/// UX-3: gate for the main window's CloseRequested. While the renderer's
/// close guard is mounted (`renderer_ready`), the native side prevents the
/// close and forwards the request to the renderer
/// (terminal_workspace://window-close-requested, payload = request sequence
/// number) so it can check for active file transfers before deciding. When the
/// renderer confirms, `terminal_workspace_confirm_close_window` sets the
/// one-shot `confirmed` token and closes the window; the interceptor consumes
/// the token and lets that one close through (swap() keeps it single-use).
///
/// The renderer can never veto a close indefinitely: if its close guard is not
/// mounted (it failed before AppShell rendered, or the top-level ErrorBoundary
/// replaced it) the close goes straight through, and a forwarded request the
/// renderer does not acknowledge within WINDOW_CLOSE_ACK_TIMEOUT_MS is closed
/// anyway. Only an acknowledged request may wait on the user's confirmation.
#[derive(Default)]
struct WindowCloseGate {
    confirmed: AtomicBool,
    renderer_ready: AtomicBool,
    requested_seq: AtomicU64,
    acked_seq: AtomicU64,
}

#[derive(Debug, PartialEq, Eq)]
enum WindowCloseDecision {
    /// Let the close proceed.
    Allow,
    /// Veto the close and ask the renderer, tagging the request with `seq`.
    Forward { seq: u64 },
}

impl WindowCloseGate {
    fn decide(&self) -> WindowCloseDecision {
        if self.confirmed.swap(false, Ordering::SeqCst) {
            return WindowCloseDecision::Allow;
        }
        if !self.renderer_ready.load(Ordering::SeqCst) {
            return WindowCloseDecision::Allow;
        }
        WindowCloseDecision::Forward {
            seq: self.requested_seq.fetch_add(1, Ordering::SeqCst) + 1,
        }
    }

    fn acknowledge(&self, seq: u64) {
        self.acked_seq.fetch_max(seq, Ordering::SeqCst);
    }

    fn request_unanswered(&self, seq: u64) -> bool {
        self.acked_seq.load(Ordering::SeqCst) < seq
    }
}

/// UX-3: renderer-confirmed window close. Holds the one-shot gate token and
/// closes the main window; the CloseRequested interceptor consumes the token
/// and lets this close through. Called from close-guard-store once the user
/// confirms past any active-transfer warning (or immediately when no
/// transfers are active).
#[tauri::command]
fn terminal_workspace_confirm_close_window(
    window: tauri::WebviewWindow,
    gate: tauri::State<'_, WindowCloseGate>,
) -> Result<(), String> {
    gate.confirmed.store(true, Ordering::SeqCst);
    window.close().map_err(|error| error.to_string())
}

/// UX-3: the renderer reports whether its window-close listener is mounted.
/// Until it says ready (and again after it unmounts), closes are not vetoed.
#[tauri::command]
fn terminal_workspace_set_close_guard_ready(ready: bool, gate: tauri::State<'_, WindowCloseGate>) {
    gate.renderer_ready.store(ready, Ordering::SeqCst);
}

/// UX-3: the renderer received close request `seq` and now owns the decision
/// (it may keep a confirmation dialog open as long as the user needs).
#[tauri::command]
fn terminal_workspace_ack_close_request(seq: u64, gate: tauri::State<'_, WindowCloseGate>) {
    gate.acknowledge(seq);
}

/// UX-3: veto the close and hand request `seq` to the renderer, then close the
/// window anyway if the renderer does not acknowledge it in time.
fn forward_window_close_request(app_handle: &tauri::AppHandle, seq: u64) {
    let Some(window) = app_handle.get_webview_window("main") else {
        return;
    };
    if let Err(error) = window.emit(WINDOW_CLOSE_REQUESTED_EVENT, seq) {
        log::warn!("[terminal-workspace] failed to forward window close request: {error}");
    }
    let app_handle = app_handle.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(WINDOW_CLOSE_ACK_TIMEOUT_MS));
        let gate = app_handle.state::<WindowCloseGate>();
        if !gate.request_unanswered(seq) {
            return;
        }
        log::warn!(
            "[terminal-workspace] renderer did not answer window close request; closing anyway"
        );
        gate.confirmed.store(true, Ordering::SeqCst);
        if let Some(window) = app_handle.get_webview_window("main") {
            if let Err(error) = window.close() {
                log::warn!("[terminal-workspace] failed to close unresponsive window: {error}");
            }
        }
    });
}

#[derive(Clone)]
struct NativeSessionHandle {
    command_sender: Sender<NativeSessionCommand>,
    host: BackendHostConnection,
    state: Arc<Mutex<NativeSessionState>>,
}

#[derive(Clone)]
struct NativeForwardHandle {
    killer: Arc<Mutex<Box<dyn ChildKiller + Send + Sync>>>,
    record: PortForwardRecord,
}

#[derive(Default)]
struct NativeSessionState {
    buffered_messages: Vec<String>,
    connection_state: String,
    stream_id: Option<String>,
    sandbox_start: SandboxStart,
}

#[derive(Default)]
enum SandboxStart {
    #[default]
    Unmanaged,
    Waiting(Arc<Condvar>),
    Attached,
    Cancelled,
}

#[derive(Clone)]
enum NativeSessionCommand {
    Close,
    Input(String),
    Resize { cols: u16, rows: u16 },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PromptResponseKind {
    Password,
    Passphrase,
}

#[derive(Clone)]
struct PromptResponse {
    kind: PromptResponseKind,
    value: String,
}

enum JumpSessionEvent {
    Eof,
    Error(String),
    // #194: raw bytes, not text. Decoding here would be per-read decoding by
    // another name, which is the bug. `Error` stays a String because it comes
    // from Rust error formatting, not the terminal stream.
    Output(Vec<u8>),
}

struct ExternalCommandSessionSpec {
    command: CommandBuilder,
    exit_label: String,
    prompt_responses: Vec<PromptResponse>,
    cleanup_dir: Option<PathBuf>,
}

struct NativeSshControlContext {
    config_path: PathBuf,
    session_dir: PathBuf,
    target_alias: String,
}

struct NativeSessionCommandWakeReader {
    reader: UnixStream,
}

struct NativeSessionCommandWakeWriter {
    writer: UnixStream,
}

fn host_requires_trusted_key(host: &BackendHostConnection) -> bool {
    // Default to "requireTrusted" when absent for the same secure-by-default
    // reason the TS layer flipped its default. Only an explicit "allowUnknown"
    // opts a host out of strict checking. SSH and Mosh are the only protocols
    // for which trusted-host-key checking is meaningful.
    if host.protocol != "ssh" && host.protocol != "mosh" {
        return false;
    }
    !matches!(host.host_key_policy.as_deref(), Some("allowUnknown"))
}

fn default_backend_protocol() -> String {
    "ssh".to_string()
}

/// Reject identity ids that are obviously empty / malformed. The renderer
/// only forwards UUIDs from the persisted identities store; this guard
/// catches a rogue caller passing whitespace or empty so we don't probe
/// the empty Keychain account by accident.
fn validate_identity_id(identity_id: &str) -> Result<(), String> {
    let trimmed = identity_id.trim();
    if trimmed.is_empty() {
        return Err("Identity id is required".to_string());
    }
    if trimmed.len() > 256 {
        return Err("Identity id is unreasonably long".to_string());
    }
    Ok(())
}

/// Reject fingerprints that are obviously empty / malformed. The rest of the
/// validation lives in the renderer (only known fingerprints from the keys
/// store are forwarded), this is a defense-in-depth check that prevents an
/// XSS-bypassed caller from probing arbitrary Keychain accounts. The
/// fingerprint format is `SHA256:<43 base64 chars>` for SHA-256 and
/// `MD5:xx:xx:..` for legacy MD5. We require the prefix and a non-empty
/// payload, but do not validate the inner format strictly — Keychain
/// accounts are arbitrary strings, and rejecting future fingerprint
/// algorithms would create an upgrade footgun.
fn validate_key_fingerprint(fingerprint: &str) -> Result<(), String> {
    let trimmed = fingerprint.trim();
    if trimmed.is_empty() {
        return Err("Key fingerprint is required".to_string());
    }
    let Some((algo, payload)) = trimmed.split_once(':') else {
        return Err(format!(
            "Key fingerprint must use ALGO:VALUE format, got {trimmed:?}"
        ));
    };
    if algo.is_empty() || payload.trim().is_empty() {
        return Err("Key fingerprint algorithm and value must both be non-empty".to_string());
    }
    Ok(())
}

fn next_session_stream_id() -> String {
    SESSION_STREAM_COUNTER
        .fetch_add(1, Ordering::Relaxed)
        .to_string()
}

fn next_native_session_id() -> String {
    format!(
        "native-{}",
        NATIVE_SESSION_COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

fn next_native_forward_id() -> String {
    format!(
        "forward-{}",
        NATIVE_FORWARD_COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

fn expand_home(pathname: &str) -> PathBuf {
    if let Some(stripped) = pathname.strip_prefix("~/") {
        if let Some(home_dir) = env::var_os("HOME") {
            return PathBuf::from(home_dir).join(stripped);
        }
    }

    PathBuf::from(pathname)
}

fn key_command_failure_json(error: KeyCommandFailure) -> String {
    serde_json::to_string(&error)
        .unwrap_or_else(|serialization_error| format!("key command failure: {serialization_error}"))
}

fn key_command_failure_reason(error: &KeyCommandFailure) -> &'static str {
    match error {
        KeyCommandFailure::PathRequired => "path-required",
        KeyCommandFailure::KeyBodyRequired => "key-body-required",
        KeyCommandFailure::PathMustBeAbsolute { .. } => "path-must-be-absolute",
        KeyCommandFailure::PathOutsideAllowedRoots { .. } => "path-outside-allowed-roots",
        KeyCommandFailure::ParentDirectoryUnavailable { .. } => "parent-directory-unavailable",
        KeyCommandFailure::PathAlreadyExists { .. } => "path-already-exists",
        KeyCommandFailure::PrivateKeyUnreadable { .. } => "private-key-unreadable",
        KeyCommandFailure::PrivateKeyWriteFailed { .. } => "private-key-write-failed",
        KeyCommandFailure::UnsupportedKeyType => "unsupported-key-type",
        KeyCommandFailure::PassphraseContainsNewline => "passphrase-contains-newline",
        KeyCommandFailure::SshKeygenUnavailable { .. } => "ssh-keygen-unavailable",
        KeyCommandFailure::SshKeygenFailed { .. } => "ssh-keygen-failed",
        KeyCommandFailure::InvalidKeyMetadata { .. } => "invalid-key-metadata",
        KeyCommandFailure::WorkerFailed { .. } => "worker-failed",
    }
}

fn validate_connection_identity_key_path(private_key_path: &str) -> Result<PathBuf, String> {
    let resolved_path = expand_home(private_key_path);
    validate_user_owned_key_path(&resolved_path, private_key_path)
        .map_err(key_command_failure_json)?;
    Ok(resolved_path)
}

fn resolve_command_path(candidates: &[&str]) -> Option<PathBuf> {
    for candidate in candidates {
        let candidate_path = PathBuf::from(candidate);
        if candidate_path.is_absolute() {
            if candidate_path.is_file() {
                return Some(candidate_path);
            }
            continue;
        }

        if let Some(paths) = env::var_os("PATH") {
            for directory in env::split_paths(&paths) {
                let resolved = directory.join(candidate);
                if resolved.is_file() {
                    return Some(resolved);
                }
            }
        }
    }

    None
}

/// Read an environment variable that has a current name and a legacy one.
///
/// #490: the `TERMSNIP_*` names are the ones the app shipped under, so a
/// script or a shell profile that sets them keeps working. The current
/// `TERM_WORKSPACE_*` name wins when both are set, so a user who migrates
/// their environment does not silently keep the old value.
///
/// A blank value is a placeholder, not an override — the same rule
/// `scripts/load-env.sh` applies — so it does not shadow the name that does
/// carry a value. This matches the Node backend's `envWithLegacyAlias`.
fn env_var_with_legacy_alias(current: &str, legacy: &str) -> Option<OsString> {
    env::var_os(current)
        .filter(|value| !value.is_empty())
        .or_else(|| env::var_os(legacy).filter(|value| !value.is_empty()))
}

/// Resolve a command override that may be set under either its current
/// `TERM_WORKSPACE_*` name or its legacy `TERMSNIP_*` one. See
/// `env_var_with_legacy_alias` for which one wins.
fn resolve_command_path_with_aliased_override(
    current_env: &str,
    legacy_env: &str,
    candidates: &[&str],
) -> Option<PathBuf> {
    if let Some(path) = env_var_with_legacy_alias(current_env, legacy_env) {
        let candidate = PathBuf::from(path);
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    resolve_command_path(candidates)
}

fn shell_quote(value: &str) -> String {
    if value
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || "/._:-=@".contains(character))
    {
        return value.to_string();
    }

    format!("'{}'", value.replace('\'', "'\\''"))
}

fn configure_command_environment(command: &mut CommandBuilder, host: &BackendHostConnection) {
    if let Some(environment) = get_channel_environment(&host.environment) {
        for (key, value) in environment {
            command.env(key, value);
        }
    }
}

fn protocol_runtime_response(
    protocol: &str,
    available: bool,
    client: Option<&str>,
    resolved_path: Option<String>,
    message: String,
    install_hint: Option<String>,
) -> ProtocolRuntimeStatusResponse {
    ProtocolRuntimeStatusResponse {
        available,
        client: client.map(str::to_string),
        install_hint,
        message,
        protocol: protocol.to_string(),
        resolved_path,
    }
}

fn build_protocol_runtime_status(protocol: &str) -> ProtocolRuntimeStatusResponse {
    match protocol {
        "ssh" => protocol_runtime_response(
            protocol,
            true,
            None,
            None,
            "SSH sessions are available through the native transport stack.".to_string(),
            None,
        ),
        "localShell" => {
            let shell = env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
            protocol_runtime_response(
                protocol,
                true,
                Some("shell"),
                Some(shell.clone()),
                format!("Local shell sessions will launch with {shell}."),
                None,
            )
        }
        "telnet" => match resolve_command_path_with_aliased_override(
            "TERM_WORKSPACE_TELNET_PATH",
            "TERMSNIP_TELNET_PATH",
            &["/usr/bin/telnet", "telnet"],
        ) {
            Some(path) => protocol_runtime_response(
                protocol,
                true,
                Some("telnet"),
                Some(path.to_string_lossy().into_owned()),
                "Telnet client resolved for native session launch.".to_string(),
                None,
            ),
            None => protocol_runtime_response(
                protocol,
                false,
                Some("telnet"),
                None,
                "Telnet client is not installed on this workstation.".to_string(),
                Some(
                    "Install a telnet client or save this host as SSH/local shell until one is available."
                        .to_string(),
                ),
            ),
        },
        "serial" => {
            if let Some(path) = resolve_command_path_with_aliased_override(
                "TERM_WORKSPACE_SCREEN_PATH",
                "TERMSNIP_SCREEN_PATH",
                &["/usr/bin/screen", "screen"],
            ) {
                protocol_runtime_response(
                    protocol,
                    true,
                    Some("screen"),
                    Some(path.to_string_lossy().into_owned()),
                    "Serial sessions will launch with screen.".to_string(),
                    None,
                )
            } else if let Some(path) =
                resolve_command_path_with_aliased_override("TERM_WORKSPACE_CU_PATH", "TERMSNIP_CU_PATH", &["/usr/bin/cu", "cu"])
            {
                protocol_runtime_response(
                    protocol,
                    true,
                    Some("cu"),
                    Some(path.to_string_lossy().into_owned()),
                    "Serial sessions will launch with cu.".to_string(),
                    None,
                )
            } else {
                protocol_runtime_response(
                    protocol,
                    false,
                    Some("screen|cu"),
                    None,
                    "Serial runtime requires either screen or cu.".to_string(),
                    Some(
                        "Install `screen` or `cu` so this workstation can open serial sessions."
                            .to_string(),
                    ),
                )
            }
        }
        "mosh" => match resolve_command_path_with_aliased_override(
            "TERM_WORKSPACE_MOSH_PATH",
            "TERMSNIP_MOSH_PATH",
            &[
                "/opt/homebrew/bin/mosh",
                "/usr/local/bin/mosh",
                "/usr/bin/mosh",
                "mosh",
            ],
        ) {
            Some(path) => protocol_runtime_response(
                protocol,
                true,
                Some("mosh"),
                Some(path.to_string_lossy().into_owned()),
                "Mosh client resolved for native session launch.".to_string(),
                None,
            ),
            None => protocol_runtime_response(
                protocol,
                false,
                Some("mosh"),
                None,
                "Mosh client is not installed on this workstation.".to_string(),
                Some(
                    "Install `mosh` so the native client can launch this session, or use SSH until it is available."
                        .to_string(),
                ),
            ),
        },
        other => protocol_runtime_response(
            other,
            false,
            None,
            None,
            format!("Unsupported protocol runtime: {other}."),
            None,
        ),
    }
}

/// Reject control characters (newline, CR, NUL, …) in any field that flows into
/// the generated ssh_config or a spawned client's argv. Without this a
/// renderer-XSS could put a newline in a hostname/username and inject arbitrary
/// OpenSSH directives (ProxyCommand / LocalCommand → local code execution); see
/// build_native_ssh_config, whose `openssh_config_value` refuses them as well.
fn reject_control_chars(field: &str, value: &str) -> Result<(), String> {
    if value.chars().any(char::is_control) {
        return Err(format!("{field} contains illegal control characters"));
    }
    Ok(())
}

fn validate_network_host(
    host: &BackendHostConnection,
    require_username: bool,
) -> Result<(), String> {
    if host.hostname.trim().is_empty() || host.port == 0 {
        return Err("Missing host connection fields".to_string());
    }

    if require_username && host.username.trim().is_empty() {
        return Err("Missing host connection fields".to_string());
    }

    reject_control_chars("Hostname", &host.hostname)?;
    if require_username {
        reject_control_chars("Username", &host.username)?;
    }

    Ok(())
}

/// #152(a): telnet takes the hostname as a bare positional argument
/// (`main.rs`'s telnet branch does `command.arg(host.hostname)`), so a hostname
/// beginning with `-` is handed to the client where it reads a flag.
///
/// Rejecting is deliberate rather than inserting a `--` separator. Apple's
/// telnet uses getopt and would honour `--`, but `TERM_WORKSPACE_TELNET_PATH` lets an
/// operator substitute a different client whose parser we have not verified —
/// and a value that must never be a flag is better refused than escaped for one
/// specific implementation. No DNS name, IPv4 or IPv6 literal can begin with a
/// dash, so nothing legitimate is lost.
fn validate_telnet_host(host: &BackendHostConnection) -> Result<(), String> {
    validate_network_host(host, false)?;
    validate_remote_hostname(&host.hostname)
}

fn validate_mosh_host(host: &BackendHostConnection) -> Result<(), String> {
    validate_network_host(host, true)?;
    validate_remote_hostname(&host.hostname)?;

    // Mosh passes user@host on to OpenSSH as well as parsing it itself.
    // A leading dash must never turn a saved login into either tool's option.
    if host.username.starts_with('-') {
        return Err("Mosh username cannot start with '-'".to_string());
    }

    if host.auth_method == "password" && host.password.is_empty() {
        return Err("Password auth selected but no password provided".to_string());
    }

    if host.auth_method == "privateKey" && host.private_key_path.trim().is_empty() {
        return Err("Private key auth selected but no key path provided".to_string());
    }

    if !host.private_key_path.trim().is_empty() {
        reject_control_chars("Private key path", &host.private_key_path)?;
    }

    // Defense-in-depth: mirror validate_ssh_host — a mosh host that requires a
    // trusted key must not fall through to the accept-new TOFU branch in
    // build_mosh_ssh_command when no key has been pinned.
    if approved_host_key(host)?.is_none() && host_requires_trusted_key(host) {
        return Err(format!(
            "Trusted host key required for {}:{} but none was provided. Scan and trust the host first.",
            host.hostname, host.port
        ));
    }

    Ok(())
}

fn build_mosh_ssh_command(
    host: &BackendHostConnection,
    known_hosts_path: Option<&PathBuf>,
) -> Result<String, String> {
    let mut arguments = vec![
        "/usr/bin/ssh".to_string(),
        "-p".to_string(),
        host.port.to_string(),
        "-o".to_string(),
        "BatchMode=no".to_string(),
        "-o".to_string(),
        "GlobalKnownHostsFile=/dev/null".to_string(),
    ];

    if let Some(known_hosts_path) = known_hosts_path {
        arguments.push("-o".to_string());
        arguments.push(format!(
            "UserKnownHostsFile={}",
            openssh_config_path(known_hosts_path)?
        ));
    }

    if approved_host_key(host)?.is_some() {
        arguments.push("-o".to_string());
        arguments.push("StrictHostKeyChecking=yes".to_string());
    } else {
        arguments.push("-o".to_string());
        arguments.push("StrictHostKeyChecking=accept-new".to_string());
    }

    if host.agent_forwarding && env::var_os("SSH_AUTH_SOCK").is_some() {
        arguments.push("-A".to_string());
    }

    if host.auth_method == "privateKey" && !host.private_key_path.trim().is_empty() {
        let private_key_path = validate_connection_identity_key_path(&host.private_key_path)?;
        // Not `-i`: ssh checks that path before it expands `%` tokens and uses
        // it after, so no spelling of a path containing `%` works there.
        arguments.push("-o".to_string());
        arguments.push(format!(
            "IdentityFile={}",
            openssh_config_path(&private_key_path)?
        ));
        arguments.push("-o".to_string());
        arguments.push("IdentitiesOnly=yes".to_string());
    }

    Ok(arguments
        .iter()
        .map(|argument| shell_quote(argument))
        .collect::<Vec<_>>()
        .join(" "))
}

/// Writes the approved key, if any, to the session folder and builds the ssh
/// command that uses it. The folder is removed again when either step fails.
fn stage_mosh_ssh_command(
    host: &BackendHostConnection,
    session_dir: Option<&PathBuf>,
) -> Result<String, String> {
    session_dir
        .map(|session_dir| write_native_known_hosts(host, session_dir))
        .transpose()
        .and_then(|known_hosts_path| build_mosh_ssh_command(host, known_hosts_path.as_ref()))
        .inspect_err(|_| {
            if let Some(session_dir) = session_dir {
                let _ = fs::remove_dir_all(session_dir);
            }
        })
}

fn build_external_command_session_spec(
    host: &BackendHostConnection,
    session_id: &str,
) -> Result<ExternalCommandSessionSpec, String> {
    if let Some(action) =
        SandboxSession::from_connection(&host.protocol, host.sandbox_conversation.as_ref())
    {
        let action = action?;
        let home = env::var_os("HOME").map(PathBuf::from).ok_or_else(|| {
            "The Sandbox launcher needs the current macOS home directory.".to_string()
        })?;
        return Ok(ExternalCommandSessionSpec {
            command: action.command(&home)?,
            exit_label: action.label().to_string(),
            prompt_responses: Vec::new(),
            cleanup_dir: None,
        });
    }
    // These entries describe remote/device connections, not permission to
    // configure a local interpreter or loader (for example PERL5OPT in mosh).
    // Reject rather than silently apply or discard saved environment settings.
    if host.protocol != "localShell" && get_channel_environment(&host.environment).is_some() {
        return Err(
            "Session environment is supported only for SSH and local shell sessions. Remove environment settings from this connection.".to_string(),
        );
    }
    match host.protocol.as_str() {
        "localShell" => {
            let shell = env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
            let mut command = CommandBuilder::new(shell);
            command.arg("-l");
            // A Finder launch may supply no TERM, while a CLI launch may
            // inherit one describing the enclosing terminal. The local PTY
            // is rendered by our xterm.js pane in both cases.
            command.env("TERM", "xterm-256color");
            command.env("COLORTERM", "truecolor");
            if let Some(home_dir) = env::var_os("HOME") {
                command.cwd(PathBuf::from(home_dir));
            }
            configure_command_environment(&mut command, host);

            Ok(ExternalCommandSessionSpec {
                command,
                exit_label: "Local shell".to_string(),
                prompt_responses: Vec::new(),
                cleanup_dir: None,
            })
        }
        "telnet" => {
            let executable = resolve_command_path_with_aliased_override(
                "TERM_WORKSPACE_TELNET_PATH",
                "TERMSNIP_TELNET_PATH",
                &["/usr/bin/telnet", "telnet"],
            )
            .ok_or_else(|| "Telnet client is not installed on this workstation".to_string())?;
            let mut command = CommandBuilder::new(executable);
            command.arg(host.hostname.clone());
            command.arg(host.port.to_string());

            Ok(ExternalCommandSessionSpec {
                command,
                exit_label: "Telnet session".to_string(),
                prompt_responses: Vec::new(),
                cleanup_dir: None,
            })
        }
        "serial" => {
            let command = if let Some(executable) = resolve_command_path_with_aliased_override(
                "TERM_WORKSPACE_SCREEN_PATH",
                "TERMSNIP_SCREEN_PATH",
                &["/usr/bin/screen", "screen"],
            ) {
                let mut command = CommandBuilder::new(executable);
                // #152(a): the configured device is data even when its name
                // begins with '-'. screen's parser consumes `--` and stops
                // reading options, so the device cannot be taken as a flag.
                command.arg("--");
                command.arg(host.hostname.clone());
                command.arg(host.port.to_string());
                command
            } else if let Some(executable) = resolve_command_path_with_aliased_override(
                "TERM_WORKSPACE_CU_PATH",
                "TERMSNIP_CU_PATH",
                &["/usr/bin/cu", "cu"],
            ) {
                let mut command = CommandBuilder::new(executable);
                command.arg("-l");
                command.arg(host.hostname.clone());
                command.arg("-s");
                command.arg(host.port.to_string());
                command
            } else {
                return Err(
                    "Serial runtime requires either `screen` or `cu` to be installed".to_string(),
                );
            };

            Ok(ExternalCommandSessionSpec {
                command,
                exit_label: "Serial session".to_string(),
                prompt_responses: Vec::new(),
                cleanup_dir: None,
            })
        }
        "mosh" => {
            let executable = resolve_command_path_with_aliased_override(
                "TERM_WORKSPACE_MOSH_PATH",
                "TERMSNIP_MOSH_PATH",
                &[
                    "/opt/homebrew/bin/mosh",
                    "/usr/local/bin/mosh",
                    "/usr/bin/mosh",
                    "mosh",
                ],
            )
            .ok_or_else(|| "Mosh client is not installed on this workstation".to_string())?;
            let cleanup_dir = if host.known_host_public_key.is_some() {
                Some(create_native_ssh_session_dir(session_id)?)
            } else {
                None
            };
            let ssh_command = stage_mosh_ssh_command(host, cleanup_dir.as_ref())?;
            let mut command = CommandBuilder::new(executable);
            command.arg(format!("--ssh={ssh_command}"));
            command.arg("--");
            command.arg(format!("{}@{}", host.username, host.hostname));

            Ok(ExternalCommandSessionSpec {
                command,
                exit_label: "Mosh session".to_string(),
                prompt_responses: build_prompt_responses(host),
                cleanup_dir,
            })
        }
        other => Err(format!("Unsupported external session protocol: {other}")),
    }
}

/// #483: where the PTY session loops send their stream events. Production uses
/// the Tauri `AppHandle`; tests use a recorder, so the loops can run under test
/// without a window or a Tauri runtime.
trait SessionEventSink: Send + 'static {
    fn emit_stream_event(&self, event: SessionStreamEvent);
}

impl<R: Runtime> SessionEventSink for AppHandle<R> {
    fn emit_stream_event(&self, event: SessionStreamEvent) {
        // Log a dropped emit instead of swallowing it: losing a "close" event, for
        // example, leaves the UI showing a connected tab for a session that has
        // actually ended. `kind` is a &'static str, so capturing it before the move
        // adds no allocation on the hot output path.
        let kind = event.kind;
        if let Err(error) = self.emit(SESSION_STREAM_EVENT_NAME, event) {
            log::warn!("warning: dropped '{kind}' session stream event: {error}");
        }
    }
}

fn emit_session_stream_event<E: SessionEventSink>(app: &E, event: SessionStreamEvent) {
    app.emit_stream_event(event);
}

fn get_native_session(
    registry: &NativeSessionRegistry,
    session_id: &str,
) -> Option<NativeSessionHandle> {
    registry.sessions.lock_recover().get(session_id).cloned()
}

fn insert_native_session(
    registry: &NativeSessionRegistry,
    session_id: &str,
    handle: NativeSessionHandle,
) {
    registry
        .sessions
        .lock_recover()
        .insert(session_id.to_string(), handle);
}

fn remove_native_session(
    registry: &NativeSessionRegistry,
    session_id: &str,
) -> Option<NativeSessionHandle> {
    let handle = registry.sessions.lock_recover().remove(session_id)?;
    // Cancel a deferred Sandbox launch if the renderer closed before attach.
    let mut state = handle.state.lock_recover();
    if let SandboxStart::Waiting(signal) = &state.sandbox_start {
        signal.notify_one();
    }
    if !matches!(state.sandbox_start, SandboxStart::Unmanaged) {
        state.sandbox_start = SandboxStart::Cancelled;
    }
    drop(state);
    Some(handle)
}

fn wait_for_sandbox_stream(
    registry: &NativeSessionRegistry,
    session_id: &str,
    state: &Mutex<NativeSessionState>,
    signal: &Condvar,
    timeout: Duration,
) -> bool {
    let (mut state, _) = signal
        .wait_timeout_while(state.lock_recover(), timeout, |state| {
            matches!(state.sandbox_start, SandboxStart::Waiting(_))
        })
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if matches!(state.sandbox_start, SandboxStart::Attached) {
        return true;
    }

    // Publish cancellation under the same lock the opener uses, even if it
    // already cloned the handle. Either attach or timeout wins the gate.
    state.sandbox_start = SandboxStart::Cancelled;
    drop(state);
    remove_native_session(registry, session_id);
    false
}

/// #148: how many native SSH sessions are currently live. Used to refuse an
/// update-install-and-restart that would tear them down without the user
/// knowing. Sessions are removed from the registry on close, so the map's
/// length is the live count.
fn live_native_session_count(registry: &NativeSessionRegistry) -> usize {
    registry.sessions.lock_recover().len()
}

fn drain_native_sessions_for_app_exit(registry: &NativeSessionRegistry, timeout: Duration) -> bool {
    drain_native_sessions_for_app_exit_with_sleep(registry, timeout, thread::sleep)
}

fn drain_native_sessions_for_app_exit_with_sleep<F>(
    registry: &NativeSessionRegistry,
    timeout: Duration,
    mut sleep: F,
) -> bool
where
    F: FnMut(Duration),
{
    let live_handles: Vec<NativeSessionHandle> =
        registry.sessions.lock_recover().values().cloned().collect();
    for handle in live_handles {
        let _ = handle.command_sender.try_send(NativeSessionCommand::Close);
    }

    if live_native_session_count(registry) == 0 {
        return true;
    }

    let started = Instant::now();
    let poll_interval = Duration::from_millis(NATIVE_SESSION_POLL_INTERVAL_MS);
    loop {
        if live_native_session_count(registry) == 0 {
            return true;
        }

        let elapsed = started.elapsed();
        if elapsed >= timeout {
            return false;
        }

        sleep((timeout - elapsed).min(poll_interval));
    }
}

fn insert_native_forward(
    registry: &NativeForwardRegistry,
    forward_id: &str,
    handle: NativeForwardHandle,
) {
    registry
        .forwards
        .lock_recover()
        .insert(forward_id.to_string(), handle);
}

fn remove_native_forward(
    registry: &NativeForwardRegistry,
    forward_id: &str,
) -> Option<NativeForwardHandle> {
    registry.forwards.lock_recover().remove(forward_id)
}

fn list_native_forwards(
    registry: &NativeForwardRegistry,
    session_id: &str,
) -> Vec<PortForwardRecord> {
    registry
        .forwards
        .lock_recover()
        .values()
        .filter(|handle| handle.record.session_id == session_id)
        .map(|handle| handle.record.clone())
        .collect()
}

fn close_native_forward_handle(handle: NativeForwardHandle) {
    let mut killer = handle.killer.lock_recover();
    let _ = killer.kill();
}

fn close_native_forwards_for_session(registry: &NativeForwardRegistry, session_id: &str) {
    let forward_ids = registry
        .forwards
        .lock_recover()
        .values()
        .filter(|handle| handle.record.session_id == session_id)
        .map(|handle| handle.record.id.clone())
        .collect::<Vec<_>>();

    for forward_id in forward_ids {
        if let Some(handle) = remove_native_forward(registry, &forward_id) {
            close_native_forward_handle(handle);
        }
    }
}

fn emit_native_session_message<E: SessionEventSink>(
    app: &E,
    session_id: &str,
    state: &Arc<Mutex<NativeSessionState>>,
    message: String,
) {
    let stream_id = {
        let mut state = state.lock_recover();
        match state.stream_id.clone() {
            Some(stream_id) => Some(stream_id),
            None => {
                state.buffered_messages.push(message.clone());
                if state.buffered_messages.len() > NATIVE_SESSION_BUFFER_LIMIT {
                    let excess = state.buffered_messages.len() - NATIVE_SESSION_BUFFER_LIMIT;
                    state.buffered_messages.drain(0..excess);
                }
                None
            }
        }
    };

    if let Some(stream_id) = stream_id {
        emit_session_stream_event(
            app,
            SessionStreamEvent {
                data: Some(message),
                kind: "message",
                message: None,
                session_id: session_id.to_string(),
                stream_id,
            },
        );
    }
}

fn set_native_session_connection_state<E: SessionEventSink>(
    app: &E,
    session_id: &str,
    state: &Arc<Mutex<NativeSessionState>>,
    next_state: &str,
) {
    {
        let mut state = state.lock_recover();
        state.connection_state = next_state.to_string();
    }

    emit_native_session_message(
        app,
        session_id,
        state,
        encode_session_message("status", json!({ "state": next_state })),
    );
}

fn emit_native_session_output<E: SessionEventSink>(
    app: &E,
    session_id: &str,
    state: &Arc<Mutex<NativeSessionState>>,
    output: String,
) {
    emit_native_session_message(
        app,
        session_id,
        state,
        encode_session_message("data", json!({ "data": output })),
    );
}

fn emit_native_session_error<E: SessionEventSink>(
    app: &E,
    session_id: &str,
    state: &Arc<Mutex<NativeSessionState>>,
    error: String,
) {
    emit_native_session_message(
        app,
        session_id,
        state,
        encode_session_message("error", json!({ "message": error })),
    );
}

fn should_use_native_session(host: &BackendHostConnection) -> bool {
    if is_sandbox_protocol(&host.protocol) {
        return cfg!(target_os = "macos");
    }
    match host.protocol.as_str() {
        "localShell" => true,
        "telnet" => true,
        "serial" => true,
        "mosh" => true,
        "ssh" => host.auth_method != "none",
        _ => false,
    }
}

pub(crate) fn validate_ssh_host(host: &BackendHostConnection) -> Result<(), String> {
    if host.protocol != "ssh" {
        return Err(format!(
            "Unsupported SSH transport protocol: {}",
            host.protocol
        ));
    }

    if host.hostname.trim().is_empty() || host.username.trim().is_empty() || host.port == 0 {
        return Err("Missing host connection fields".to_string());
    }

    reject_control_chars("Hostname", &host.hostname)?;
    validate_remote_hostname(&host.hostname)?;
    reject_control_chars("Username", &host.username)?;
    if !host.private_key_path.trim().is_empty() {
        reject_control_chars("Private key path", &host.private_key_path)?;
    }

    if host.port > u32::from(u16::MAX) {
        return Err("SSH port must be between 1 and 65535".to_string());
    }

    if host.auth_method == "password" && host.password.is_empty() {
        return Err("Password auth selected but no password provided".to_string());
    }

    if host.auth_method == "privateKey" && host.private_key_path.trim().is_empty() {
        return Err("Private key auth selected but no key path provided".to_string());
    }

    if host.auth_method == "none" {
        return Err("Host is configured without SSH auth".to_string());
    }

    // Defense-in-depth: refuse to connect when a host requires a trusted key
    // and the renderer did not supply one. Mirrors the Node backend check in
    // apps/desktop/server/backend.mjs createConnectConfig().
    if approved_host_key(host)?.is_none() && host_requires_trusted_key(host) {
        return Err(format!(
            "Trusted host key required for {}:{} but none was provided. Scan and trust the host first.",
            host.hostname, host.port
        ));
    }

    if let Some(jump_host) = &host.jump_host {
        validate_ssh_host(jump_host)?;
    }

    Ok(())
}

fn validate_session_target(host: &BackendHostConnection) -> Result<(), String> {
    if is_sandbox_protocol(&host.protocol) {
        if !cfg!(target_os = "macos") {
            return Err("Sandbox sessions require the macOS desktop app.".to_string());
        }
        return Ok(());
    }
    match host.protocol.as_str() {
        "localShell" => Ok(()),
        "ssh" => validate_ssh_host(host),
        "telnet" => validate_telnet_host(host),
        "serial" => validate_network_host(host, false),
        "mosh" => validate_mosh_host(host),
        other => Err(format!("Unsupported session protocol: {other}")),
    }
}

fn authenticate_native_session(
    session: &mut Session,
    host: &BackendHostConnection,
) -> Result<(), IpcError> {
    match host.auth_method.as_str() {
        "password" => session
            .userauth_password(&host.username, &host.password)
            .map_err(IpcError::from)?,
        "privateKey" => {
            let private_key_path = validate_connection_identity_key_path(&host.private_key_path)?;
            session
                .userauth_pubkey_file(
                    &host.username,
                    None,
                    &private_key_path,
                    if host.passphrase.is_empty() {
                        None
                    } else {
                        Some(host.passphrase.as_str())
                    },
                )
                .map_err(IpcError::from)?
        }
        "none" => return Err(IpcError::internal("Host is configured without SSH auth")),
        _ => {
            return Err(IpcError::internal(format!(
                "Unsupported auth method: {}",
                host.auth_method
            )))
        }
    }

    if session.authenticated() {
        Ok(())
    } else {
        Err(IpcError::new(
            IpcErrorCode::AuthFailed,
            "SSH authentication failed",
        ))
    }
}

fn open_native_channel(session: &Session, host: &BackendHostConnection) -> Result<Channel, String> {
    let mut channel = session
        .channel_session()
        .map_err(|error| error.to_string())?;
    channel
        .request_pty(
            "xterm-256color",
            None,
            Some((
                u32::from(DEFAULT_TERMINAL_COLS),
                u32::from(DEFAULT_TERMINAL_ROWS),
                u32::from(DEFAULT_TERMINAL_PIXEL_WIDTH),
                u32::from(DEFAULT_TERMINAL_PIXEL_HEIGHT),
            )),
        )
        .map_err(|error| error.to_string())?;

    if let Some(environment) = get_channel_environment(&host.environment) {
        for (key, value) in environment {
            channel
                .setenv(&key, &value)
                .map_err(|error| error.to_string())?;
        }
    }

    if host.agent_forwarding && env::var_os("SSH_AUTH_SOCK").is_some() {
        let _ = channel.request_auth_agent_forwarding();
    }

    channel.shell().map_err(|error| error.to_string())?;
    Ok(channel)
}

/// Resolve `hostname:port` and TCP-connect with a bounded deadline so an
/// unreachable-but-routable host (dropped SYN) fails fast instead of hanging on
/// the OS TCP timeout. Tries each resolved address until one connects.
fn connect_tcp_with_timeout(
    hostname: &str,
    port: u16,
    timeout: Duration,
) -> Result<TcpStream, IpcError> {
    let addrs = (hostname, port).to_socket_addrs().map_err(|error| {
        IpcError::new(
            IpcErrorCode::DnsFailure,
            format!("could not resolve {hostname}:{port}: {error}"),
        )
    })?;
    let mut last_error: Option<io::Error> = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(stream) => return Ok(stream),
            Err(error) => last_error = Some(error),
        }
    }
    match last_error {
        Some(error) => Err(IpcError::new(
            classify_transport_error(&error),
            format!("could not connect to {hostname}:{port}: {error}"),
        )),
        None => Err(IpcError::new(
            IpcErrorCode::DnsFailure,
            format!("could not connect to {hostname}:{port}: no addresses resolved for {hostname}:{port}"),
        )),
    }
}

/// #151: the single host-key decision for the direct ssh2 path.
///
/// An explicit pin from the renderer (requireTrusted, or a host the user has
/// scanned and trusted) always wins and is checked exactly as before. When there
/// is no explicit pin, `allowUnknown` used to mean "skip verification entirely",
/// which left the host MITM-able on every connect. It now means trust-on-first-use
/// against a durable store: pin what the server first presents, and refuse if it
/// ever changes.
///
/// Called after `handshake()` and BEFORE any authentication, so credentials are
/// never sent to a host that failed this check.
fn verify_native_host_key(
    session: &Session,
    host: &BackendHostConnection,
    store: &NativeHostKeyStore,
) -> Result<(), IpcError> {
    let (actual_key, key_type) = session
        .host_key()
        .ok_or_else(|| IpcError::internal("SSH server did not present a host key"))?;
    // #475: the algorithm is checked first inside the decision, before the
    // approved-key comparison and the pin store, so neither an earlier approval
    // nor an existing pin lets a refused key through and it is never pinned.
    let (algorithm, presented) =
        native_host_keys::key_in_certificate(actual_key).unwrap_or_else(|| {
            (
                host_key_algorithm_name(key_type).to_string(),
                BASE64_STANDARD.encode(actual_key),
            )
        });
    decide_native_host_key(host, store, &algorithm, &presented)
}

/// The host-key decision once the presented key is known, split out of
/// `verify_native_host_key` so it can be tested without a live SSH session.
/// Refuses a refused algorithm (#475) first; then an approved key wins; then
/// trust on first use against the pin store.
fn decide_native_host_key(
    host: &BackendHostConnection,
    store: &NativeHostKeyStore,
    algorithm: &str,
    presented: &str,
) -> Result<(), IpcError> {
    if native_host_keys::is_refused_host_key_algorithm(algorithm) {
        return Err(IpcError::internal(native_host_keys::weak_host_key_message(
            &host.hostname,
            host.port,
        )));
    }

    if algorithm == native_host_keys::UNKNOWN_ALGORITHM {
        return Err(IpcError::internal(format!(
            "{}:{} offered a type of host key that this app does not support, so the connection \
             was refused and credentials were not sent.",
            host.hostname, host.port
        )));
    }

    if let Some(expected_key) = host.known_host_public_key.as_ref() {
        if presented != expected_key.as_str() {
            return Err(IpcError::new(
                IpcErrorCode::HostKeyMismatch,
                format!(
                    "Trusted host key mismatch for {}:{}.",
                    host.hostname, host.port
                ),
            ));
        }
        return Ok(());
    }

    if host_requires_trusted_key(host) {
        // Defence in depth: validate_ssh_host already refuses this combination.
        return Err(IpcError::internal(format!(
            "Trusted host key required for {}:{} but none was provided. Scan and trust the host first.",
            host.hostname, host.port
        )));
    }

    let pattern = known_hosts_host_pattern(host);
    match store.verify_or_pin(&pattern, algorithm, presented)? {
        HostKeyVerdict::Pinned | HostKeyVerdict::Matches => Ok(()),
        HostKeyVerdict::Mismatch { .. } => Err(IpcError::new(
            IpcErrorCode::HostKeyMismatch,
            format!(
                "Host key verification failed for {}:{}: the presented host key does not match the \
                 one first seen for this host. Credentials were not sent. This may indicate a \
                 machine-in-the-middle attack, or the host may have been rebuilt — re-scan and \
                 explicitly trust the replacement key before reconnecting.",
                host.hostname, host.port
            ),
        )),
    }
}

/// ssh2 reports the key type as an enum; the store records an OpenSSH-style
/// algorithm name so the file is readable and comparable to `known_hosts`.
/// An unrecognised type fails closed rather than being written ambiguously.
fn host_key_algorithm_name(key_type: ssh2::HostKeyType) -> &'static str {
    match key_type {
        ssh2::HostKeyType::Rsa => "ssh-rsa",
        ssh2::HostKeyType::Dss => "ssh-dss",
        ssh2::HostKeyType::Ecdsa256 => "ecdsa-sha2-nistp256",
        ssh2::HostKeyType::Ecdsa384 => "ecdsa-sha2-nistp384",
        ssh2::HostKeyType::Ecdsa521 => "ecdsa-sha2-nistp521",
        ssh2::HostKeyType::Ed25519 => "ssh-ed25519",
        ssh2::HostKeyType::Unknown => native_host_keys::UNKNOWN_ALGORITHM,
    }
}

/// The order to ask for host keys in: first the kind that is approved or recorded
/// for the host, as a server can have several, and then the usual order. OpenSSH
/// has the same one, so both see the same key of a new host.
///
/// This only chooses the key to ask for. Whatever the server presents is still
/// checked in `verify_native_host_key`.
fn order_host_key_names<'a>(mut names: Vec<&'a str>, known: Option<&str>) -> Vec<&'a str> {
    fn kind(name: &str) -> &str {
        match name {
            "rsa-sha2-256" | "rsa-sha2-512" => "ssh-rsa",
            _ => name,
        }
    }
    let known = known
        .map(kind)
        .filter(|known| !native_host_keys::is_refused_host_key_algorithm(known));
    // The sort is stable. The key itself comes before a certificate for it.
    names.sort_by_key(|name| {
        let certified = name.strip_suffix("-cert-v01@openssh.com");
        match (known == Some(kind(certified.unwrap_or(name))), certified) {
            (true, None) => 0,
            (true, Some(_)) => 1,
            (false, _) => 2,
        }
    });
    names
}

/// A session on this stream that is ready for the handshake.
fn new_native_session(
    tcp_stream: TcpStream,
    host: &BackendHostConnection,
    store: &NativeHostKeyStore,
) -> Result<Session, ssh2::Error> {
    let mut session = Session::new()?;
    session.set_tcp_stream(tcp_stream);
    // Bound handshake, auth and any other blocking IO, so that a stalled SSH
    // banner or an unresponsive host cannot hang a connection or a command.
    session.set_timeout(NATIVE_SSH_IO_TIMEOUT_MS);
    let known = match host.known_host_public_key {
        Some(_) => host.known_host_algorithm.clone(),
        None if host_requires_trusted_key(host) => None,
        None => store.recorded_algorithm(&known_hosts_host_pattern(host)),
    };
    let host_keys = order_host_key_names(
        session.supported_algs(ssh2::MethodType::HostKey)?,
        known.as_deref(),
    );
    session.method_pref(ssh2::MethodType::HostKey, &host_keys.join(","))?;
    Ok(session)
}

fn connect_native_session(
    host: &BackendHostConnection,
    store: &NativeHostKeyStore,
) -> Result<(Session, Channel), IpcError> {
    let port = u16::try_from(host.port)
        .map_err(|_| IpcError::internal("SSH port must be between 1 and 65535"))?;
    let tcp_stream = connect_tcp_with_timeout(
        &host.hostname,
        port,
        Duration::from_millis(NATIVE_SSH_CONNECT_TIMEOUT_MS),
    )?;
    let _ = tcp_stream.set_nodelay(true);

    let mut session = new_native_session(tcp_stream, host, store).map_err(IpcError::from)?;
    session.handshake().map_err(IpcError::from)?;

    verify_native_host_key(&session, host, store)?;

    authenticate_native_session(&mut session, host)?;
    let channel = open_native_channel(&session, host)?;
    session.set_blocking(false);

    Ok((session, channel))
}

fn write_jump_session_input(
    writer: &Arc<Mutex<Box<dyn Write + Send>>>,
    input: &str,
) -> Result<(), String> {
    // Unlike the registry/state locks, the writer wraps a live byte stream:
    // recovering a lock poisoned mid-write and continuing would interleave
    // this input with a half-written frame and desync the session. Fail this
    // one write cleanly instead (the caller surfaces the Err); a poisoned
    // writer does not cascade because each session owns its own writer.
    let mut writer = writer
        .lock()
        .map_err(|_| "jump session writer lock poisoned".to_string())?;
    writer
        .write_all(input.as_bytes())
        .map_err(|error| error.to_string())?;
    writer.flush().map_err(|error| error.to_string())
}

fn resize_jump_session_pty(
    master: &mut Box<dyn MasterPty + Send>,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: cols.saturating_mul(8),
            pixel_height: rows.saturating_mul(16),
        })
        .map_err(|error| error.to_string())
}

/// #193: lets the two readers serve both a bounded live-session channel and the
/// unbounded channels the short-lived capture loops in `native_transport` use,
/// without duplicating the reader bodies.
trait JumpSessionEventSender: Send + 'static {
    /// `Err` means the receiver is gone — for a bounded sender this also wakes a
    /// send that was blocked on a full queue, so it is an exit signal, not a
    /// reason to retry.
    fn send_event(&self, event: JumpSessionEvent) -> Result<(), ()>;
}

impl JumpSessionEventSender for std::sync::mpsc::Sender<JumpSessionEvent> {
    fn send_event(&self, event: JumpSessionEvent) -> Result<(), ()> {
        self.send(event).map_err(|_| ())
    }
}

impl JumpSessionEventSender for std::sync::mpsc::SyncSender<JumpSessionEvent> {
    fn send_event(&self, event: JumpSessionEvent) -> Result<(), ()> {
        self.send(event).map_err(|_| ())
    }
}

/// Wakes a PTY session loop that is waiting for something to do. The slot holds
/// one token: a second wake before the loop has looked adds nothing, because
/// the loop drains everything queued each time it wakes. Whoever queues work
/// does so first and wakes the loop second, so no work is left unseen.
#[derive(Clone)]
struct PtyLoopWaker(mpsc::SyncSender<()>);

impl PtyLoopWaker {
    fn pair() -> (Self, Receiver<()>) {
        let (sender, receiver) = mpsc::sync_channel(1);
        (Self(sender), receiver)
    }

    fn wake(&self) {
        let _ = self.0.try_send(());
    }
}

/// The reader's end of a PTY session's output queue, which also wakes the loop
/// so output is picked up when it arrives instead of at the next poll.
struct WakingEventSender {
    sender: mpsc::SyncSender<JumpSessionEvent>,
    waker: PtyLoopWaker,
}

impl JumpSessionEventSender for WakingEventSender {
    fn send_event(&self, event: JumpSessionEvent) -> Result<(), ()> {
        let sent = self.sender.send_event(event);
        self.waker.wake();
        sent
    }
}

/// Passes the UI's commands on to a PTY session loop and wakes it for each.
/// Ends when the UI's side goes away, which the loop then sees as its command
/// channel closing. After the loop has ended, it ends once the session leaves
/// the registry, which drops the UI's side.
fn spawn_pty_command_relay(
    receiver: Receiver<NativeSessionCommand>,
    waker: PtyLoopWaker,
) -> Receiver<NativeSessionCommand> {
    // One slot: the bounded queue in front of this relay stays the limit on
    // commands the loop has not taken yet.
    let (relay_sender, relay_receiver) = mpsc::sync_channel(1);
    thread::spawn(move || {
        for command in receiver {
            if relay_sender.send(command).is_err() {
                return;
            }
            waker.wake();
        }
        drop(relay_sender);
        waker.wake();
    });
    relay_receiver
}

/// Input waiting for a program that is not reading it. More than any real paste;
/// past it the session ends with an explanation instead of growing without end.
const PTY_INPUT_BACKLOG_MAX_BYTES: usize = 64 * 1024 * 1024;

/// Takes a PTY session's input at once and leaves the writing to a thread.
///
/// A write to a PTY blocks while the program is not reading. The session loop
/// must not wait for it: the program may itself be waiting for the loop to take
/// its output, and then neither moves again. A paste of 12 KB into a program
/// that was printing was enough.
struct PtyInputQueue {
    sender: mpsc::Sender<Vec<u8>>,
    state: Arc<PtyInputState>,
}

#[derive(Default)]
struct PtyInputState {
    queued_bytes: AtomicUsize,
    failure: OnceLock<String>,
}

impl PtyInputQueue {
    fn spawn(mut writer: Box<dyn Write + Send>) -> Self {
        let (sender, receiver) = mpsc::channel::<Vec<u8>>();
        let state = Arc::new(PtyInputState::default());
        {
            let state = state.clone();
            // Ends when the session's queue closes or a write fails. Where the
            // system does not fail a write whose program is gone (Linux), a
            // thread that was in one stays there with its terminal.
            thread::spawn(move || {
                for input in receiver {
                    for part in input.chunks(NATIVE_SESSION_READ_CHUNK_SIZE) {
                        let written = writer.write_all(part).and_then(|()| writer.flush());
                        state.queued_bytes.fetch_sub(part.len(), Ordering::Relaxed);
                        if let Err(error) = written {
                            let _ = state.failure.set(error.to_string());
                            return;
                        }
                    }
                }
            });
        }
        Self { sender, state }
    }
}

impl Write for PtyInputQueue {
    /// Queues the input. A failed write is reported to the next one.
    fn write(&mut self, input: &[u8]) -> io::Result<usize> {
        if let Some(failure) = self.state.failure.get() {
            return Err(io::Error::other(failure.clone()));
        }
        if self.state.queued_bytes.load(Ordering::Relaxed) >= PTY_INPUT_BACKLOG_MAX_BYTES {
            return Err(io::Error::other(
                "Too much input is waiting for the program in this session.",
            ));
        }
        self.state
            .queued_bytes
            .fetch_add(input.len(), Ordering::Relaxed);
        self.sender.send(input.to_vec()).map_err(|_| {
            let failure = self.state.failure.get().cloned();
            io::Error::other(failure.unwrap_or_else(|| "The session's input is closed.".into()))
        })?;
        Ok(input.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// The bounded channel a live session loop reads from. Blocking the reader's
/// send is the point: it stops draining the PTY, which pushes backpressure down
/// to the remote producer instead of queueing its output in this process.
fn native_session_event_channel() -> (
    std::sync::mpsc::SyncSender<JumpSessionEvent>,
    std::sync::mpsc::Receiver<JumpSessionEvent>,
) {
    std::sync::mpsc::sync_channel(NATIVE_SESSION_EVENT_CHANNEL_CAPACITY)
}

fn spawn_jump_session_reader<S: JumpSessionEventSender>(
    mut reader: Box<dyn Read + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    mut prompt_responses: Vec<PromptResponse>,
    sender: S,
) {
    thread::spawn(move || {
        let mut buffer = [0u8; NATIVE_SESSION_READ_CHUNK_SIZE];
        // #194: bytes, not String. Trimming this window by a byte count used to
        // panic outright — `String::drain` asserts the range lands on a
        // character boundary, and the arithmetic below has no reason to. One
        // line of CJK overflows the 512-byte window at a non-boundary and kills
        // this thread, taking the session's output with it.
        let mut prompt_window: Vec<u8> = Vec::new();
        let reusable_responses = prompt_responses.clone();

        loop {
            match reader.read(&mut buffer) {
                Ok(0) => {
                    let _ = sender.send_event(JumpSessionEvent::Eof);
                    break;
                }
                Ok(count) => {
                    let output = buffer[..count].to_vec();
                    prompt_window.extend_from_slice(&output);
                    if prompt_window.len() > NATIVE_SESSION_PROMPT_WINDOW_SIZE {
                        let excess = prompt_window.len() - NATIVE_SESSION_PROMPT_WINDOW_SIZE;
                        prompt_window.drain(0..excess);
                    }

                    while let Some(kind) = detect_prompt_kind(&prompt_window) {
                        let response =
                            take_prompt_response(&mut prompt_responses, kind).or_else(|| {
                                reusable_responses
                                    .iter()
                                    .rev()
                                    .find(|response| response.kind == kind)
                                    .cloned()
                            });
                        let Some(response) = response else {
                            break;
                        };

                        if write_jump_session_input(&writer, &format!("{}\n", response.value))
                            .is_err()
                        {
                            break;
                        }
                        prompt_window.clear();
                    }

                    // The writer guard from any prompt response above is already
                    // released here, and must stay that way: this send can block
                    // on a full queue, and the loop may need that same mutex
                    // before it can drain. Sending while holding it is the one
                    // way to turn this into a deadlock.
                    //
                    // #193: a FAILED send is deliberately ignored rather than
                    // ending the thread, which looks like a leak and is not.
                    // with_native_ssh_control_session leaves its ControlMaster
                    // child running on purpose and drops this receiver when it
                    // returns (native_transport.rs:1424). Nothing else drains
                    // that PTY, so a reader that stopped here would let its
                    // buffer fill, block `ssh` on write, and hang every later
                    // operation multiplexed over that control socket. Draining
                    // until EOF is the job; the thread ends when the PTY closes.
                    let _ = sender.send_event(JumpSessionEvent::Output(output));
                }
                Err(error) => {
                    let _ = sender.send_event(JumpSessionEvent::Error(error.to_string()));
                    break;
                }
            }
        }
    });
}

fn spawn_local_session_reader<S: JumpSessionEventSender>(
    mut reader: Box<dyn Read + Send>,
    sender: S,
) {
    thread::spawn(move || {
        let mut buffer = [0u8; NATIVE_SESSION_READ_CHUNK_SIZE];

        loop {
            match reader.read(&mut buffer) {
                Ok(0) => {
                    let _ = sender.send_event(JumpSessionEvent::Eof);
                    break;
                }
                Ok(count) => {
                    // #193: see spawn_jump_session_reader — a failed send must
                    // NOT end this thread. Draining the PTY until EOF is what
                    // keeps its writer from blocking.
                    let _ = sender.send_event(JumpSessionEvent::Output(buffer[..count].to_vec()));
                }
                Err(error) => {
                    let _ = sender.send_event(JumpSessionEvent::Error(error.to_string()));
                    break;
                }
            }
        }
    });
}

fn run_external_command_session_loop<E: SessionEventSink>(
    app: E,
    registry: NativeSessionRegistry,
    forward_registry: NativeForwardRegistry,
    session_id: String,
    state: Arc<Mutex<NativeSessionState>>,
    host: BackendHostConnection,
    receiver: Receiver<NativeSessionCommand>,
) {
    run_external_command_session_loop_with_spec(
        app,
        registry,
        forward_registry,
        session_id,
        state,
        host,
        receiver,
        build_external_command_session_spec,
    );
}

/// #483: the loop body, with the spec builder passed in so tests can launch a
/// controlled command instead of a real shell, telnet, screen or mosh client.
#[allow(clippy::too_many_arguments)]
fn run_external_command_session_loop_with_spec<E, F>(
    app: E,
    registry: NativeSessionRegistry,
    forward_registry: NativeForwardRegistry,
    session_id: String,
    state: Arc<Mutex<NativeSessionState>>,
    host: BackendHostConnection,
    receiver: Receiver<NativeSessionCommand>,
    build_spec: F,
) where
    E: SessionEventSink,
    F: FnOnce(&BackendHostConnection, &str) -> Result<ExternalCommandSessionSpec, String>,
{
    let mut cleanup_dir = None;
    let result = build_spec(&host, &session_id).and_then(|spec| {
        let ExternalCommandSessionSpec {
            command,
            exit_label,
            prompt_responses,
            cleanup_dir: spec_cleanup_dir,
        } = spec;
        cleanup_dir = spec_cleanup_dir;
        run_pty_session(
            &app,
            &session_id,
            &state,
            receiver,
            PtySessionLaunch {
                command,
                exit_label,
                prompt_responses,
                always_answer_prompts: false,
            },
        )
    });

    // The external path removes its cleanup dir BEFORE the close event.
    finish_pty_session(
        &app,
        &registry,
        &forward_registry,
        &session_id,
        &state,
        result,
        cleanup_dir,
    );
}

fn run_jump_host_session_loop<E: SessionEventSink>(
    app: E,
    registry: NativeSessionRegistry,
    forward_registry: NativeForwardRegistry,
    session_id: String,
    state: Arc<Mutex<NativeSessionState>>,
    host: BackendHostConnection,
    receiver: Receiver<NativeSessionCommand>,
) {
    // A failure here returns before registry cleanup and the close event, as
    // it always has; the session dir does not exist yet, so there is nothing
    // to remove.
    let session_dir = match create_native_ssh_session_dir(&session_id) {
        Ok(path) => path,
        Err(error) => {
            emit_native_session_error(&app, &session_id, &state, error);
            set_native_session_connection_state(&app, &session_id, &state, "error");
            set_native_session_connection_state(&app, &session_id, &state, "disconnected");
            return;
        }
    };

    let result = (|| -> Result<(), String> {
        let known_hosts_path = write_native_known_hosts(&host, &session_dir)?;
        let (config_path, target_alias) =
            build_native_ssh_config(&host, &session_dir, &known_hosts_path, None)?;

        let mut command = CommandBuilder::new("/usr/bin/ssh");
        command.arg("-F");
        command.arg(config_path.to_string_lossy().into_owned());
        command.arg("-tt");
        command.arg(target_alias);
        if let Some(remote_command) = build_interactive_shell_command(&host.environment) {
            command.arg(remote_command);
        }

        run_pty_session(
            &app,
            &session_id,
            &state,
            receiver,
            PtySessionLaunch {
                command,
                exit_label: "SSH session".to_string(),
                prompt_responses: build_prompt_responses(&host),
                always_answer_prompts: true,
            },
        )
    })();

    finish_pty_session(
        &app,
        &registry,
        &forward_registry,
        &session_id,
        &state,
        result,
        None,
    );

    // The jump path removes its session dir AFTER the close event.
    let _ = fs::remove_dir_all(session_dir);
}

/// #483: what differs between the external-command and jump-host sessions
/// once their command is built. Everything else, the PTY, the command and
/// output loop and the coalescer, is shared in `run_pty_session`.
struct PtySessionLaunch {
    command: CommandBuilder,
    /// Names the process in the "exited with code" error.
    exit_label: String,
    prompt_responses: Vec<PromptResponse>,
    /// The jump path always uses the prompt-answering reader, even with no
    /// responses; the external path uses it only when it has responses.
    always_answer_prompts: bool,
}

/// Once the process has exited or its output has ended, a failed keystroke or
/// resize is a consequence of the session ending, not its cause. Reporting it
/// would hide the exit status or read error that explains why the session
/// ended, so it is dropped.
fn ignore_once_ending(
    error: String,
    exited_at: Option<Instant>,
    reader_done_at: Option<Instant>,
) -> Result<(), String> {
    if exited_at.is_some() || reader_done_at.is_some() {
        Ok(())
    } else {
        Err(error)
    }
}

/// "Local shell exited with code 3." rather than portable_pty's Display, which
/// read "... exited with status Exited with code 3.".
fn pty_exit_failure_message(exit_label: &str, status: &ExitStatus) -> String {
    match status.signal() {
        // macOS names the signal through strsignal ("Terminated: 15"), so it
        // reads as a detail in brackets rather than as part of the sentence.
        Some(signal) => format!("{exit_label} was stopped by a signal ({signal})."),
        None => {
            let code = status.exit_code();
            sandbox_session::conversation_exit_message(code)
                .filter(|_| exit_label == sandbox_session::CONVERSATION_LABEL)
                .map(str::to_string)
                .unwrap_or_else(|| format!("{exit_label} exited with code {code}."))
        }
    }
}

/// What to tell the user when a PTY session ends, if anything. A failed exit
/// wins; a read error after the process exited was only the PTY closing; and
/// output that ended with no exit and no close from the UI is explained
/// rather than closed silently.
fn pty_session_end_failure(
    exit_label: &str,
    exit_status: Option<&ExitStatus>,
    reader_error: Option<String>,
    reader_done: bool,
    closed_by_ui: bool,
) -> Option<String> {
    match (exit_status, reader_error) {
        (Some(status), _) if !status.success() => {
            Some(pty_exit_failure_message(exit_label, status))
        }
        (Some(_), _) => None,
        (None, Some(reader_error)) => Some(reader_error),
        (None, None) if reader_done && !closed_by_ui => Some(format!(
            "{exit_label} stopped sending output but did not exit, so the session was closed."
        )),
        (None, None) => None,
    }
}

/// Ends a PTY session's process, so none is left running behind a closed tab.
/// The reader may be blocked on a full queue. It goes first: macOS keeps an
/// exiting process waiting until its terminal output has been read.
fn end_pty_process(
    output_receiver: Receiver<JumpSessionEvent>,
    child: &mut (dyn Child + Send + Sync),
) {
    drop(output_receiver);
    let _ = child.kill();
    let _ = child.wait();
}

/// Runs one PTY session until the process exits, the reader ends or the UI
/// closes it. `Err` is a failure the caller reports through
/// `finish_pty_session`; errors seen while running are emitted here.
fn run_pty_session<E: SessionEventSink>(
    app: &E,
    session_id: &str,
    state: &Arc<Mutex<NativeSessionState>>,
    receiver: Receiver<NativeSessionCommand>,
    launch: PtySessionLaunch,
) -> Result<(), String> {
    let PtySessionLaunch {
        command,
        exit_label,
        prompt_responses,
        always_answer_prompts,
    } = launch;
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: DEFAULT_TERMINAL_ROWS,
            cols: DEFAULT_TERMINAL_COLS,
            pixel_width: DEFAULT_TERMINAL_PIXEL_WIDTH,
            pixel_height: DEFAULT_TERMINAL_PIXEL_HEIGHT,
        })
        .map_err(|error| error.to_string())?;

    let mut child = pair
        .slave
        .spawn_command(command)
        .map_err(|error| error.to_string())?;
    drop(pair.slave);

    let input_queue = PtyInputQueue::spawn(
        pair.master
            .take_writer()
            .map_err(|error| error.to_string())?,
    );
    let writer: Arc<Mutex<Box<dyn Write + Send>>> = Arc::new(Mutex::new(Box::new(input_queue)));
    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|error| error.to_string())?;
    let mut master = pair.master;
    // #143 bounded the emit path with OutputCoalescer. #193 bounds this hop
    // too: a reader that outpaces the loop's drain used to queue Output
    // events without limit and could exhaust memory on its own. A full queue
    // now blocks the reader's send, which stops it draining the PTY and
    // pushes backpressure to the remote producer — output is delayed, never
    // dropped.
    let (output_sender, output_receiver) = native_session_event_channel();
    // `waker` stays alive for the whole loop, so the wait below can only end
    // with a wake or a timeout.
    let (waker, wake_receiver) = PtyLoopWaker::pair();
    let output_sender = WakingEventSender {
        sender: output_sender,
        waker: waker.clone(),
    };

    if always_answer_prompts || !prompt_responses.is_empty() {
        spawn_jump_session_reader(reader, writer.clone(), prompt_responses, output_sender);
    } else {
        spawn_local_session_reader(reader, output_sender);
    }
    let receiver = spawn_pty_command_relay(receiver, waker.clone());
    set_native_session_connection_state(app, session_id, state, "connected");

    let mut coalescer = OutputCoalescer::interactive(PTY_OUTPUT_MAX_BYTES_PER_WINDOW);
    let mut should_close = false;
    let mut reported_error = false;
    // Found in review of #483: the process's exit and the reader's end arrive
    // in either order. Ending the session on whichever came first lost the
    // tail of a short command's output (exit seen first) or hid a failed exit
    // (end of output seen first). Both are now waited for, with a bound.
    let mut exit_status: Option<ExitStatus> = None;
    let mut exited_at: Option<Instant> = None;
    let mut reader_done_at: Option<Instant> = None;
    let mut reader_error: Option<String> = None;
    // The UI closed the session (Close, or its command channel went away), as
    // opposed to the session ending on its own.
    let mut closed_by_ui = false;

    while !should_close {
        let mut did_work = false;

        loop {
            match receiver.try_recv() {
                Ok(NativeSessionCommand::Close) => {
                    closed_by_ui = true;
                    should_close = true;
                    break;
                }
                Ok(NativeSessionCommand::Input(input)) => {
                    did_work = true;
                    // Flush buffered output before propagating a write error
                    // so the `?` early-return cannot drop pending bytes.
                    if let Err(error) = write_jump_session_input(&writer, &input)
                        .or_else(|error| ignore_once_ending(error, exited_at, reader_done_at))
                    {
                        if let Some(flushed) = coalescer.finish() {
                            emit_native_session_output(app, session_id, state, flushed);
                        }
                        end_pty_process(output_receiver, child.as_mut());
                        return Err(error);
                    }
                }
                Ok(NativeSessionCommand::Resize { cols, rows }) => {
                    did_work = true;
                    if let Err(error) = resize_jump_session_pty(&mut master, cols, rows)
                        .or_else(|error| ignore_once_ending(error, exited_at, reader_done_at))
                    {
                        if let Some(flushed) = coalescer.finish() {
                            emit_native_session_output(app, session_id, state, flushed);
                        }
                        end_pty_process(output_receiver, child.as_mut());
                        return Err(error);
                    }
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    closed_by_ui = true;
                    should_close = true;
                    break;
                }
            }
        }

        // Without room the rest stays queued until the flush that is due.
        while coalescer.has_room() {
            match output_receiver.try_recv() {
                Ok(JumpSessionEvent::Output(output)) => {
                    did_work = true;
                    if let Some(flushed) = coalescer.push(&output, Instant::now()) {
                        emit_native_session_output(app, session_id, state, flushed);
                    }
                }
                Ok(JumpSessionEvent::Error(error)) => {
                    // A read error is how some systems report that the PTY
                    // closed because the process exited. Keep it, and report
                    // it below only if the process does not exit.
                    reader_error.get_or_insert(error);
                    reader_done_at.get_or_insert_with(Instant::now);
                    break;
                }
                Ok(JumpSessionEvent::Eof) => {
                    reader_done_at.get_or_insert_with(Instant::now);
                    break;
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    reader_done_at.get_or_insert_with(Instant::now);
                    break;
                }
            }
        }

        if exit_status.is_none() {
            match child.try_wait() {
                Ok(Some(status)) => {
                    exit_status = Some(status);
                    exited_at = Some(Instant::now());
                }
                Ok(None) => {}
                Err(error) => {
                    if let Some(flushed) = coalescer.finish() {
                        emit_native_session_output(app, session_id, state, flushed);
                    }
                    emit_native_session_error(app, session_id, state, error.to_string());
                    set_native_session_connection_state(app, session_id, state, "error");
                    reported_error = true;
                    should_close = true;
                }
            }
        }

        // After the exit, keep reading until the PTY is drained; after the
        // end of output, wait for the exit status. Each wait is bounded so a
        // background process holding the PTY open, or a process that closed
        // its terminal and kept running, cannot hold the session open.
        match (exited_at, reader_done_at) {
            (Some(_), Some(_)) => should_close = true,
            (Some(exited), None) if exited.elapsed() >= PTY_EXIT_DRAIN_LIMIT => {
                should_close = true;
            }
            (None, Some(done)) if done.elapsed() >= PTY_EXIT_WAIT_LIMIT => should_close = true,
            _ => {}
        }

        if let Some(flushed) = coalescer.poll_flush(Instant::now()) {
            // There is room again. Go round once more before sleeping: with the
            // queue full the reader is blocked, so nothing else would wake us.
            did_work = true;
            emit_native_session_output(app, session_id, state, flushed);
        }

        if !did_work && !should_close {
            // Input, output and the UI going away all wake the loop, so an idle
            // session sleeps instead of polling and a typed character does not
            // wait for the next poll.
            let ending = exited_at.is_some() || reader_done_at.is_some();
            let _ = wake_receiver.recv_timeout(native_session_idle_wait(&coalescer, ending));
        }
    }

    // Output first, so the terminal shows it ahead of any error notice.
    if let Some(flushed) = coalescer.finish() {
        emit_native_session_output(app, session_id, state, flushed);
    }

    if !reported_error {
        if let Some(failure) = pty_session_end_failure(
            &exit_label,
            exit_status.as_ref(),
            reader_error,
            reader_done_at.is_some(),
            closed_by_ui,
        ) {
            emit_native_session_error(app, session_id, state, failure);
            set_native_session_connection_state(app, session_id, state, "error");
        }
    }

    end_pty_process(output_receiver, child.as_mut());
    drop(master);
    drop(waker);

    Ok(())
}

/// Shared teardown: report a failure, drop the session from the registry,
/// close its forwards (in that order; see the comment below), report
/// disconnected, remove `cleanup_before_close` if any, then send close.
fn finish_pty_session<E: SessionEventSink>(
    app: &E,
    registry: &NativeSessionRegistry,
    forward_registry: &NativeForwardRegistry,
    session_id: &str,
    state: &Arc<Mutex<NativeSessionState>>,
    result: Result<(), String>,
    cleanup_before_close: Option<PathBuf>,
) {
    if let Err(error) = result {
        emit_native_session_error(app, session_id, state, error);
        set_native_session_connection_state(app, session_id, state, "error");
    }

    // Session first, then its forwards: a forward that create_native_forward
    // registers after this removal sees the session gone and stops itself,
    // and one registered before it is closed here. The other order left a
    // gap between the two steps where a new forward was missed.
    remove_native_session(registry, session_id);
    close_native_forwards_for_session(forward_registry, session_id);
    set_native_session_connection_state(app, session_id, state, "disconnected");

    if let Some(cleanup_dir) = cleanup_before_close {
        let _ = fs::remove_dir_all(cleanup_dir);
    }

    let stream_id = {
        let mut state = state.lock_recover();
        state.stream_id.take()
    };

    if let Some(stream_id) = stream_id {
        emit_session_stream_event(
            app,
            SessionStreamEvent {
                data: None,
                kind: "close",
                message: None,
                session_id: session_id.to_string(),
                stream_id,
            },
        );
    }
}

/// Write all bytes, retrying on WouldBlock, bounded by an *idle* deadline: the
/// clock is the time spent making NO progress. Without a bound, a stalled remote
/// (a full SSH window whose peer has stopped reading — e.g. a large paste) makes
/// the loop busy-wait on WouldBlock forever, wedging the session and blocking any
/// Close queued behind this write. Because the timer resets on every byte
/// written, a legitimately slow-but-progressing link is never cut off no matter
/// how long the whole transfer takes — only a genuine stall (no progress for the
/// deadline) errors out, letting the loop unwind and process the Close. Generic
/// over `Write` so the policy is testable without a live SSH channel.
fn write_all_with_deadline<W: Write>(
    writer: &mut W,
    input: &[u8],
    idle_deadline: Duration,
) -> Result<(), String> {
    let mut written = 0;
    let mut last_progress = Instant::now();
    while written < input.len() {
        match writer.write(&input[written..]) {
            Ok(0) => return Err("SSH session is closed".to_string()),
            Ok(count) => {
                written += count;
                last_progress = Instant::now();
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                if last_progress.elapsed() >= idle_deadline {
                    return Err(format!(
                        "Timed out writing to the SSH session: no progress for {}ms; the remote stopped accepting input.",
                        idle_deadline.as_millis()
                    ));
                }
                thread::sleep(Duration::from_millis(NATIVE_SESSION_POLL_INTERVAL_MS));
            }
            Err(error) => return Err(error.to_string()),
        }
    }

    // Guard the flush with the same idle deadline: a flush that blocks on a
    // stalled remote would otherwise reintroduce the very wedge we just avoided.
    let flush_start = Instant::now();
    loop {
        match writer.flush() {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                if flush_start.elapsed() >= idle_deadline {
                    return Err(format!(
                        "Timed out flushing the SSH session after {}ms; the remote stopped accepting input.",
                        idle_deadline.as_millis()
                    ));
                }
                thread::sleep(Duration::from_millis(NATIVE_SESSION_POLL_INTERVAL_MS));
            }
            Err(error) => return Err(error.to_string()),
        }
    }
}

fn write_native_session_input(channel: &mut Channel, input: &[u8]) -> Result<(), String> {
    write_all_with_deadline(
        channel,
        input,
        Duration::from_millis(NATIVE_SESSION_WRITE_TIMEOUT_MS),
    )
}

fn handle_native_session_command(
    channel: &mut Channel,
    command: NativeSessionCommand,
) -> Result<bool, String> {
    match command {
        NativeSessionCommand::Close => Ok(true),
        NativeSessionCommand::Input(input) => {
            write_native_session_input(channel, input.as_bytes())?;
            Ok(false)
        }
        NativeSessionCommand::Resize { cols, rows } => {
            channel
                .request_pty_size(
                    u32::from(cols),
                    u32::from(rows),
                    Some(u32::from(cols) * 8),
                    Some(u32::from(rows) * 16),
                )
                .map_err(|error| error.to_string())?;
            Ok(false)
        }
    }
}

// #157: this is the ownership boundary where eight independent values are moved
// into one session worker. Bundling them into a one-use argument struct would
// hide that handoff behind a type rather than reduce coupling, so the lint is
// allowed here rather than designed around.
#[allow(clippy::too_many_arguments)]
fn run_native_session_loop(
    app: AppHandle,
    registry: NativeSessionRegistry,
    forward_registry: NativeForwardRegistry,
    session_id: String,
    state: Arc<Mutex<NativeSessionState>>,
    session: Session,
    mut channel: Channel,
    receiver: Receiver<NativeSessionCommand>,
    mut wake_reader: NativeSessionCommandWakeReader,
) {
    // The direct-SSH connect already succeeded before this loop was spawned, so
    // the session is connected the moment we start. Emit it here (like the
    // external/jump loops) rather than from the spawning task: spawn_blocking
    // returns as soon as this thread is spawned, so a caller-side "connected"
    // could race — and lose to — an instant EOF that makes this loop emit
    // "disconnected" first, leaving the UI stuck "connected" on a dead session.
    set_native_session_connection_state(&app, &session_id, &state, "connected");

    let mut buffer = [0u8; NATIVE_SESSION_READ_CHUNK_SIZE];
    let mut coalescer = OutputCoalescer::interactive(NATIVE_OUTPUT_COALESCE_MAX_BYTES);

    loop {
        let mut did_work = false;
        let mut should_close = false;

        loop {
            match receiver.try_recv() {
                Ok(command) => {
                    did_work = true;
                    match handle_native_session_command(&mut channel, command) {
                        Ok(true) => {
                            should_close = true;
                            break;
                        }
                        Ok(false) => {}
                        Err(error) => {
                            emit_native_session_error(&app, &session_id, &state, error);
                            should_close = true;
                            break;
                        }
                    }
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    should_close = true;
                    break;
                }
            }
        }

        if should_close {
            break;
        }

        match channel.read(&mut buffer) {
            Ok(0) => {
                if channel.eof() {
                    break;
                }
            }
            Ok(count) => {
                did_work = true;
                if let Some(flushed) = coalescer.push(&buffer[..count], Instant::now()) {
                    emit_native_session_output(&app, &session_id, &state, flushed);
                }
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
            Err(error) => {
                if let Some(flushed) = coalescer.finish() {
                    emit_native_session_output(&app, &session_id, &state, flushed);
                }
                emit_native_session_error(&app, &session_id, &state, error.to_string());
                break;
            }
        }

        // Cap latency for a producer that never pauses: flush once the window
        // has elapsed. Bursts are otherwise coalesced by the size threshold in
        // `push`, and anything still buffered at close is flushed post-loop.
        if let Some(flushed) = coalescer.poll_flush(Instant::now()) {
            emit_native_session_output(&app, &session_id, &state, flushed);
        }

        if channel.eof() {
            break;
        }

        if !did_work {
            match wait_for_native_session_event(
                &session,
                &mut wake_reader,
                native_session_flush_deadline(&coalescer),
            ) {
                Ok(NativeSessionWaitEvent::Command | NativeSessionWaitEvent::SessionIo) => {}
                Ok(NativeSessionWaitEvent::Timeout) => {}
                Err(error) => {
                    emit_native_session_error(&app, &session_id, &state, error.to_string());
                    break;
                }
            }
        }
    }

    // Flush any remaining coalesced output before the session closes, on every
    // break path (eof, close command, read error), so no bytes are lost.
    if let Some(flushed) = coalescer.finish() {
        emit_native_session_output(&app, &session_id, &state, flushed);
    }

    let _ = channel.close();
    let _ = channel.wait_close();
    let _ = session.disconnect(None, "Terminal Workspace session closed", None);
    // Session first, then its forwards (see finish_pty_session).
    remove_native_session(&registry, &session_id);
    close_native_forwards_for_session(&forward_registry, &session_id);
    set_native_session_connection_state(&app, &session_id, &state, "disconnected");

    let stream_id = {
        let mut state = state.lock_recover();
        state.stream_id.take()
    };

    if let Some(stream_id) = stream_id {
        emit_session_stream_event(
            &app,
            SessionStreamEvent {
                data: None,
                kind: "close",
                message: None,
                session_id,
                stream_id,
            },
        );
    }
}

fn open_native_session_stream<E: SessionEventSink>(
    app: &E,
    registry: &NativeSessionRegistry,
    session_id: &str,
) -> Result<SessionStreamOpenResponse, String> {
    let handle = get_native_session(registry, session_id)
        .ok_or_else(|| "Session stream not found".to_string())?;

    attach_native_session_stream(app, &handle, session_id)
}

fn attach_native_session_stream<E: SessionEventSink>(
    app: &E,
    handle: &NativeSessionHandle,
    session_id: &str,
) -> Result<SessionStreamOpenResponse, String> {
    // Hold the state lock through startup replay so the PTY cannot emit a new
    // status or output ahead of the snapshot or the buffered messages.
    let mut state = handle.state.lock_recover();
    if matches!(state.sandbox_start, SandboxStart::Cancelled) {
        return Err("Sandbox session expired before its terminal attached".to_string());
    }
    let stream_id = state
        .stream_id
        .clone()
        .unwrap_or_else(next_session_stream_id);
    let buffered_messages = std::mem::take(&mut state.buffered_messages);

    emit_session_stream_event(
        app,
        SessionStreamEvent {
            data: Some(encode_session_message(
                "status",
                json!({ "state": state.connection_state }),
            )),
            kind: "message",
            message: None,
            session_id: session_id.to_string(),
            stream_id: stream_id.clone(),
        },
    );

    for message in buffered_messages {
        emit_session_stream_event(
            app,
            SessionStreamEvent {
                data: Some(message),
                kind: "message",
                message: None,
                session_id: session_id.to_string(),
                stream_id: stream_id.clone(),
            },
        );
    }
    state.stream_id = Some(stream_id.clone());
    if let SandboxStart::Waiting(signal) = &state.sandbox_start {
        signal.notify_one();
        state.sandbox_start = SandboxStart::Attached;
    }

    Ok(SessionStreamOpenResponse {
        ok: true,
        stream_id,
    })
}

fn send_native_session_stream(
    registry: &NativeSessionRegistry,
    request: SessionStreamSendRequest,
) -> Result<BackendBooleanResponse, String> {
    let handle = get_native_session(registry, &request.session_id)
        .ok_or_else(|| "Session stream not found".to_string())?;

    let active_stream_id = handle.state.lock_recover().stream_id.clone();

    if active_stream_id.as_deref() != Some(request.stream_id.as_str()) {
        return Err("Session stream is stale".to_string());
    }

    // #205: try_send, never blocking. Close and Resize are async commands that
    // Tauri spawns onto the tokio runtime, where a blocking send panics; this
    // one is synchronous and would instead freeze the IPC thread for as long as
    // the session stays stalled. Neither is acceptable, so a full queue is
    // reported rather than waited on.
    //
    // The error deliberately does NOT include the rejected input: it is
    // keystrokes, which may be a password being typed at a prompt.
    handle
        .command_sender
        .try_send(NativeSessionCommand::Input(request.data))
        .map_err(|error| match error {
            TrySendError::Full(_) => {
                "Session input queue is full; the session is not draining input".to_string()
            }
            TrySendError::Closed(_) => "Session stream is closed".to_string(),
        })?;

    Ok(BackendBooleanResponse {
        ok: true,
        pending: None,
    })
}

fn close_native_session_stream(
    registry: &NativeSessionRegistry,
    request: SessionStreamRequest,
) -> Option<BackendBooleanResponse> {
    let handle = get_native_session(registry, &request.session_id)?;
    let mut state = handle.state.lock_recover();

    let should_detach = match (&request.stream_id, &state.stream_id) {
        (Some(request_stream_id), Some(active_stream_id)) => request_stream_id == active_stream_id,
        (None, Some(_)) => true,
        _ => false,
    };

    if should_detach {
        state.stream_id = None;
    }

    Some(BackendBooleanResponse {
        ok: true,
        pending: None,
    })
}

#[tauri::command]
fn terminal_workspace_transport_info() -> BackendTransportInfo {
    BackendTransportInfo {
        backend_base_url: String::new(),
        session_bridge: "tauri-native",
    }
}

#[tauri::command]
fn terminal_workspace_protocol_runtime_status(
    request: ProtocolRuntimeStatusRequest,
) -> ProtocolRuntimeStatusResponse {
    build_protocol_runtime_status(&request.protocol)
}

/// Backend status check. P2-NET: the native shell owns SSH/SFTP/forwarding,
/// snippets, key tooling, and persistence, so no Node backend is contacted.
#[tauri::command]
async fn terminal_workspace_backend_status() -> Result<BackendStatusResponse, IpcError> {
    Ok(BackendStatusResponse {
        ok: true,
        backend_base_url: String::new(),
        transport: "tauri-native",
    })
}

#[tauri::command]
async fn terminal_workspace_inspect_private_key(
    request: KeyPathRequest,
) -> Result<KeyMetadata, KeyCommandFailure> {
    let requested_path = request.path.clone();
    let result = tauri::async_runtime::spawn_blocking(move || inspect_private_key(&request.path))
        .await
        .map_err(|_| KeyCommandFailure::WorkerFailed {
            path: requested_path,
        })?;
    if let Err(error) = &result {
        log::warn!(
            "private key inspection failed: {}",
            key_command_failure_reason(error)
        );
    }
    result
}

#[tauri::command]
async fn terminal_workspace_generate_private_key(
    request: GenerateKeyRequest,
) -> Result<KeyMetadata, KeyCommandFailure> {
    let requested_path = request.path.clone();
    let result = tauri::async_runtime::spawn_blocking(move || generate_key_pair(&request))
        .await
        .map_err(|_| KeyCommandFailure::WorkerFailed {
            path: requested_path,
        })?;
    if let Err(error) = &result {
        log::warn!(
            "private key generation failed: {}",
            key_command_failure_reason(error)
        );
    }
    result
}

/// M01 / #83: paste-from-clipboard private key import. Writes the
/// pasted body to disk with 0600 perms, then runs inspect to surface
/// the same KeyMetadata shape as the path-only import.
#[tauri::command]
async fn terminal_workspace_import_private_key_from_body(
    request: ImportPrivateKeyFromBodyRequest,
) -> Result<KeyMetadata, KeyCommandFailure> {
    let requested_path = request.path.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        import_private_key_from_body(&request.path, &request.body)
    })
    .await
    .map_err(|_| KeyCommandFailure::WorkerFailed {
        path: requested_path,
    })?;
    if let Err(error) = &result {
        log::warn!(
            "private key import failed: {}",
            key_command_failure_reason(error)
        );
    }
    result
}

impl CopyKeyToHostResponse {
    fn success() -> Self {
        Self {
            ok: true,
            failure: None,
        }
    }

    fn failure(failure: CopyKeyToHostFailure) -> Self {
        Self {
            ok: false,
            failure: Some(failure),
        }
    }

    fn remote_command_failed(hostname: &str, command: RemoteCommandFailure) -> Self {
        Self::failure(CopyKeyToHostFailure::RemoteCommandFailed {
            hostname: hostname.to_string(),
            command,
        })
    }
}

fn copy_key_to_host_join_response(
    hostname: &str,
    result: tauri::Result<CopyKeyToHostResponse>,
) -> CopyKeyToHostResponse {
    result.unwrap_or_else(|_| {
        CopyKeyToHostResponse::remote_command_failed(hostname, RemoteCommandFailure::WorkerFailed)
    })
}

fn copy_key_to_host_blocking(
    request: &CopyKeyToHostRequest,
    store: &NativeHostKeyStore,
) -> CopyKeyToHostResponse {
    if request.private_key_path.trim().is_empty() {
        return CopyKeyToHostResponse::failure(CopyKeyToHostFailure::PrivateKeyPathRequired);
    }
    if request.host.hostname.is_empty() {
        return CopyKeyToHostResponse::failure(CopyKeyToHostFailure::TargetHostRequired);
    }

    // Validate the target host BEFORE any connect or authentication. This was
    // the one host-consuming command that skipped the gate, so an allowUnknown
    // or requireTrusted-without-pinned-key host would have its auth password
    // sent to an unverified server (host-key MITM); validate_ssh_host also
    // rejects control-char injection into the generated ssh_config.
    if validate_ssh_host(&request.host).is_err() {
        return CopyKeyToHostResponse::remote_command_failed(
            &request.host.hostname,
            RemoteCommandFailure::SshFailed {
                stage: SshFailureStage::Configuration,
            },
        );
    }

    // Read <privateKeyPath>.pub through the same allowlist gate the
    // inspect path uses.
    let pub_path_string = format!("{}.pub", request.private_key_path);
    let pub_path = expand_home(&pub_path_string);
    if validate_user_owned_key_path(&pub_path, &pub_path_string).is_err() {
        return CopyKeyToHostResponse::failure(CopyKeyToHostFailure::PublicKeyUnreadable {
            public_key_path: pub_path_string,
        });
    }
    let pub_body = match std::fs::read_to_string(&pub_path) {
        Ok(body) => body.trim().to_string(),
        Err(_) => {
            return CopyKeyToHostResponse::failure(CopyKeyToHostFailure::PublicKeyUnreadable {
                public_key_path: pub_path_string,
            });
        }
    };
    if pub_body.is_empty() {
        return CopyKeyToHostResponse::failure(CopyKeyToHostFailure::PublicKeyEmpty {
            public_key_path: pub_path_string,
        });
    }

    // Open a one-shot SSH session. Mirrors connect_native_session but
    // skips the shell-channel open at the end — we want a fresh channel
    // for exec.
    let port = match u16::try_from(request.host.port) {
        Ok(p) => p,
        Err(_) => {
            return CopyKeyToHostResponse::remote_command_failed(
                &request.host.hostname,
                RemoteCommandFailure::SshFailed {
                    stage: SshFailureStage::Configuration,
                },
            );
        }
    };
    let tcp_stream = match connect_tcp_with_timeout(
        request.host.hostname.as_str(),
        port,
        Duration::from_millis(NATIVE_SSH_CONNECT_TIMEOUT_MS),
    ) {
        Ok(stream) => stream,
        Err(_) => {
            return CopyKeyToHostResponse::remote_command_failed(
                &request.host.hostname,
                RemoteCommandFailure::SshFailed {
                    stage: SshFailureStage::Connect,
                },
            );
        }
    };
    let _ = tcp_stream.set_nodelay(true);

    let mut session = match new_native_session(tcp_stream, &request.host, store) {
        Ok(s) => s,
        Err(_) => {
            return CopyKeyToHostResponse::remote_command_failed(
                &request.host.hostname,
                RemoteCommandFailure::SshFailed {
                    stage: SshFailureStage::SessionInitialization,
                },
            );
        }
    };
    if session.handshake().is_err() {
        return CopyKeyToHostResponse::remote_command_failed(
            &request.host.hostname,
            RemoteCommandFailure::SshFailed {
                stage: SshFailureStage::Handshake,
            },
        );
    }

    // Honor known_host_public_key the same way connect_native_session
    // does. requireTrusted defaults are enforced by the renderer +
    // launch-host-session gate; we still re-check here.
    // #151: same host-key decision as the direct session path, including TOFU
    // for allowUnknown. Copying a key to a host authenticates, so it must not
    // skip verification either.
    if verify_native_host_key(&session, &request.host, store).is_err() {
        return CopyKeyToHostResponse::remote_command_failed(
            &request.host.hostname,
            RemoteCommandFailure::SshFailed {
                stage: SshFailureStage::HostKeyVerification,
            },
        );
    }

    if authenticate_native_session(&mut session, &request.host).is_err() {
        return CopyKeyToHostResponse::remote_command_failed(
            &request.host.hostname,
            RemoteCommandFailure::SshFailed {
                stage: SshFailureStage::Authentication,
            },
        );
    }

    let mut channel = match session.channel_session() {
        Ok(c) => c,
        Err(_) => {
            return CopyKeyToHostResponse::remote_command_failed(
                &request.host.hostname,
                RemoteCommandFailure::SshFailed {
                    stage: SshFailureStage::ChannelOpen,
                },
            );
        }
    };

    // Public key body is single-quote-escaped so a comment with shell
    // special chars can't break out. We trail "echo OK" so we can
    // confirm the chained append + chmod actually completed.
    let quoted = shell_single_quote(&pub_body);
    let command = format!(
        "mkdir -p ~/.ssh && chmod 700 ~/.ssh && printf '%s\\n' {} >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && echo OK",
        quoted
    );
    if channel.exec(&command).is_err() {
        return CopyKeyToHostResponse::remote_command_failed(
            &request.host.hostname,
            RemoteCommandFailure::SshFailed {
                stage: SshFailureStage::ExecRequest,
            },
        );
    }

    let mut stdout = String::new();
    if std::io::Read::read_to_string(&mut channel, &mut stdout).is_err() {
        return CopyKeyToHostResponse::remote_command_failed(
            &request.host.hostname,
            RemoteCommandFailure::SshFailed {
                stage: SshFailureStage::OutputRead,
            },
        );
    }
    let _ = channel.wait_close();
    let exit_code = match channel.exit_signal() {
        Ok(signal) if signal.exit_signal.is_some() => None,
        _ => channel.exit_status().ok(),
    };

    if exit_code == Some(0) && stdout.trim().ends_with("OK") {
        CopyKeyToHostResponse::success()
    } else {
        CopyKeyToHostResponse::remote_command_failed(
            &request.host.hostname,
            RemoteCommandFailure::RemoteCommandExited { exit_code },
        )
    }
}

/// M02 / #84: ssh-copy-id equivalent. Reads `<private_key_path>.pub`,
/// opens a one-shot SSH session using the same host config the
/// runtime would, and appends the public key to ~/.ssh/authorized_keys
/// with the canonical permission tighten-down.
#[tauri::command]
async fn terminal_workspace_copy_key_to_host(
    native_host_keys: State<'_, SharedNativeHostKeyStore>,
    request: CopyKeyToHostRequest,
) -> Result<CopyKeyToHostResponse, IpcError> {
    let host_key_store = native_host_keys.inner().clone();
    let hostname = request.host.hostname.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        copy_key_to_host_blocking(&request, host_key_store.as_ref())
    })
    .await;
    Ok(copy_key_to_host_join_response(&hostname, result))
}

/// Set the macOS Dock badge for sessions that need user action. Tauri 2
/// surfaces this as `WebviewWindow::set_badge_count(Option<i64>)`. A
/// `count` of 0 (or negative) clears the badge.
#[tauri::command]
async fn terminal_workspace_set_dock_badge(
    request: SetDockBadgeRequest,
    app: AppHandle,
) -> Result<(), IpcError> {
    let count_opt = if request.count > 0 {
        Some(request.count)
    } else {
        None
    };
    if let Some(window) = app.get_webview_window("main") {
        window
            .set_badge_count(count_opt)
            .map_err(|error| IpcError::internal(error.to_string()))?;
    }
    Ok(())
}

/// Marker the renderer matches on to tell "you have N live sessions" apart from
/// any other install failure. Kept in sync with LIVE_SESSIONS_MARKER in
/// apps/desktop/src/lib/auto-update.ts.
const LIVE_SESSIONS_REFUSAL_MARKER: &str = "live-sessions:";

fn should_emit_update_download_progress(
    downloaded: u64,
    total: Option<u64>,
    last_emitted: Option<(u64, Instant)>,
    now: Instant,
) -> bool {
    if total.is_some_and(|total| total > 0 && downloaded >= total) {
        return true;
    }

    match last_emitted {
        None => true,
        Some((last_downloaded, last_emitted_at)) => {
            downloaded > last_downloaded
                && now.saturating_duration_since(last_emitted_at)
                    >= UPDATE_DOWNLOAD_PROGRESS_EMIT_INTERVAL
        }
    }
}

fn emit_update_install_progress_event(app: &AppHandle, event: UpdateInstallProgressEvent) {
    let phase = match &event {
        UpdateInstallProgressEvent::Downloading { .. } => "downloading",
        UpdateInstallProgressEvent::Installing => "installing",
    };
    if let Err(error) = app.emit(UPDATE_INSTALL_PROGRESS_EVENT_NAME, event) {
        log::warn!("warning: dropped '{phase}' update install progress event: {error}");
    }
}

/// #86: auto-update check via tauri-plugin-updater. Queries the configured
/// release endpoint (GitHub `latest.json`), verifies the update's signature
/// against the embedded pubkey, and reports availability to the renderer's
/// UpdateAvailableBanner (#97). A network/parse failure surfaces as `Err` so
/// the Settings "Check for updates" button can show the reason; "no update"
/// is the success case `{ available: false }`.
#[tauri::command]
async fn terminal_workspace_check_for_updates(
    app: tauri::AppHandle,
    _request: UpdateCheckRequest,
) -> Result<UpdateCheckResult, IpcError> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app
        .updater()
        .map_err(|error| IpcError::internal(error.to_string()))?;
    match updater
        .check()
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?
    {
        Some(update) => Ok(UpdateCheckResult {
            available: true,
            version: Some(update.version.clone()),
            notes: update.body.clone(),
        }),
        None => Ok(UpdateCheckResult {
            available: false,
            version: None,
            notes: None,
        }),
    }
}

/// #86: download + install the available update, then relaunch into it.
/// Re-checks rather than caching the `Update` across IPC calls, so a stale
/// renderer can't trigger an install of an update that no longer applies.
/// `app.restart()` never returns (it relaunches the process).
#[tauri::command]
async fn terminal_workspace_install_update_and_restart(
    app: tauri::AppHandle,
    native_sessions: State<'_, NativeSessionRegistry>,
    request: InstallUpdateRequest,
) -> Result<(), IpcError> {
    use tauri_plugin_updater::UpdaterExt;

    // #148: the session count is checked TWICE, and the second one is the one
    // that matters. Checking only up front looks right but loses the race the
    // guard exists to close: the user confirms with nothing open, the download
    // runs for tens of seconds, they open a session in the meantime, and the
    // restart kills it silently — exactly the harm this ticket is about.
    //
    // The pre-download check is only an optimisation: fail fast instead of
    // spending the user's bandwidth on an update we are about to refuse.
    // Counted via lock_recover(), the idiom the rest of the registry uses, so a
    // poisoned lock cannot turn "sessions are open" into "no sessions".
    if !request.force {
        let live = live_native_session_count(native_sessions.inner());
        if live > 0 {
            return Err(IpcError::internal(format!(
                "Installing this update restarts the app and will close {live} live SSH \
                 session(s). Confirm to continue. {LIVE_SESSIONS_REFUSAL_MARKER}{live}"
            )));
        }
    }

    let updater = app
        .updater()
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let update = updater
        .check()
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?
        .ok_or_else(|| IpcError::internal("No update is available to install".to_string()))?;

    // #239: downloading can take tens of seconds, so report cumulative bytes
    // while a total is known and explicitly switch phases before installation.
    let download_progress_app = app.clone();
    let install_progress_app = app.clone();
    let mut downloaded = 0_u64;
    let mut last_progress_emit = None;
    update
        .download_and_install(
            move |chunk_length, total| {
                downloaded = downloaded.saturating_add(chunk_length as u64);
                let now = Instant::now();
                if should_emit_update_download_progress(downloaded, total, last_progress_emit, now)
                {
                    last_progress_emit = Some((downloaded, now));
                    emit_update_install_progress_event(
                        &download_progress_app,
                        UpdateInstallProgressEvent::Downloading { downloaded, total },
                    );
                }
            },
            move || {
                emit_update_install_progress_event(
                    &install_progress_app,
                    UpdateInstallProgressEvent::Installing,
                );
            },
        )
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;

    // #148: re-check immediately before the restart. The update is downloaded
    // and staged at this point, so refusing here is not a failure — Tauri applies
    // a staged update on the next launch. Telling the user that and letting them
    // finish their work is strictly better than relaunching out from under a live
    // session, which is why this returns Err rather than restarting anyway.
    if !request.force {
        let live = live_native_session_count(native_sessions.inner());
        if live > 0 {
            return Err(IpcError::internal(format!(
                "The update is downloaded and will be applied the next time you quit and \
                 reopen the app. Restarting now would close {live} live SSH session(s). \
                 {LIVE_SESSIONS_REFUSAL_MARKER}{live}"
            )));
        }
    }

    app.restart();
}

#[tauri::command]
async fn terminal_workspace_scan_known_host(
    request: KnownHostScanRequest,
) -> Result<KnownHostScanResponse, IpcError> {
    tauri::async_runtime::spawn_blocking(move || scan_known_host(&request))
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?
        .map_err(IpcError::from)
}

#[tauri::command]
fn terminal_workspace_list_session_forwards(
    native_forwards: State<'_, NativeForwardRegistry>,
    request: SessionIdRequest,
) -> ListForwardsResponse {
    list_session_forwards(native_forwards.inner(), &request.session_id)
}

#[tauri::command]
async fn terminal_workspace_create_forward(
    native_sessions: State<'_, NativeSessionRegistry>,
    native_forwards: State<'_, NativeForwardRegistry>,
    request: CreateForwardPayload,
) -> Result<PortForwardRecord, IpcError> {
    let native_sessions = native_sessions.inner().clone();
    let native_forwards = native_forwards.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        create_native_forward(&native_sessions, &native_forwards, request)
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
    .map_err(IpcError::from)
}

#[tauri::command]
fn terminal_workspace_delete_forward(
    native_forwards: State<'_, NativeForwardRegistry>,
    request: ForwardIdRequest,
) -> BackendBooleanResponse {
    delete_native_forward(native_forwards.inner(), &request.forward_id)
}

#[tauri::command]
async fn terminal_workspace_execute_snippet_on_hosts(
    request: SnippetExecutionRequest,
) -> Result<SnippetExecutionResponse, IpcError> {
    tauri::async_runtime::spawn_blocking(move || execute_native_snippet_request(request))
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?
        .map_err(IpcError::from)
}

// #472: the renderer's only route to SQLite. Fixed tables and fixed statements,
// so it can no longer name a database file or run SQL of its own.
#[tauri::command]
async fn terminal_workspace_persistence_read_store(
    state: tauri::State<'_, persistence::PersistenceStore>,
    request: persistence::StoreRequest,
) -> Result<Option<String>, IpcError> {
    let _in_flight = state.in_flight().await;
    persistence::read_store(state.pool(), &request.store)
        .await
        .map_err(IpcError::from)
}

#[tauri::command]
async fn terminal_workspace_persistence_write_store(
    state: tauri::State<'_, persistence::PersistenceStore>,
    request: persistence::StoreWriteRequest,
) -> Result<(), IpcError> {
    let _in_flight = state.in_flight().await;
    persistence::write_store(state.pool(), &request.store, &request.payload)
        .await
        .map_err(IpcError::from)
}

#[tauri::command]
async fn terminal_workspace_persistence_remove_store(
    state: tauri::State<'_, persistence::PersistenceStore>,
    request: persistence::StoreRequest,
) -> Result<(), IpcError> {
    let _in_flight = state.in_flight().await;
    persistence::remove_store(state.pool(), &request.store)
        .await
        .map_err(IpcError::from)
}

#[tauri::command]
async fn terminal_workspace_persistence_read_deletions(
    state: tauri::State<'_, persistence::PersistenceStore>,
) -> Result<Vec<persistence::DeletionRecord>, IpcError> {
    let _in_flight = state.in_flight().await;
    persistence::read_deletions(state.pool())
        .await
        .map_err(IpcError::from)
}

#[tauri::command]
async fn terminal_workspace_persistence_replace_deletions(
    state: tauri::State<'_, persistence::PersistenceStore>,
    request: persistence::DeletionsReplaceRequest,
) -> Result<(), IpcError> {
    let _in_flight = state.in_flight().await;
    persistence::replace_deletions(state.pool(), &request.records)
        .await
        .map_err(IpcError::from)
}

#[tauri::command]
async fn terminal_workspace_persistence_clear_deletions(
    state: tauri::State<'_, persistence::PersistenceStore>,
) -> Result<(), IpcError> {
    let _in_flight = state.in_flight().await;
    persistence::clear_deletions(state.pool())
        .await
        .map_err(IpcError::from)
}

#[tauri::command]
async fn terminal_workspace_load_host_secrets(
    app: AppHandle,
    request: HostSecretsRequest,
) -> Result<HostSecretsResponse, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        let password = read_keychain_secret(KEYCHAIN_PASSWORD_SERVICE, &request.host_id);
        let passphrase = read_keychain_secret(KEYCHAIN_PASSPHRASE_SERVICE, &request.host_id);
        if matches!(&password, KeychainRead::Found(value) if !value.is_empty())
            || matches!(&passphrase, KeychainRead::Found(value) if !value.is_empty())
        {
            credential_consent::require_credential_consent(&app)?;
        }
        // A locked/denied keychain must not masquerade as "no secret stored"
        // (which would silently drop to an empty password and then fail auth
        // with no explanation). Surface it so the renderer can prompt instead.
        let keychain_unavailable = matches!(password, KeychainRead::Unavailable(_))
            || matches!(passphrase, KeychainRead::Unavailable(_));
        Ok(HostSecretsResponse {
            password: match password {
                KeychainRead::Found(value) => value,
                KeychainRead::Missing | KeychainRead::Unavailable(_) => String::new(),
            },
            passphrase: match passphrase {
                KeychainRead::Found(value) => value,
                KeychainRead::Missing | KeychainRead::Unavailable(_) => String::new(),
            },
            keychain_unavailable,
        })
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
}

#[tauri::command]
async fn terminal_workspace_store_host_secrets(
    request: StoreHostSecretsRequest,
) -> Result<BackendBooleanResponse, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        store_keychain_secret(
            KEYCHAIN_PASSWORD_SERVICE,
            &request.host_id,
            &request.password,
        )?;
        store_keychain_secret(
            KEYCHAIN_PASSPHRASE_SERVICE,
            &request.host_id,
            &request.passphrase,
        )?;

        Ok(BackendBooleanResponse {
            ok: true,
            pending: None,
        })
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
}

#[tauri::command]
async fn terminal_workspace_clear_host_secrets(
    request: HostSecretsRequest,
) -> Result<BackendBooleanResponse, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        delete_keychain_secret(KEYCHAIN_PASSWORD_SERVICE, &request.host_id)?;
        delete_keychain_secret(KEYCHAIN_PASSPHRASE_SERVICE, &request.host_id)?;

        Ok(BackendBooleanResponse {
            ok: true,
            pending: None,
        })
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
}

/// Read the passphrase for a private key by SSH key fingerprint. Multiple
/// hosts using the same key share this entry, so the user only has to type
/// the passphrase once per key. Returns an empty string when no entry
/// exists. See parity-and-hardening-plan.md P1-S5.
#[tauri::command]
async fn terminal_workspace_load_key_passphrase(
    app: AppHandle,
    request: KeyPassphraseRequest,
) -> Result<KeyPassphraseResponse, IpcError> {
    validate_key_fingerprint(&request.fingerprint)?;
    tauri::async_runtime::spawn_blocking(move || {
        let passphrase =
            load_keychain_secret(KEYCHAIN_KEY_PASSPHRASE_SERVICE, &request.fingerprint)?
                .unwrap_or_default();
        if !passphrase.is_empty() {
            credential_consent::require_credential_consent(&app)?;
        }
        Ok(KeyPassphraseResponse { passphrase })
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
}

#[tauri::command]
async fn terminal_workspace_store_key_passphrase(
    request: StoreKeyPassphraseRequest,
) -> Result<BackendBooleanResponse, IpcError> {
    validate_key_fingerprint(&request.fingerprint)?;
    tauri::async_runtime::spawn_blocking(move || {
        store_keychain_secret(
            KEYCHAIN_KEY_PASSPHRASE_SERVICE,
            &request.fingerprint,
            &request.passphrase,
        )?;
        Ok(BackendBooleanResponse {
            ok: true,
            pending: None,
        })
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
}

#[tauri::command]
async fn terminal_workspace_clear_key_passphrase(
    request: KeyPassphraseRequest,
) -> Result<BackendBooleanResponse, IpcError> {
    validate_key_fingerprint(&request.fingerprint)?;
    tauri::async_runtime::spawn_blocking(move || {
        delete_keychain_secret(KEYCHAIN_KEY_PASSPHRASE_SERVICE, &request.fingerprint)?;
        Ok(BackendBooleanResponse {
            ok: true,
            pending: None,
        })
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
}

/// Read the passphrase for a reusable Identity (P2-DM1 batch 3). Replaces
/// the per-fingerprint workaround from P1-S5 — multiple hosts that share
/// the same identity already share its (username, key) pair, so this is a
/// strict generalisation. Returns an empty string when no entry exists.
#[tauri::command]
async fn terminal_workspace_load_identity_passphrase(
    app: AppHandle,
    request: IdentityPassphraseRequest,
) -> Result<IdentityPassphraseResponse, IpcError> {
    validate_identity_id(&request.identity_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let passphrase =
            load_keychain_secret(KEYCHAIN_IDENTITY_PASSPHRASE_SERVICE, &request.identity_id)?
                .unwrap_or_default();
        if !passphrase.is_empty() {
            credential_consent::require_credential_consent(&app)?;
        }
        Ok(IdentityPassphraseResponse { passphrase })
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
}

#[tauri::command]
async fn terminal_workspace_store_identity_passphrase(
    request: StoreIdentityPassphraseRequest,
) -> Result<BackendBooleanResponse, IpcError> {
    validate_identity_id(&request.identity_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        store_keychain_secret(
            KEYCHAIN_IDENTITY_PASSPHRASE_SERVICE,
            &request.identity_id,
            &request.passphrase,
        )?;
        Ok(BackendBooleanResponse {
            ok: true,
            pending: None,
        })
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
}

#[tauri::command]
async fn terminal_workspace_clear_identity_passphrase(
    request: IdentityPassphraseRequest,
) -> Result<BackendBooleanResponse, IpcError> {
    validate_identity_id(&request.identity_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        delete_keychain_secret(KEYCHAIN_IDENTITY_PASSPHRASE_SERVICE, &request.identity_id)?;
        Ok(BackendBooleanResponse {
            ok: true,
            pending: None,
        })
    })
    .await
    .map_err(|error| IpcError::internal(error.to_string()))?
}

/// Read a single OpenSSH config file from the user's ~/.ssh/ tree. Used by
/// the renderer's Include-directive preprocessor (issue #28). The path
/// allowlist is the security boundary — any file outside the canonicalized
/// ~/.ssh/ root is rejected before we open it. Symlinks are followed via
/// `canonicalize`, which resolves the *destination*, not the link itself,
/// so a symlink inside ~/.ssh/ that points outside is rejected too.
///
/// File size is capped because SSH configs are text and a 100 MB attacker-
/// supplied file would otherwise pin a UI thread.
#[tauri::command]
async fn terminal_workspace_read_ssh_config_file(
    request: ReadSshConfigFileRequest,
    cycle_key_salt: State<'_, SshConfigCycleKeySalt>,
    resolution_registry: State<'_, SshConfigResolutionRegistry>,
) -> Result<ReadSshConfigFileResponse, SshConfigCommandFailure> {
    let requested_path = request.path.clone();
    let cycle_key_salt = cycle_key_salt.inner().clone();
    let resolution_registry = resolution_registry.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        read_ssh_config_file_blocking(&request, &cycle_key_salt, &resolution_registry)
    })
    .await
    .map_err(|_| SshConfigCommandFailure::WorkerFailed {
        path: requested_path,
    })?
}

const SSH_CONFIG_MAX_BYTES: u64 = 1024 * 1024;

fn canonical_ssh_config_root() -> Option<PathBuf> {
    env::var_os("HOME")
        .map(PathBuf::from)?
        .join(".ssh")
        .canonicalize()
        .ok()
}

fn read_ssh_config_file_blocking(
    request: &ReadSshConfigFileRequest,
    cycle_key_salt: &SshConfigCycleKeySalt,
    resolution_registry: &SshConfigResolutionRegistry,
) -> Result<ReadSshConfigFileResponse, SshConfigCommandFailure> {
    let ssh_root =
        canonical_ssh_config_root().ok_or_else(|| SshConfigCommandFailure::SshRootUnavailable {
            path: request.path.clone(),
        })?;
    read_ssh_config_file_from_root(request, &ssh_root, cycle_key_salt, resolution_registry)
}

fn read_ssh_config_file_from_root(
    request: &ReadSshConfigFileRequest,
    ssh_root: &std::path::Path,
    cycle_key_salt: &SshConfigCycleKeySalt,
    resolution_registry: &SshConfigResolutionRegistry,
) -> Result<ReadSshConfigFileResponse, SshConfigCommandFailure> {
    let requested_path = || request.path.clone();
    let raw = resolve_ssh_config_path(
        &request.path,
        request.parent_cycle_key.as_deref(),
        request.relative_path.as_deref(),
        ssh_root,
        cycle_key_salt,
        resolution_registry,
    )?;
    let canonical = raw
        .canonicalize()
        .map_err(|_| SshConfigCommandFailure::PathUnavailable {
            path: requested_path(),
        })?;

    if !canonical.starts_with(ssh_root) {
        return Err(SshConfigCommandFailure::PathOutsideSshRoot {
            path: requested_path(),
        });
    }

    let metadata =
        std::fs::metadata(&canonical).map_err(|_| SshConfigCommandFailure::ReadFailed {
            path: requested_path(),
        })?;
    if !metadata.is_file() {
        return Err(SshConfigCommandFailure::PathNotRegularFile {
            path: requested_path(),
        });
    }
    if metadata.len() > SSH_CONFIG_MAX_BYTES {
        return Err(SshConfigCommandFailure::SizeLimitExceeded {
            path: requested_path(),
        });
    }

    let content =
        std::fs::read_to_string(&canonical).map_err(|_| SshConfigCommandFailure::ReadFailed {
            path: requested_path(),
        })?;
    Ok(ReadSshConfigFileResponse {
        cycle_key: resolution_registry.remember(&canonical, cycle_key_salt),
        content,
    })
}

/// Defensive cap on how many files one glob may expand to, so a pathological
/// pattern over a huge directory can't pin the UI or balloon the import.
const SSH_CONFIG_GLOB_MAX_MATCHES: usize = 256;
// Tauri commands are separate managed-state calls with no import-complete
// signal. Bound their shared LRU; an evicted key resolves as InvalidPath.
const SSH_CONFIG_RESOLUTION_MAX_ENTRIES: usize = 4096;

#[derive(Clone)]
struct SshConfigCycleKeySalt([u8; 32]);

fn new_ssh_config_cycle_key_salt() -> SshConfigCycleKeySalt {
    let mut salt = [0_u8; 32];
    fill(&mut salt).expect("failed to generate SSH config cycle-key salt");
    SshConfigCycleKeySalt(salt)
}

fn ssh_config_cycle_key(canonical: &Path, salt: &SshConfigCycleKeySalt) -> String {
    let mut hasher = Sha256::new();
    // This salt is 256 bits of OS randomness generated once at process start.
    // It must not be derivable (PID/time/constants are forbidden), or a caller
    // could hash guessed canonical paths and use cycle keys as an existence oracle.
    hasher.update(salt.0);
    hasher.update(canonical.as_os_str().as_encoded_bytes());
    BASE64_STANDARD.encode(hasher.finalize())
}

#[derive(Default)]
struct SshConfigResolutionRegistryState {
    canonical_paths: HashMap<String, PathBuf>,
    recency: VecDeque<String>,
}

#[derive(Clone)]
struct SshConfigResolutionRegistry {
    state: Arc<Mutex<SshConfigResolutionRegistryState>>,
    max_entries: usize,
}

impl Default for SshConfigResolutionRegistry {
    fn default() -> Self {
        Self {
            state: Arc::new(Mutex::new(SshConfigResolutionRegistryState::default())),
            max_entries: SSH_CONFIG_RESOLUTION_MAX_ENTRIES,
        }
    }
}

impl SshConfigResolutionRegistry {
    #[cfg(test)]
    fn with_max_entries(max_entries: usize) -> Self {
        assert!(max_entries > 0);
        Self {
            state: Arc::new(Mutex::new(SshConfigResolutionRegistryState::default())),
            max_entries,
        }
    }

    fn remember(&self, canonical: &Path, salt: &SshConfigCycleKeySalt) -> String {
        let cycle_key = ssh_config_cycle_key(canonical, salt);
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(position) = state.recency.iter().position(|key| key == &cycle_key) {
            state.recency.remove(position);
        } else if state.canonical_paths.len() >= self.max_entries {
            if let Some(stale_key) = state.recency.pop_front() {
                state.canonical_paths.remove(&stale_key);
            }
        }
        state
            .canonical_paths
            .insert(cycle_key.clone(), canonical.to_path_buf());
        state.recency.push_back(cycle_key.clone());
        cycle_key
    }

    fn canonical_path(&self, cycle_key: &str) -> Option<PathBuf> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let canonical = state.canonical_paths.get(cycle_key).cloned()?;
        if let Some(position) = state.recency.iter().position(|key| key == cycle_key) {
            state.recency.remove(position);
        }
        state.recency.push_back(cycle_key.to_string());
        Some(canonical)
    }
}

fn resolve_ssh_config_path(
    requested_path: &str,
    parent_cycle_key: Option<&str>,
    relative_path: Option<&str>,
    ssh_root: &Path,
    cycle_key_salt: &SshConfigCycleKeySalt,
    resolution_registry: &SshConfigResolutionRegistry,
) -> Result<PathBuf, SshConfigCommandFailure> {
    match (parent_cycle_key, relative_path) {
        (None, None) => Ok(expand_home(requested_path)),
        (Some(parent_cycle_key), Some(relative_path)) => {
            if relative_path.starts_with('~') || Path::new(relative_path).is_absolute() {
                return Err(SshConfigCommandFailure::InvalidPath {
                    path: requested_path.to_string(),
                });
            }
            let parent_canonical = resolution_registry
                .canonical_path(parent_cycle_key)
                .ok_or_else(|| SshConfigCommandFailure::InvalidPath {
                    path: requested_path.to_string(),
                })?;
            if !parent_canonical.starts_with(ssh_root)
                || ssh_config_cycle_key(&parent_canonical, cycle_key_salt) != parent_cycle_key
            {
                return Err(SshConfigCommandFailure::InvalidPath {
                    path: requested_path.to_string(),
                });
            }
            let parent_dir =
                parent_canonical
                    .parent()
                    .ok_or_else(|| SshConfigCommandFailure::InvalidPath {
                        path: requested_path.to_string(),
                    })?;
            Ok(parent_dir.join(relative_path))
        }
        _ => Err(SshConfigCommandFailure::InvalidPath {
            path: requested_path.to_string(),
        }),
    }
}

/// Minimal shell-style matcher for the final path component of an `Include`
/// glob. Supports `*` (any run) and `?` (any single char) — the shapes that
/// cover real OpenSSH configs (`conf.d/*`, `*.conf`, `10-*`). `[` is treated
/// literally; bracket classes in Include patterns are vanishingly rare.
fn glob_match(pattern: &str, text: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let text: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pattern: Option<usize> = None;
    let mut star_text = 0usize;
    while ti < text.len() {
        if pi < pattern.len() && (pattern[pi] == '?' || pattern[pi] == text[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < pattern.len() && pattern[pi] == '*' {
            star_pattern = Some(pi);
            star_text = ti;
            pi += 1;
        } else if let Some(start) = star_pattern {
            pi = start + 1;
            star_text += 1;
            ti = star_text;
        } else {
            return false;
        }
    }
    while pi < pattern.len() && pattern[pi] == '*' {
        pi += 1;
    }
    pi == pattern.len()
}

/// Expand an `Include` glob (e.g. `~/.ssh/conf.d/*`) to the files it matches,
/// each with its content. Security boundary mirrors the single-file reader:
/// the glob's directory and every match are canonicalized and must live under
/// `~/.ssh/`; matches outside it are dropped. Only the final component may be
/// a glob — a glob in a directory component is refused.
#[tauri::command]
async fn terminal_workspace_glob_ssh_config_files(
    request: GlobSshConfigFilesRequest,
    cycle_key_salt: State<'_, SshConfigCycleKeySalt>,
    resolution_registry: State<'_, SshConfigResolutionRegistry>,
) -> Result<GlobSshConfigFilesResponse, SshConfigCommandFailure> {
    let requested_pattern = request.pattern.clone();
    let cycle_key_salt = cycle_key_salt.inner().clone();
    let resolution_registry = resolution_registry.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        glob_ssh_config_files_blocking(&request, &cycle_key_salt, &resolution_registry)
    })
    .await
    .map_err(|_| SshConfigCommandFailure::WorkerFailed {
        path: requested_pattern,
    })?
}

fn glob_ssh_config_files_blocking(
    request: &GlobSshConfigFilesRequest,
    cycle_key_salt: &SshConfigCycleKeySalt,
    resolution_registry: &SshConfigResolutionRegistry,
) -> Result<GlobSshConfigFilesResponse, SshConfigCommandFailure> {
    let ssh_root =
        canonical_ssh_config_root().ok_or_else(|| SshConfigCommandFailure::SshRootUnavailable {
            path: request.pattern.clone(),
        })?;
    glob_ssh_config_files_from_root(request, &ssh_root, cycle_key_salt, resolution_registry)
}

fn glob_ssh_config_files_from_root(
    request: &GlobSshConfigFilesRequest,
    ssh_root: &std::path::Path,
    cycle_key_salt: &SshConfigCycleKeySalt,
    resolution_registry: &SshConfigResolutionRegistry,
) -> Result<GlobSshConfigFilesResponse, SshConfigCommandFailure> {
    let requested_path = || request.pattern.clone();
    let expanded = resolve_ssh_config_path(
        &request.pattern,
        request.parent_cycle_key.as_deref(),
        request.relative_path.as_deref(),
        ssh_root,
        cycle_key_salt,
        resolution_registry,
    )?;
    let file_pattern = expanded
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| SshConfigCommandFailure::InvalidPath {
            path: requested_path(),
        })?
        .to_string();
    let parent = expanded
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));

    // Only the final component may contain glob metacharacters.
    let parent_text = parent.to_string_lossy();
    if parent_text.contains('*') || parent_text.contains('?') || parent_text.contains('[') {
        return Err(SshConfigCommandFailure::GlobInDirectoryComponent {
            path: requested_path(),
        });
    }

    let parent_canonical =
        parent
            .canonicalize()
            .map_err(|_| SshConfigCommandFailure::PathUnavailable {
                path: requested_path(),
            })?;
    if !parent_canonical.starts_with(ssh_root) {
        return Err(SshConfigCommandFailure::PathOutsideSshRoot {
            path: requested_path(),
        });
    }

    let entries =
        std::fs::read_dir(&parent_canonical).map_err(|_| SshConfigCommandFailure::ReadFailed {
            path: requested_path(),
        })?;

    // #486: OpenSSH applies Include glob matches in byte order (glob(3) under
    // the C locale), and the first setting obtained wins. Collect every
    // matching name, order them by bytes (`String`'s `Ord`), and only then
    // apply the cap, so the files kept are the ones OpenSSH would apply first.
    let mut names: Vec<String> = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| SshConfigCommandFailure::ReadFailed {
            path: requested_path(),
        })?;
        let file_name = entry.file_name();
        let name = match file_name.to_str() {
            Some(name) => name,
            None => continue,
        };
        if glob_match(&file_pattern, name) {
            names.push(name.to_string());
        }
    }
    names.sort();

    let mut matches: Vec<SshConfigGlobMatch> = Vec::new();
    let mut truncated = false;
    for name in names {
        if matches.len() >= SSH_CONFIG_GLOB_MAX_MATCHES {
            truncated = true;
            break;
        }
        let canonical = match parent_canonical.join(&name).canonicalize() {
            Ok(canonical) => canonical,
            Err(_) => continue,
        };
        if !canonical.starts_with(ssh_root) {
            continue;
        }
        let metadata = match std::fs::metadata(&canonical) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if !metadata.is_file() || metadata.len() > SSH_CONFIG_MAX_BYTES {
            continue;
        }
        let content = match std::fs::read_to_string(&canonical) {
            Ok(content) => content,
            Err(_) => continue,
        };
        matches.push(SshConfigGlobMatch {
            cycle_key: resolution_registry.remember(&canonical, cycle_key_salt),
            // The directory-entry name is the caller's glob expansion result,
            // not a resolved path. It keeps cycle diagnostics actionable without
            // exposing the canonical target of a symlink.
            name,
            content,
        });
    }

    Ok(GlobSshConfigFilesResponse { matches, truncated })
}

#[cfg(test)]
mod ssh_config_command_tests {
    use super::{
        glob_match, glob_ssh_config_files_blocking, glob_ssh_config_files_from_root,
        read_ssh_config_file_from_root, GlobSshConfigFilesRequest, ReadSshConfigFileRequest,
        SshConfigCommandFailure, SshConfigCycleKeySalt, SshConfigResolutionRegistry,
    };
    use std::{
        fs,
        path::PathBuf,
        sync::atomic::{AtomicU64, Ordering},
    };

    #[cfg(unix)]
    use std::os::unix::fs::symlink;

    static TEST_ROOT_COUNTER: AtomicU64 = AtomicU64::new(1);

    fn test_root(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "terminal-workspace-{label}-{}-{}",
            std::process::id(),
            TEST_ROOT_COUNTER.fetch_add(1, Ordering::Relaxed)
        ))
    }

    fn read_request(path: impl Into<String>) -> ReadSshConfigFileRequest {
        ReadSshConfigFileRequest {
            path: path.into(),
            parent_cycle_key: None,
            relative_path: None,
        }
    }

    fn glob_request(pattern: impl Into<String>) -> GlobSshConfigFilesRequest {
        GlobSshConfigFilesRequest {
            pattern: pattern.into(),
            parent_cycle_key: None,
            relative_path: None,
        }
    }

    #[test]
    fn glob_match_supports_star_and_question() {
        assert!(glob_match("*.conf", "app.conf"));
        assert!(glob_match("10-*", "10-staging"));
        assert!(glob_match("conf?", "conf1"));
        assert!(glob_match("*", "anything"));
        assert!(!glob_match("*.conf", "app.cfg"));
        assert!(!glob_match("conf?", "conf12"));
        assert!(!glob_match("10-*", "20-prod"));
    }

    #[test]
    fn glob_match_counts_unicode_scalar_values_not_utf16_code_units() {
        // #MAINT-1: this matcher is the canonical one. The Node matcher used
        // to consume one UTF-16 code unit per `?` and never match a newline,
        // so an astral filename was matched natively and skipped in browser
        // mode — the same SSH config produced a different host set per
        // backend.
        assert!(glob_match("a?b", "a🦀b"));
        assert!(!glob_match("a?b", "a🦀🦀b"));
        assert!(glob_match("a*b", "a\nb"));
        assert!(glob_match("a?b", "a\nb"));
        assert!(glob_match("[abc].conf", "[abc].conf"));
        assert!(!glob_match("a?b", "ab"));
    }

    #[test]
    fn glob_refuses_directory_outside_ssh() {
        // A pattern that resolves outside ~/.ssh must be rejected (either
        // because the directory is not under ~/.ssh, or because ~/.ssh itself
        // cannot be canonicalized in this environment — both are errors).
        assert!(glob_ssh_config_files_blocking(
            &glob_request("/etc/*.conf"),
            &SshConfigCycleKeySalt([7; 32]),
            &SshConfigResolutionRegistry::default(),
        )
        .is_err());
    }

    #[test]
    fn unknown_parent_cycle_key_is_a_typed_invalid_path_failure() {
        let requested = "/fixture/.ssh/child.conf";
        let failure = super::resolve_ssh_config_path(
            requested,
            Some("garbage"),
            Some("child.conf"),
            std::path::Path::new("/fixture/.ssh"),
            &SshConfigCycleKeySalt([7; 32]),
            &SshConfigResolutionRegistry::default(),
        )
        .expect_err("an unknown parent key must be rejected");

        assert_eq!(
            failure,
            SshConfigCommandFailure::InvalidPath {
                path: requested.to_string(),
            }
        );
    }

    #[test]
    fn evicted_parent_cycle_key_is_a_typed_invalid_path_failure() {
        let ssh_root = std::path::Path::new("/fixture/.ssh");
        let cycle_key_salt = SshConfigCycleKeySalt([7; 32]);
        let resolution_registry = SshConfigResolutionRegistry::with_max_entries(2);
        let stale_key = resolution_registry.remember(&ssh_root.join("first.conf"), &cycle_key_salt);
        resolution_registry.remember(&ssh_root.join("second.conf"), &cycle_key_salt);
        resolution_registry.remember(&ssh_root.join("third.conf"), &cycle_key_salt);

        let requested = "/fixture/.ssh/child.conf";
        let failure = super::resolve_ssh_config_path(
            requested,
            Some(&stale_key),
            Some("child.conf"),
            ssh_root,
            &cycle_key_salt,
            &resolution_registry,
        )
        .expect_err("an evicted parent key must be rejected");

        assert_eq!(
            failure,
            SshConfigCommandFailure::InvalidPath {
                path: requested.to_string(),
            }
        );
    }

    #[cfg(unix)]
    #[test]
    fn read_rejection_serializes_only_the_requested_path() {
        let root = test_root("ssh-config-read-rejection");
        let ssh_root = root.join("ssh-root");
        fs::create_dir_all(&ssh_root).expect("temporary SSH root should be created");
        let canonical_ssh_root =
            fs::canonicalize(&ssh_root).expect("temporary SSH root should canonicalize");

        let canonical_sentinel = "READ_CONFIG_CANONICAL_PATH_SENTINEL";
        let target_root = root.join(canonical_sentinel);
        fs::create_dir(&target_root).expect("sentinel target root should be created");
        let target = target_root.join("config");
        fs::write(&target, "Host escaped\n").expect("sentinel config should be created");
        let requested = ssh_root.join("visible-config");
        symlink(&target, &requested).expect("config symlink should be created");

        // Prove the fixture reaches the outside-root arm with a canonical path
        // containing the sentinel. Without this check, the no-sentinel
        // assertion could pass because an earlier failure handled the request.
        let canonical = fs::canonicalize(&requested).expect("config symlink should canonicalize");
        assert!(canonical.to_string_lossy().contains(canonical_sentinel));

        let requested = requested.to_string_lossy().to_string();
        let failure = match read_ssh_config_file_from_root(
            &read_request(&requested),
            &canonical_ssh_root,
            &SshConfigCycleKeySalt([7; 32]),
            &SshConfigResolutionRegistry::default(),
        ) {
            Ok(_) => panic!("symlink escaping the SSH root must be rejected"),
            Err(failure) => failure,
        };
        assert_eq!(
            failure,
            SshConfigCommandFailure::PathOutsideSshRoot {
                path: requested.clone(),
            }
        );
        let serialized = serde_json::to_string(&failure).expect("failure must serialize");
        assert!(serialized.contains("\"reason\":\"path-outside-ssh-root\""));
        assert!(serialized.contains(&requested));
        assert!(!serialized.contains(canonical_sentinel));

        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn glob_rejection_serializes_only_the_requested_pattern() {
        let root = test_root("ssh-config-glob-rejection");
        let ssh_root = root.join("ssh-root");
        fs::create_dir_all(&ssh_root).expect("temporary SSH root should be created");
        let canonical_ssh_root =
            fs::canonicalize(&ssh_root).expect("temporary SSH root should canonicalize");

        let canonical_sentinel = "GLOB_CONFIG_CANONICAL_PATH_SENTINEL";
        let target_dir = root.join(canonical_sentinel);
        fs::create_dir(&target_dir).expect("sentinel glob directory should be created");
        let requested_dir = ssh_root.join("visible-directory");
        symlink(&target_dir, &requested_dir).expect("glob directory symlink should be created");

        // Prove canonicalizing the glob's parent reaches the sentinel-bearing
        // directory before checking that serialization withholds it.
        let canonical_parent =
            fs::canonicalize(&requested_dir).expect("glob parent should canonicalize");
        assert!(canonical_parent
            .to_string_lossy()
            .contains(canonical_sentinel));

        let requested_pattern = format!("{}/*.conf", requested_dir.to_string_lossy());
        let failure = match glob_ssh_config_files_from_root(
            &glob_request(&requested_pattern),
            &canonical_ssh_root,
            &SshConfigCycleKeySalt([7; 32]),
            &SshConfigResolutionRegistry::default(),
        ) {
            Ok(_) => panic!("glob parent escaping the SSH root must be rejected"),
            Err(failure) => failure,
        };
        assert_eq!(
            failure,
            SshConfigCommandFailure::PathOutsideSshRoot {
                path: requested_pattern.clone(),
            }
        );
        let serialized = serde_json::to_string(&failure).expect("failure must serialize");
        assert!(serialized.contains("\"reason\":\"path-outside-ssh-root\""));
        assert!(serialized.contains(&requested_pattern));
        assert!(!serialized.contains(canonical_sentinel));

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn glob_returns_matches_in_openssh_byte_order() {
        // #486: OpenSSH orders Include matches by bytes, so uppercase sorts
        // before lowercase and digits compare as text. localeCompare would
        // put `_x.conf` first and `alpha.conf` before `Beta.conf`.
        let root = test_root("ssh-config-glob-byte-order");
        let ssh_root = root.join("ssh-root");
        let dir = ssh_root.join("conf.d");
        fs::create_dir_all(&dir).expect("glob directory should be created");
        let names = [
            "10.conf",
            "2.conf",
            "Beta.conf",
            "Zebra.conf",
            "_x.conf",
            "a b.conf",
            "alpha.conf",
            "ä.conf",
        ];
        for name in names.iter().rev() {
            fs::write(dir.join(name), format!("Host {}\n", name.len())).expect("config");
        }
        let canonical_ssh_root = fs::canonicalize(&ssh_root).expect("SSH root should canonicalize");
        let response = glob_ssh_config_files_from_root(
            &glob_request(format!("{}/*.conf", dir.to_string_lossy())),
            &canonical_ssh_root,
            &SshConfigCycleKeySalt([7; 32]),
            &SshConfigResolutionRegistry::default(),
        )
        .expect("glob should succeed");
        let returned: Vec<&str> = response.matches.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(returned, names.to_vec());
        assert!(!response.truncated);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn glob_over_the_cap_keeps_the_first_files_in_byte_order_and_says_so() {
        // #486: the cap used to apply in directory order before any sort, so
        // a file OpenSSH applies first could be dropped.
        let root = test_root("ssh-config-glob-cap");
        let ssh_root = root.join("ssh-root");
        let dir = ssh_root.join("conf.d");
        fs::create_dir_all(&dir).expect("glob directory should be created");
        let total = super::SSH_CONFIG_GLOB_MAX_MATCHES + 20;
        for index in 0..total {
            fs::write(dir.join(format!("{index:04}.conf")), "Host x\n").expect("config");
        }
        let canonical_ssh_root = fs::canonicalize(&ssh_root).expect("SSH root should canonicalize");
        let response = glob_ssh_config_files_from_root(
            &glob_request(format!("{}/*.conf", dir.to_string_lossy())),
            &canonical_ssh_root,
            &SshConfigCycleKeySalt([7; 32]),
            &SshConfigResolutionRegistry::default(),
        )
        .expect("glob should succeed");
        assert!(response.truncated);
        assert_eq!(response.matches.len(), super::SSH_CONFIG_GLOB_MAX_MATCHES);
        let expected: Vec<String> = (0..super::SSH_CONFIG_GLOB_MAX_MATCHES)
            .map(|index| format!("{index:04}.conf"))
            .collect();
        let returned: Vec<String> = response.matches.iter().map(|m| m.name.clone()).collect();
        assert_eq!(returned, expected);
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn glob_success_withholds_canonical_targets_and_preserves_cycle_identity() {
        let root = test_root("ssh-config-glob-success");
        let ssh_root = root.join("ssh-root");
        let visible_dir = ssh_root.join("conf.d");
        let canonical_sentinel = "GLOB_SUCCESS_CANONICAL_PATH_SENTINEL";
        let target_dir = ssh_root.join(canonical_sentinel);
        fs::create_dir_all(&visible_dir).expect("visible glob directory should be created");
        fs::create_dir(&target_dir).expect("sentinel target directory should be created");
        let target = target_dir.join("a.conf");
        let sibling = target_dir.join("sibling.conf");
        let distinct = target_dir.join("distinct.conf");
        fs::write(&target, "Include sibling.conf\nHost linked\n")
            .expect("target config should be created");
        fs::write(&sibling, "Host sibling\n").expect("sibling config should be created");
        fs::write(&distinct, "Host distinct\n").expect("distinct config should be created");
        symlink(&target, visible_dir.join("10-visible.conf")).expect("first symlink");
        symlink(&target, visible_dir.join("20-alias.conf")).expect("second symlink");
        symlink(&distinct, visible_dir.join("30-distinct.conf")).expect("distinct symlink");

        let canonical_ssh_root = fs::canonicalize(&ssh_root).expect("SSH root should canonicalize");
        let pattern = format!("{}/*.conf", visible_dir.to_string_lossy());
        let cycle_key_salt = SshConfigCycleKeySalt([7; 32]);
        let resolution_registry = SshConfigResolutionRegistry::default();
        let response = glob_ssh_config_files_from_root(
            &glob_request(&pattern),
            &canonical_ssh_root,
            &cycle_key_salt,
            &resolution_registry,
        )
        .expect("symlink targets inside the SSH root should resolve");

        assert_eq!(response.matches.len(), 3);
        assert_eq!(response.matches[0].name, "10-visible.conf");
        assert_eq!(response.matches[1].name, "20-alias.conf");
        assert_eq!(response.matches[2].name, "30-distinct.conf");
        assert_eq!(response.matches[0].cycle_key, response.matches[1].cycle_key);
        assert_ne!(response.matches[0].cycle_key, response.matches[2].cycle_key);

        let visible_target = visible_dir.join("10-visible.conf");
        let direct = read_ssh_config_file_from_root(
            &read_request(visible_target.to_string_lossy()),
            &canonical_ssh_root,
            &cycle_key_salt,
            &resolution_registry,
        )
        .expect("direct reads should resolve the same symlink target");
        assert_eq!(direct.cycle_key, response.matches[0].cycle_key);

        let nested = read_ssh_config_file_from_root(
            &ReadSshConfigFileRequest {
                path: visible_dir
                    .join("sibling.conf")
                    .to_string_lossy()
                    .to_string(),
                parent_cycle_key: Some(response.matches[0].cycle_key.clone()),
                relative_path: Some("sibling.conf".to_string()),
            },
            &canonical_ssh_root,
            &cycle_key_salt,
            &resolution_registry,
        )
        .expect("nested relative reads should use the canonical target directory");
        assert_eq!(nested.content, "Host sibling\n");

        let serialized = serde_json::to_string(&response).expect("response must serialize");
        assert!(!serialized.contains("\"path\""));
        assert!(!serialized.contains(canonical_sentinel));

        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn nested_relative_reads_reuse_the_backend_canonical_context_at_every_level() {
        let root = test_root("ssh-config-multi-hop");
        let ssh_root = root.join("ssh-root");
        let visible_dir = ssh_root.join("conf.d");
        let targets_dir = ssh_root.join("targets");
        fs::create_dir_all(&visible_dir).expect("visible glob directory should be created");
        fs::create_dir(&targets_dir).expect("canonical targets directory should be created");

        let target = targets_dir.join("a.conf");
        let sibling = targets_dir.join("sibling.conf");
        let deeper = targets_dir.join("deeper.conf");
        fs::write(&target, "Include sibling.conf\n").expect("target config should be created");
        fs::write(&sibling, "Include deeper.conf\n").expect("sibling config should be created");
        fs::write(&deeper, "Host final-hop\n  HostName final.example.com\n")
            .expect("deep config should be created");
        symlink(&target, visible_dir.join("10.conf")).expect("fragment symlink should be created");

        let canonical_ssh_root = fs::canonicalize(&ssh_root).expect("SSH root should canonicalize");
        let cycle_key_salt = SshConfigCycleKeySalt([7; 32]);
        let resolution_registry = SshConfigResolutionRegistry::default();
        let glob = glob_ssh_config_files_from_root(
            &glob_request(format!("{}/*.conf", visible_dir.to_string_lossy())),
            &canonical_ssh_root,
            &cycle_key_salt,
            &resolution_registry,
        )
        .expect("the symlinked fragment should resolve");
        assert_eq!(glob.matches.len(), 1);

        let visible_sibling = visible_dir.join("sibling.conf");
        assert!(!visible_sibling.exists());
        let sibling_read = read_ssh_config_file_from_root(
            &ReadSshConfigFileRequest {
                path: visible_sibling.to_string_lossy().to_string(),
                parent_cycle_key: Some(glob.matches[0].cycle_key.clone()),
                relative_path: Some("sibling.conf".to_string()),
            },
            &canonical_ssh_root,
            &cycle_key_salt,
            &resolution_registry,
        )
        .expect("the first nested relative Include should resolve canonically");

        let visible_deeper = visible_dir.join("deeper.conf");
        assert!(!visible_deeper.exists());
        let deeper_read = read_ssh_config_file_from_root(
            &ReadSshConfigFileRequest {
                path: visible_deeper.to_string_lossy().to_string(),
                parent_cycle_key: Some(sibling_read.cycle_key.clone()),
                relative_path: Some("deeper.conf".to_string()),
            },
            &canonical_ssh_root,
            &cycle_key_salt,
            &resolution_registry,
        )
        .expect("the second nested relative Include should reuse canonical context");
        assert!(deeper_read.content.contains("Host final-hop"));

        let serialized = format!(
            "{}{}{}",
            serde_json::to_string(&glob).expect("glob response must serialize"),
            serde_json::to_string(&sibling_read).expect("sibling response must serialize"),
            serde_json::to_string(&deeper_read).expect("deeper response must serialize"),
        );
        assert!(!serialized.contains("\"path\""));
        assert!(!serialized.contains(&targets_dir.to_string_lossy().to_string()));

        let _ = fs::remove_dir_all(root);
    }
}

#[tauri::command]
async fn terminal_workspace_create_backend_session(
    native_sessions: State<'_, NativeSessionRegistry>,
    native_forwards: State<'_, NativeForwardRegistry>,
    // #151: the TOFU store is Tauri state rather than something resolved inside
    // the connect path, so connect_native_session needs no AppHandle.
    native_host_keys: State<'_, SharedNativeHostKeyStore>,
    app: AppHandle,
    request: CreateBackendSessionRequest,
) -> Result<CreateSessionResponse, IpcError> {
    let host_key_store = native_host_keys.inner().clone();
    validate_session_target(&request.host)?;

    if !should_use_native_session(&request.host) {
        return Err(IpcError::internal(format!(
            "Native transport does not support {} sessions without credentials",
            request.host.protocol
        )));
    }

    let session_id = next_native_session_id();
    let sandbox = is_sandbox_protocol(&request.host.protocol);
    let wait_for_attach = sandbox.then(|| Arc::new(Condvar::new()));
    let state = Arc::new(Mutex::new(NativeSessionState {
        connection_state: "connecting".to_string(),
        sandbox_start: wait_for_attach
            .clone()
            .map(SandboxStart::Waiting)
            .unwrap_or_default(),
        ..NativeSessionState::default()
    }));
    let native_registry = native_sessions.inner().clone();
    let forward_registry = native_forwards.inner().clone();
    let host = request.host;
    let session_host = host.clone();
    let app_handle = app.clone();
    let session_id_for_thread = session_id.clone();
    let state_for_thread = state.clone();
    // Create the command channel and insert the session handle BEFORE spawning
    // any loop thread. Previously the loop was spawned first and the handle
    // inserted afterwards, so a loop that failed and exited immediately called
    // remove_native_session for an id not yet in the registry (a no-op) and the
    // late insert then left a permanently-orphaned dead handle; the blanket
    // "connected" below could also overwrite the loop's terminal state on an
    // instant failure. Inserting first makes the loop's remove-on-exit correct,
    // and each loop now owns its own connected/disconnected transitions.
    let (command_sender, mut command_receiver_async) =
        channel(NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY);
    let (relay_sender, command_receiver) =
        mpsc::sync_channel(NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY);
    let (wake_reader, wake_writer) = NativeSessionCommandWakeReader::pair()
        .map_err(|error| format!("Failed to create native-session wake pipe: {error}"))?;
    thread::spawn(move || {
        while let Some(command) = command_receiver_async.blocking_recv() {
            if relay_sender.send(command).is_err() {
                break;
            }
            wake_writer.notify();
        }
    });
    insert_native_session(
        native_sessions.inner(),
        &session_id,
        NativeSessionHandle {
            command_sender,
            host: session_host,
            state: state.clone(),
        },
    );

    let is_external = sandbox
        || matches!(
            host.protocol.as_str(),
            "localShell" | "telnet" | "serial" | "mosh"
        );
    let has_jump_host = host.jump_host.is_some();

    if is_external {
        thread::spawn(move || {
            // A health check or missing launcher can exit before the create
            // IPC returns. Attach the terminal first so teardown cannot drop
            // its output. An abandoned renderer never launches a process.
            if wait_for_attach.is_some_and(|start| {
                !wait_for_sandbox_stream(
                    &native_registry,
                    &session_id_for_thread,
                    &state_for_thread,
                    &start,
                    Duration::from_secs(10),
                )
            }) {
                return;
            }
            run_external_command_session_loop(
                app_handle,
                native_registry,
                forward_registry,
                session_id_for_thread,
                state_for_thread,
                host,
                command_receiver,
            );
        });
        // Stays "connecting" until the loop emits "connected" once the process
        // is actually up.
    } else if has_jump_host {
        thread::spawn(move || {
            run_jump_host_session_loop(
                app_handle,
                native_registry,
                forward_registry,
                session_id_for_thread,
                state_for_thread,
                host,
                command_receiver,
            );
        });
        // Stays "connecting" until the loop establishes the jump chain.
    } else {
        // Direct SSH connects synchronously. On failure, remove the handle we
        // pre-inserted so a failed connect leaves no orphan, then report it.
        let connect_result = tauri::async_runtime::spawn_blocking(move || {
            let (session, channel) = connect_native_session(&host, host_key_store.as_ref())?;
            thread::spawn(move || {
                run_native_session_loop(
                    app_handle,
                    native_registry,
                    forward_registry,
                    session_id_for_thread,
                    state_for_thread,
                    session,
                    channel,
                    command_receiver,
                    wake_reader,
                );
            });
            Ok::<(), IpcError>(())
        })
        .await
        .map_err(|error| IpcError::internal(error.to_string()))
        .and_then(|inner| inner);

        if let Err(error) = connect_result {
            remove_native_session(native_sessions.inner(), &session_id);
            // A forward started while this connect was in progress registered
            // against the session; close it like any other teardown does.
            close_native_forwards_for_session(native_forwards.inner(), &session_id);
            return Err(error);
        }
        // Direct SSH is connected once connect_native_session returns; the
        // spawned run_native_session_loop emits "connected" from its own thread
        // so it cannot race (and lose to) an instant-EOF "disconnected".
    }

    Ok(CreateSessionResponse { session_id })
}

#[tauri::command]
async fn terminal_workspace_close_backend_session(
    native_sessions: State<'_, NativeSessionRegistry>,
    native_forwards: State<'_, NativeForwardRegistry>,
    request: SessionIdRequest,
) -> Result<BackendBooleanResponse, IpcError> {
    if let Some(handle) = remove_native_session(native_sessions.inner(), &request.session_id) {
        close_native_forwards_for_session(native_forwards.inner(), &request.session_id);
        // #205: still fire-and-forget, and still correct on a bounded channel.
        // Close is a promptness optimisation, not the shutdown guarantee: the
        // handle was just removed from the registry above, so once it and any
        // transient clone drop, the channel disconnects and every loop already
        // treats TryRecvError::Disconnected as close.
        let _ = handle.command_sender.try_send(NativeSessionCommand::Close);
        return Ok(BackendBooleanResponse {
            ok: true,
            pending: None,
        });
    }

    Err(IpcError::internal("Session not found in native runtime"))
}

#[tauri::command]
async fn terminal_workspace_resize_backend_session(
    native_sessions: State<'_, NativeSessionRegistry>,
    request: ResizeBackendSessionRequest,
) -> Result<BackendBooleanResponse, IpcError> {
    if let Some(handle) = get_native_session(native_sessions.inner(), &request.session_id) {
        handle
            .command_sender
            .try_send(NativeSessionCommand::Resize {
                cols: request.payload.cols,
                rows: request.payload.rows,
            })
            .map_err(|error| match error {
                TrySendError::Full(_) => {
                    "Session input queue is full; the session is not draining input".to_string()
                }
                TrySendError::Closed(_) => "Session stream is closed".to_string(),
            })?;

        return Ok(BackendBooleanResponse {
            ok: true,
            pending: None,
        });
    }

    Err(IpcError::internal("Session not found in native runtime"))
}

#[tauri::command]
async fn terminal_workspace_open_backend_session_stream(
    app: AppHandle,
    native_sessions: State<'_, NativeSessionRegistry>,
    request: SessionStreamRequest,
) -> Result<SessionStreamOpenResponse, IpcError> {
    open_native_session_stream(&app, native_sessions.inner(), &request.session_id)
        .map_err(IpcError::from)
}

#[tauri::command]
fn terminal_workspace_send_backend_session_stream(
    native_sessions: State<'_, NativeSessionRegistry>,
    request: SessionStreamSendRequest,
) -> Result<BackendBooleanResponse, IpcError> {
    send_native_session_stream(native_sessions.inner(), request).map_err(IpcError::from)
}

#[tauri::command]
fn terminal_workspace_close_backend_session_stream(
    native_sessions: State<'_, NativeSessionRegistry>,
    request: SessionStreamRequest,
) -> Result<BackendBooleanResponse, IpcError> {
    if let Some(response) = close_native_session_stream(native_sessions.inner(), request.clone()) {
        return Ok(response);
    }

    Ok(BackendBooleanResponse {
        ok: true,
        pending: None,
    })
}

/// Channel name the renderer subscribes to for native menu activations.
/// Payload is the menu-item id string (e.g. "menu:nav-hosts").
const MENU_EVENT_NAME: &str = "terminal_workspace://menu-event";
/// UX-3: emitted on the main window's CloseRequested after the close is
/// prevented. The renderer acknowledges it (terminal_workspace_ack_close_request),
/// then decides (active transfers?) and either closes via
/// terminal_workspace_confirm_close_window or shows a confirmation dialog.
const WINDOW_CLOSE_REQUESTED_EVENT: &str = "terminal_workspace://window-close-requested";
/// UX-3: how long a forwarded close request may go unacknowledged before the
/// window closes anyway, so a dead renderer cannot veto closing indefinitely.
const WINDOW_CLOSE_ACK_TIMEOUT_MS: u64 = 2_000;

/// Build the macOS application menu. Each non-system item carries a stable
/// string id (`menu:*`) that the renderer maps to an action via the
/// `MENU_EVENT_NAME` event channel. Accelerators here become OS-handled
/// keyboard shortcuts; the renderer's keydown handlers remain in place as a
/// fallback for browser/dev mode where there is no native menu.
/// See parity-and-hardening-review §4.7 / plan P1-UX4.
fn build_app_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let about = AboutMetadataBuilder::new()
        .name(Some("Terminal Workspace".to_string()))
        .copyright(app.config().bundle.copyright.clone())
        .build();

    let app_submenu = SubmenuBuilder::new(app, "Terminal Workspace")
        .about(Some(about))
        .separator()
        .item(
            &MenuItemBuilder::with_id("menu:settings", "Settings…")
                .accelerator("CmdOrCtrl+,")
                .build(app)?,
        )
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;

    let file_submenu = SubmenuBuilder::new(app, "File")
        .item(
            &MenuItemBuilder::with_id("menu:new-tab", "New Tab")
                .accelerator("CmdOrCtrl+T")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("menu:duplicate-tab", "Duplicate Tab")
                .accelerator("CmdOrCtrl+Shift+T")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("menu:close-tab", "Close Tab")
                .accelerator("CmdOrCtrl+W")
                .build(app)?,
        )
        .separator()
        .item(&MenuItemBuilder::with_id("menu:import-ssh-config", "Import SSH config…").build(app)?)
        .build()?;

    let edit_submenu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    // Keep number shortcuts in the webview, where they honor the shortcut
    // preference and leave focused text fields and terminals alone. Native
    // menu accelerators would consume those keystrokes before the webview.
    let view_submenu = SubmenuBuilder::new(app, "View")
        .item(&MenuItemBuilder::with_id("menu:nav-hosts", "Hosts").build(app)?)
        .item(&MenuItemBuilder::with_id("menu:nav-sessions", "Sessions").build(app)?)
        .item(&MenuItemBuilder::with_id("menu:nav-snippets", "Snippets").build(app)?)
        .item(&MenuItemBuilder::with_id("menu:nav-keys", "Keys").build(app)?)
        .item(&MenuItemBuilder::with_id("menu:nav-runbooks", "Runbooks").build(app)?)
        .item(&MenuItemBuilder::with_id("menu:nav-transfers", "Transfers").build(app)?)
        .item(&MenuItemBuilder::with_id("menu:nav-tunnels", "Tunnels").build(app)?)
        .item(&MenuItemBuilder::with_id("menu:nav-settings", "Settings").build(app)?)
        .separator()
        .item(
            &MenuItemBuilder::with_id("menu:command-palette", "Command Palette")
                .accelerator("CmdOrCtrl+K")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("menu:toggle-density", "Toggle Compact Density")
                .build(app)?,
        )
        .separator()
        .fullscreen()
        .build()?;

    let window_submenu = SubmenuBuilder::new(app, "Window")
        .item(
            &MenuItemBuilder::with_id("menu:next-tab", "Next Tab")
                .accelerator("CmdOrCtrl+Shift+]")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("menu:prev-tab", "Previous Tab")
                .accelerator("CmdOrCtrl+Shift+[")
                .build(app)?,
        )
        .separator()
        .minimize()
        .build()?;

    let help_submenu = SubmenuBuilder::new(app, "Help")
        .item(
            &MenuItemBuilder::with_id(web_links::HELP_MENU_ID, "Terminal Workspace Documentation")
                .build(app)?,
        )
        .build()?;

    MenuBuilder::new(app)
        .items(&[
            &app_submenu,
            &file_submenu,
            &edit_submenu,
            &view_submenu,
            &window_submenu,
            &help_submenu,
        ])
        .build()
}

fn persistence_migrations() -> Vec<Migration> {
    vec![
        Migration {
            version: 1,
            description: "create_terminal_workspace_persistence_tables",
            // version 2 below; do not edit version 1: existing installs have
            // already run it and would never see a change made here.
            sql: r#"
            CREATE TABLE IF NOT EXISTS hosts_store (
                id TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS keys_store (
                id TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS known_hosts_store (
                id TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS identities_store (
                id TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS snippets_store (
                id TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS deletions (
                kind TEXT NOT NULL,
                id TEXT NOT NULL,
                deleted_at TEXT NOT NULL,
                PRIMARY KEY (kind, id)
            );
            CREATE INDEX IF NOT EXISTS deletions_deleted_at_idx
                ON deletions (deleted_at DESC);
        "#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 2,
            description: "create_runbooks_store_table",
            sql: r#"
            CREATE TABLE IF NOT EXISTS runbooks_store (
                id TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
        "#,
            kind: MigrationKind::Up,
        },
    ]
}

/// #180: mirrors `tauri-plugin-sql` 2.4.0's private `wrapper.rs::path_mapper`.
/// Verified unchanged through 2.6.0 (#414): the upstream mapper is identical
/// across 2.4.0, 2.4.1 and 2.6.0. Tests cover only this helper, not the plugin
/// mapper, so re-check it before upgrading.
fn database_path_for_url(app_config_dir: &Path, database_url: &str) -> io::Result<PathBuf> {
    let relative_path = database_url
        .split_once(':')
        .map(|(_, path)| path)
        .ok_or_else(|| {
            io::Error::other(format!(
                "could not parse SQLite database URL {database_url:?}"
            ))
        })?;

    Ok(app_config_dir.join(relative_path))
}

fn terminal_workspace_database_path(app_config_dir: &Path) -> io::Result<PathBuf> {
    database_path_for_url(app_config_dir, TERMINAL_WORKSPACE_DATABASE_URL)
}

fn legacy_database_path(app_config_dir: &Path) -> io::Result<PathBuf> {
    database_path_for_url(app_config_dir, LEGACY_DATABASE_URL)
}

fn sqlite_database_sidecar_path(database_path: &Path, suffix: &str) -> io::Result<PathBuf> {
    let file_name = database_path.file_name().ok_or_else(|| {
        io::Error::other(format!(
            "could not derive SQLite sidecar path for {}",
            database_path.display()
        ))
    })?;
    let mut sidecar_file_name = file_name.to_os_string();
    sidecar_file_name.push(format!("-{suffix}"));
    Ok(database_path.with_file_name(sidecar_file_name))
}

fn sqlite_database_migration_temp_path(database_path: &Path) -> io::Result<PathBuf> {
    let file_name = database_path.file_name().ok_or_else(|| {
        io::Error::other(format!(
            "could not derive SQLite migration temp path for {}",
            database_path.display()
        ))
    })?;
    let mut temp_file_name = file_name.to_os_string();
    // Per-process name: two first launches racing each other must not share a
    // temp file (fs::copy truncates), and publishing goes through a create-only
    // hard link below, so the loser simply discards its copy.
    temp_file_name.push(format!(".legacy-migration-tmp-{}", std::process::id()));
    Ok(database_path.with_file_name(temp_file_name))
}

fn copy_legacy_database_sidecar(
    legacy_path: &Path,
    terminal_workspace_path: &Path,
    suffix: &str,
) -> io::Result<()> {
    let legacy_sidecar = sqlite_database_sidecar_path(legacy_path, suffix)?;
    let terminal_workspace_sidecar = sqlite_database_sidecar_path(terminal_workspace_path, suffix)?;
    if !legacy_sidecar.try_exists().map_err(|error| {
        io::Error::other(format!(
            "could not inspect legacy SQLite sidecar {}: {error}",
            legacy_sidecar.display()
        ))
    })? {
        // A sidecar left by an earlier interrupted attempt must not outlive a
        // legacy database that has since been checkpointed: stale WAL frames or
        // a stale journal next to a fresh main file are exactly what SQLite
        // must never see on first open.
        match fs::remove_file(&terminal_workspace_sidecar) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(io::Error::other(format!(
                    "could not remove stale SQLite sidecar {}: {error}",
                    terminal_workspace_sidecar.display()
                )));
            }
        }
        return Ok(());
    }
    fs::copy(&legacy_sidecar, &terminal_workspace_sidecar).map_err(|error| {
        io::Error::other(format!(
            "could not copy legacy SQLite sidecar {} to {}: {error}",
            legacy_sidecar.display(),
            terminal_workspace_sidecar.display()
        ))
    })?;
    sync_migrated_path(&terminal_workspace_sidecar)?;
    Ok(())
}

fn sync_migrated_path(path: &Path) -> io::Result<()> {
    // Durability for the crash window between the copies above and the rename
    // below: without this the rename can reach disk before the copied bytes,
    // leaving the existence guard in place over a torn file.
    fs::File::open(path)
        .and_then(|file| file.sync_all())
        .map_err(|error| {
            io::Error::other(format!(
                "could not sync migrated SQLite file {}: {error}",
                path.display()
            ))
        })
}

/// Concurrency note (#362): the single-instance plugin registered first in
/// `main` turns away a second launch before it reaches this function, which
/// removes the ordinary way two first launches could overlap. It is not
/// airtight (its check is connect-then-bind), so the create-only `hard_link`
/// publish below remains the guard that makes a simultaneous pair safe: the
/// loser sees AlreadyExists and discards its copy (PR #358 review).
fn migrate_legacy_database(app_config_dir: &Path) -> io::Result<()> {
    let terminal_workspace_path = terminal_workspace_database_path(app_config_dir)?;
    if terminal_workspace_path.try_exists().map_err(|error| {
        io::Error::other(format!(
            "could not inspect SQLite database {}: {error}",
            terminal_workspace_path.display()
        ))
    })? {
        return Ok(());
    }

    let legacy_path = legacy_database_path(app_config_dir)?;
    if !legacy_path.try_exists().map_err(|error| {
        io::Error::other(format!(
            "could not inspect legacy SQLite database {}: {error}",
            legacy_path.display()
        ))
    })? {
        return Ok(());
    }

    // #129: create the main database file last. Its presence is the idempotence
    // guard, so copy into a stable temp file first and rename into place only
    // after any sidecars are already available.
    // -journal too: if the legacy database was left in rollback mode (WAL
    // bootstrap is best-effort), a hot journal carries the rollback of an
    // interrupted transaction and must travel with the main file.
    copy_legacy_database_sidecar(&legacy_path, &terminal_workspace_path, "journal")?;
    copy_legacy_database_sidecar(&legacy_path, &terminal_workspace_path, "wal")?;
    copy_legacy_database_sidecar(&legacy_path, &terminal_workspace_path, "shm")?;
    let terminal_workspace_temp_path =
        sqlite_database_migration_temp_path(&terminal_workspace_path)?;
    fs::copy(&legacy_path, &terminal_workspace_temp_path).map_err(|error| {
        io::Error::other(format!(
            "could not copy legacy SQLite database {} to migration temp file {}: {error}",
            legacy_path.display(),
            terminal_workspace_temp_path.display()
        ))
    })?;
    sync_migrated_path(&terminal_workspace_temp_path)?;
    // Publish with a create-only hard link: it fails with AlreadyExists if another
    // process published first, which makes the existence guard an atomic claim
    // rather than a check-then-rename race.
    match fs::hard_link(&terminal_workspace_temp_path, &terminal_workspace_path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            let _ = fs::remove_file(&terminal_workspace_temp_path);
            return Ok(());
        }
        Err(error) => {
            let _ = fs::remove_file(&terminal_workspace_temp_path);
            return Err(io::Error::other(format!(
                "could not publish migrated SQLite database {} as {}: {error}",
                terminal_workspace_temp_path.display(),
                terminal_workspace_path.display()
            )));
        }
    }
    let _ = fs::remove_file(&terminal_workspace_temp_path);
    // The directory entry is what makes the publish durable. Best-effort: some
    // platforms cannot open a directory for sync (Windows), and a missing
    // directory fsync degrades durability, not correctness.
    let _ = sync_migrated_path(app_config_dir);
    Ok(())
}

async fn bootstrap_terminal_workspace_database_wal(database_path: &Path) -> io::Result<()> {
    let options = SqliteConnectOptions::new()
        .filename(database_path)
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal);
    let mut connection = options.connect().await.map_err(|error| {
        io::Error::other(format!(
            "could not open SQLite database {} for WAL bootstrap: {error}",
            database_path.display()
        ))
    })?;
    let observed_mode: String = sqlx::query_scalar("PRAGMA journal_mode")
        .fetch_one(&mut connection)
        .await
        .map_err(|error| {
            io::Error::other(format!(
                "could not verify SQLite journal mode for {}: {error}",
                database_path.display()
            ))
        })?;
    connection.close().await.map_err(|error| {
        io::Error::other(format!(
            "could not close SQLite WAL bootstrap connection for {}: {error}",
            database_path.display()
        ))
    })?;

    if !observed_mode.eq_ignore_ascii_case("wal") {
        return Err(io::Error::other(format!(
            "SQLite database {} remained in {observed_mode:?} journal mode; expected WAL",
            database_path.display()
        )));
    }

    Ok(())
}

async fn bootstrap_terminal_workspace_database_wal_best_effort<Warn>(
    app_config_dir: io::Result<PathBuf>,
    report_warning: Warn,
) -> Result<(), Box<dyn std::error::Error>>
where
    Warn: FnOnce(&str),
{
    // Directory resolution/creation stays best-effort exactly as before #129:
    // on a restricted filesystem the app still ran in SQLite's available mode.
    let app_config_dir = match app_config_dir.and_then(|app_config_dir| {
        fs::create_dir_all(&app_config_dir).map_err(|error| {
            io::Error::other(format!(
                "could not create app config directory {} for SQLite WAL bootstrap: {error}",
                app_config_dir.display()
            ))
        })?;
        Ok(app_config_dir)
    }) {
        Ok(app_config_dir) => app_config_dir,
        Err(error) => {
            report_warning(&format!(
                "warning: SQLite WAL bootstrap did not complete; continuing with SQLite's available journal mode: {error}"
            ));
            return Ok(());
        }
    };
    // #129: the legacy-database migration is NOT best-effort. If it fails, startup
    // must stop here — otherwise tauri-plugin-sql creates an empty database and the
    // presence guard skips the legacy copy forever (silent data loss).
    migrate_legacy_database(&app_config_dir)?;

    let result = async {
        let database_path = terminal_workspace_database_path(&app_config_dir)?;
        bootstrap_terminal_workspace_database_wal(&database_path).await
    }
    .await;

    // #180: WAL can be unavailable on network or restricted filesystems. Before
    // #180 the app still worked in SQLite's available mode, so availability wins.
    if let Err(error) = result {
        report_warning(&format!(
            "warning: SQLite WAL bootstrap did not complete; continuing with SQLite's available journal mode: {error}"
        ));
    }

    Ok(())
}

/// #765: one deep-link URL handed to the renderer. `id` is assigned by the
/// native shell so the two delivery paths (live event and cold-launch inbox)
/// deduplicate the same open.
#[derive(Clone, serde::Serialize)]
struct AppControlUrlPayload {
    id: u64,
    url: String,
}

#[derive(Default)]
struct AppControlInboxState {
    next_id: u64,
    urls: VecDeque<AppControlUrlPayload>,
}

/// #765: a URL delivered at a cold launch can arrive before the renderer has
/// installed its event listener. The inbox holds it until the renderer drains
/// it; the live event still fires so a running app does not wait for a poll.
#[derive(Default)]
struct AppControlInbox {
    inner: Mutex<AppControlInboxState>,
}

impl AppControlInbox {
    fn push(&self, url: String) -> AppControlUrlPayload {
        let mut state = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.next_id = state.next_id.wrapping_add(1);
        let payload = AppControlUrlPayload {
            id: state.next_id,
            url,
        };
        state.urls.push_back(payload.clone());
        while state.urls.len() > APP_CONTROL_INBOX_LIMIT {
            state.urls.pop_front();
        }
        payload
    }

    fn drain(&self) -> Vec<AppControlUrlPayload> {
        let mut state = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.urls.drain(..).collect()
    }
}

/// #765: queue one opened URL for the renderer and notify it live.
fn forward_app_control_url<R: Runtime>(app: &AppHandle<R>, raw: String) {
    let payload = app.state::<AppControlInbox>().push(raw);
    if let Err(error) = app.emit(APP_CONTROL_URL_EVENT, payload) {
        log::warn!("[terminal-workspace] failed to forward app-control URL: {error}");
    }
}

/// #765: the renderer drains URLs that arrived before its listener was ready,
/// and again after each live event, so a reload does not replay them (#768).
#[tauri::command]
fn terminal_workspace_drain_app_control_urls(
    inbox: State<'_, AppControlInbox>,
) -> Vec<AppControlUrlPayload> {
    inbox.drain()
}

fn terminal_workspace_wal_bootstrap_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("terminal-workspace-wal-bootstrap")
        .setup(|app, _api| {
            let app_config_dir = app.path().app_config_dir().map_err(|error| {
                io::Error::other(format!(
                    "could not resolve app config directory for SQLite WAL bootstrap: {error}"
                ))
            });
            tauri::async_runtime::block_on(bootstrap_terminal_workspace_database_wal_best_effort(
                app_config_dir,
                |warning| log::warn!("{warning}"),
            ))
        })
        .build()
}

fn main() {
    let app = tauri::Builder::default()
        // #362: must be the FIRST plugin. A second launch (`open -n`, a direct
        // binary exec, a script) is redirected here and exits before the log,
        // WAL-bootstrap and SQL plugins run. Defence in depth, not the guard:
        // the plugin's macOS check is connect-then-bind (a truly simultaneous
        // pair can both pass, and the /tmp socket is per-identifier, not
        // per-user), so the migration keeps its own atomic publish (#358) and
        // LaunchServices keeps serialising bundle launches. argv/cwd are
        // ignored on purpose: the plugin's deep-link feature forwards an
        // opened `terminal-workspace://` URL (#765), and the app opens no files.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        // #765: `terminal-workspace://` URL scheme. Registered after
        // single-instance so the single-instance deep-link feature can
        // forward URLs passed to a second launch.
        .plugin(tauri_plugin_deep_link::init())
        .plugin(
            tauri_plugin_log::Builder::new()
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some("terminal-workspace".to_string()),
                    }),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Webview),
                ])
                .level(log::LevelFilter::Info)
                .max_file_size(1_048_576)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepAll)
                .build(),
        )
        // #180: order is correctness-critical — bootstrap the file in WAL mode
        // before tauri-plugin-sql preloads its pool and runs migrations.
        .plugin(terminal_workspace_wal_bootstrap_plugin())
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations(TERMINAL_WORKSPACE_DATABASE_URL, persistence_migrations())
                .build(),
        )
        // #86: auto-updater. Endpoints + signing pubkey come from
        // tauri.conf.json#plugins.updater; the commands below drive it.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(new_ssh_config_cycle_key_salt())
        .manage(SshConfigResolutionRegistry::default())
        .manage(NativeSessionRegistry::default())
        .manage(NativeForwardRegistry::default())
        .manage(AppExitDrainGuard::default())
        .manage(WindowCloseGate::default())
        .manage(AppControlInbox::default())
        .setup(|app| {
            // #151: resolve the durable host-key store once, through Tauri, so it
            // follows the bundle identifier and never lands in the per-session
            // temp roots that get deleted on teardown. Folded into THIS setup
            // block deliberately — Builder::setup keeps only one closure, so a
            // second .setup() call would silently replace the menu wiring below.
            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|error| format!("could not resolve the app data directory: {error}"))?;
            let host_key_store = SharedNativeHostKeyStore::new(NativeHostKeyStore::new(&data_dir)?);
            // #151 slice 2: publish the same store for the OpenSSH-driven jump
            // path, which hands its file to `ssh`.
            native_host_keys::publish_durable_host_keys(host_key_store.clone());
            app.manage(host_key_store);

            // #472: the renderer's typed persistence commands. The SQL plugin's
            // setup has already created and migrated this file (plugins set up
            // before this closure runs); the pool connects on first use.
            let config_dir = app
                .path()
                .app_config_dir()
                .map_err(|error| format!("could not resolve the app config directory: {error}"))?;
            let database_path = terminal_workspace_database_path(&config_dir)?;
            app.manage(persistence::PersistenceStore::open_lazy(&database_path));

            let handle = app.handle();
            let menu = build_app_menu(handle)?;
            app.set_menu(menu)?;
            // Bridge OS menu activations to the renderer. Errors are not
            // recoverable here and the menu would degrade silently if we
            // panicked, so we log and continue. The renderer treats missing
            // events as "menu disabled in this build".
            let event_handle = handle.clone();
            app.on_menu_event(move |_app_handle, event| {
                let id_str = event.id().0.clone();
                if id_str == web_links::HELP_MENU_ID {
                    web_links::open_documentation();
                    return;
                }
                if let Err(error) = event_handle.emit(MENU_EVENT_NAME, id_str.clone()) {
                    log::warn!(
                        "[terminal-workspace] failed to forward menu event {id_str}: {error}"
                    );
                }
            });
            // #765: opened `terminal-workspace://` URLs arrive here on a cold
            // launch and while the app is running. Queue each one for a
            // renderer that may still be mounting, then notify it; the
            // renderer's confirmation gate is the only thing that acts on it.
            // On a cold launch the URL that started the process can already
            // be current before the listener below exists (Windows/Linux CLI
            // arguments are handled during plugin init). Queue it first;
            // live opens arrive through `on_open_url`.
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                for url in urls {
                    forward_app_control_url(handle, url.to_string());
                }
            }
            let deep_link_handle = handle.clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    forward_app_control_url(&deep_link_handle, url.to_string());
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            terminal_workspace_transport_info,
            terminal_workspace_protocol_runtime_status,
            terminal_workspace_backend_status,
            terminal_workspace_inspect_private_key,
            terminal_workspace_generate_private_key,
            terminal_workspace_scan_known_host,
            sftp::terminal_workspace_sftp_list_directory,
            sftp::terminal_workspace_sftp_create_directory,
            sftp::terminal_workspace_sftp_rename_entry,
            sftp::terminal_workspace_sftp_delete_entry,
            sftp::terminal_workspace_sftp_upload_file,
            sftp::terminal_workspace_sftp_download_file,
            terminal_workspace_list_session_forwards,
            terminal_workspace_create_forward,
            terminal_workspace_delete_forward,
            terminal_workspace_execute_snippet_on_hosts,
            terminal_workspace_persistence_read_store,
            terminal_workspace_persistence_write_store,
            terminal_workspace_persistence_remove_store,
            terminal_workspace_persistence_read_deletions,
            terminal_workspace_persistence_replace_deletions,
            terminal_workspace_persistence_clear_deletions,
            terminal_workspace_load_host_secrets,
            terminal_workspace_store_host_secrets,
            terminal_workspace_clear_host_secrets,
            terminal_workspace_load_key_passphrase,
            terminal_workspace_store_key_passphrase,
            terminal_workspace_clear_key_passphrase,
            terminal_workspace_load_identity_passphrase,
            terminal_workspace_store_identity_passphrase,
            terminal_workspace_clear_identity_passphrase,
            terminal_workspace_read_ssh_config_file,
            terminal_workspace_glob_ssh_config_files,
            terminal_workspace_create_backend_session,
            terminal_workspace_close_backend_session,
            terminal_workspace_resize_backend_session,
            terminal_workspace_open_backend_session_stream,
            terminal_workspace_send_backend_session_stream,
            terminal_workspace_close_backend_session_stream,
            terminal_workspace_import_private_key_from_body,
            terminal_workspace_copy_key_to_host,
            terminal_workspace_set_dock_badge,
            sandbox_session::terminal_workspace_sandbox_installed,
            sandbox_session::terminal_workspace_sandbox_sessions,
            sandbox_session::terminal_workspace_sandbox_waiting,
            web_links::terminal_workspace_open_web_link,
            terminal_workspace_confirm_close_window,
            terminal_workspace_set_close_guard_ready,
            terminal_workspace_ack_close_request,
            terminal_workspace_drain_app_control_urls,
            terminal_workspace_check_for_updates,
            terminal_workspace_install_update_and_restart
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, mut event| {
            // #472: let an in-flight save finish before the process exits.
            // Exit follows every quit path, including app_handle.exit below.
            if let tauri::RunEvent::Exit = event {
                if let Some(store) = app_handle.try_state::<persistence::PersistenceStore>() {
                    store.close_blocking();
                }
                return;
            }
            // `ref mut` (not a by-value binding): the UX-3 WindowEvent
            // handler below still needs `event`, and a by-value `api` would
            // partially move it.
            if let tauri::RunEvent::ExitRequested { ref mut api, code, .. } = event {
                let exit_guard = app_handle.state::<AppExitDrainGuard>();
                if exit_guard.in_progress.swap(true, Ordering::AcqRel) {
                    return;
                }

                api.prevent_exit();
                let native_sessions = app_handle.state::<NativeSessionRegistry>();
                let drained = drain_native_sessions_for_app_exit(
                    native_sessions.inner(),
                    Duration::from_millis(APP_EXIT_SESSION_DRAIN_TIMEOUT_MS),
                );
                if !drained {
                    log::warn!(
                        "warning: timed out draining native sessions during app quit; forcing exit with {} sessions still registered",
                        live_native_session_count(native_sessions.inner())
                    );
                }
                app_handle.exit(code.unwrap_or(0));
            }

            // UX-3: intercept the main window's close so the renderer can
            // warn about active file transfers before the window (and every
            // session in it) goes away. The gate vetoes only while the
            // renderer's close guard is mounted and a forwarded request is
            // always bounded by an acknowledgement timeout (see
            // WindowCloseGate), so a failed renderer cannot trap the window.
            if let tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } = event
            {
                if label != "main" {
                    return;
                }
                let gate = app_handle.state::<WindowCloseGate>();
                if let WindowCloseDecision::Forward { seq } = gate.decide() {
                    api.prevent_close();
                    forward_window_close_request(app_handle, seq);
                }
            }
        });
}

#[cfg(test)]
mod native_transport_conformance_tests;

#[cfg(test)]
mod app_control_inbox_tests {
    use super::*;

    #[test]
    fn inbox_assigns_increasing_ids_and_drains_once() {
        let inbox = AppControlInbox::default();
        let first = inbox.push("terminal-workspace://v1/focus?tab=one".to_string());
        let second = inbox.push("terminal-workspace://v1/notice?tab=one&text=hi".to_string());

        assert!(second.id > first.id);
        let drained = inbox.drain();
        assert_eq!(drained.len(), 2);
        assert_eq!(drained[0].url, "terminal-workspace://v1/focus?tab=one");
        assert_eq!(drained[1].id, second.id);
        assert!(inbox.drain().is_empty());
    }

    #[test]
    fn inbox_keeps_only_the_most_recent_urls() {
        let inbox = AppControlInbox::default();
        for index in 0..(APP_CONTROL_INBOX_LIMIT + 5) {
            inbox.push(format!("terminal-workspace://v1/focus?tab=tab-{index}"));
        }
        let drained = inbox.drain();
        assert_eq!(drained.len(), APP_CONTROL_INBOX_LIMIT);
        assert_eq!(drained[0].url, "terminal-workspace://v1/focus?tab=tab-5");
    }
}

#[cfg(test)]
mod native_transport_fixtures;

#[cfg(test)]
mod pty_session_loop_tests;

#[cfg(test)]
mod tauri_events;

#[cfg(test)]
mod env_alias_tests {
    use super::env_var_with_legacy_alias;
    use std::ffi::OsString;

    /// #490: the `TERMSNIP_*` names are the ones the app has always read, and
    /// they keep working; the `TERM_WORKSPACE_*` names are the current ones
    /// and win when both are set.
    ///
    /// Every test names its own variables, and none of them names a variable
    /// another test sets: these run concurrently in one test process, so a
    /// shared name would let one test's variable answer another's question.
    #[test]
    fn reads_the_legacy_name_when_it_is_the_only_one_set() {
        let legacy = ScopedEnv::set("TERMSNIP_TEST_ALIAS_ONLY_LEGACY", "legacy-value");
        assert_eq!(
            env_var_with_legacy_alias(
                "TERM_WORKSPACE_TEST_ALIAS_ONLY_LEGACY_CURRENT",
                "TERMSNIP_TEST_ALIAS_ONLY_LEGACY"
            ),
            Some(OsString::from("legacy-value"))
        );
        drop(legacy);
    }

    #[test]
    fn reads_the_current_name_when_it_is_the_only_one_set() {
        let current = ScopedEnv::set("TERM_WORKSPACE_TEST_ALIAS_ONLY_CURRENT", "current-value");
        assert_eq!(
            env_var_with_legacy_alias(
                "TERM_WORKSPACE_TEST_ALIAS_ONLY_CURRENT",
                "TERMSNIP_TEST_ALIAS_ONLY_CURRENT_LEGACY"
            ),
            Some(OsString::from("current-value"))
        );
        drop(current);
    }

    #[test]
    fn prefers_the_current_name_when_both_are_set() {
        let current = ScopedEnv::set("TERM_WORKSPACE_TEST_ALIAS_BOTH_CURRENT", "current-value");
        let legacy = ScopedEnv::set("TERMSNIP_TEST_ALIAS_BOTH_CURRENT", "legacy-value");
        assert_eq!(
            env_var_with_legacy_alias(
                "TERM_WORKSPACE_TEST_ALIAS_BOTH_CURRENT",
                "TERMSNIP_TEST_ALIAS_BOTH_CURRENT"
            ),
            Some(OsString::from("current-value"))
        );
        drop((current, legacy));
    }

    #[test]
    fn reports_nothing_when_neither_is_set() {
        assert_eq!(
            env_var_with_legacy_alias(
                "TERM_WORKSPACE_TEST_ALIAS_ABSENT_CURRENT",
                "TERMSNIP_TEST_ALIAS_ABSENT_LEGACY"
            ),
            None
        );
    }

    /// A blank value is a placeholder, not an override, so it does not
    /// shadow the name that does carry a value — the rule
    /// `scripts/load-env.sh` applies, and the Node backend's
    /// `envWithLegacyAlias` follows.
    #[test]
    fn a_blank_current_value_does_not_shadow_the_legacy_one() {
        let current = ScopedEnv::set("TERM_WORKSPACE_TEST_ALIAS_BLANK_CURRENT", "");
        let legacy = ScopedEnv::set("TERMSNIP_TEST_ALIAS_BLANK_CURRENT", "legacy-value");
        assert_eq!(
            env_var_with_legacy_alias(
                "TERM_WORKSPACE_TEST_ALIAS_BLANK_CURRENT",
                "TERMSNIP_TEST_ALIAS_BLANK_CURRENT"
            ),
            Some(OsString::from("legacy-value"))
        );
        drop((current, legacy));
    }

    #[test]
    fn a_blank_legacy_value_reads_as_unset() {
        let legacy = ScopedEnv::set("TERMSNIP_TEST_ALIAS_BLANK_LEGACY", "");
        assert_eq!(
            env_var_with_legacy_alias(
                "TERM_WORKSPACE_TEST_ALIAS_BLANK_LEGACY_CURRENT",
                "TERMSNIP_TEST_ALIAS_BLANK_LEGACY"
            ),
            None
        );
        drop(legacy);
    }

    /// Sets an environment variable for the life of the guard and restores
    /// whatever was there before, so the tests do not leak into each other.
    struct ScopedEnv {
        key: &'static str,
        original: Option<OsString>,
    }

    impl ScopedEnv {
        fn set(key: &'static str, value: &str) -> Self {
            let original = std::env::var_os(key);
            std::env::set_var(key, value);
            Self { key, original }
        }
    }

    impl Drop for ScopedEnv {
        fn drop(&mut self) {
            match self.original.take() {
                Some(value) => std::env::set_var(self.key, value),
                None => std::env::remove_var(self.key),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    /// #151: the two copy-key refusal tests exercise validation that happens
    /// BEFORE any connect, so they never reach the store. A throwaway one keeps
    /// them honest about that rather than mocking the type away.
    /// #274: counter, not clock — see native_transport's test_suffix.
    static KEYCHAIN_ACCOUNT_SEQ: std::sync::atomic::AtomicUsize =
        std::sync::atomic::AtomicUsize::new(0);
    static COPYKEY_ROOT_SEQ: std::sync::atomic::AtomicUsize =
        std::sync::atomic::AtomicUsize::new(0);
    /// Names the per-test isolated HOME. The three keychain round-trip tests
    /// run concurrently in one test process, so pid+clock alone would be the
    /// #274 anti-pattern; the counter is what keeps their temp dirs distinct.
    static KEYCHAIN_HOME_SEQ: std::sync::atomic::AtomicUsize =
        std::sync::atomic::AtomicUsize::new(0);

    fn throwaway_host_key_store(label: &str) -> NativeHostKeyStore {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system time should be after unix epoch")
            .as_nanos();
        let seq = COPYKEY_ROOT_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "tw-copykey-{label}-{}-{nanos}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).expect("test root should be created");
        NativeHostKeyStore::new(&root).expect("store")
    }

    use super::*;

    #[test]
    fn window_close_is_not_vetoed_until_the_renderer_reports_ready() {
        let gate = WindowCloseGate::default();
        assert_eq!(gate.decide(), WindowCloseDecision::Allow);

        gate.renderer_ready.store(true, Ordering::SeqCst);
        assert_eq!(gate.decide(), WindowCloseDecision::Forward { seq: 1 });

        // The guard unmounted (top-level ErrorBoundary took over): no veto.
        gate.renderer_ready.store(false, Ordering::SeqCst);
        assert_eq!(gate.decide(), WindowCloseDecision::Allow);
    }

    #[test]
    fn window_close_confirmation_token_is_single_use() {
        let gate = WindowCloseGate::default();
        gate.renderer_ready.store(true, Ordering::SeqCst);
        gate.confirmed.store(true, Ordering::SeqCst);

        assert_eq!(gate.decide(), WindowCloseDecision::Allow);
        assert_eq!(gate.decide(), WindowCloseDecision::Forward { seq: 1 });
    }

    #[test]
    fn unacknowledged_window_close_request_is_reported_unanswered() {
        let gate = WindowCloseGate::default();
        gate.renderer_ready.store(true, Ordering::SeqCst);

        let WindowCloseDecision::Forward { seq: first } = gate.decide() else {
            panic!("a ready renderer should receive the request");
        };
        assert!(gate.request_unanswered(first));
        gate.acknowledge(first);
        assert!(!gate.request_unanswered(first));

        // A later request is tracked on its own; an old ack does not cover it.
        let WindowCloseDecision::Forward { seq: second } = gate.decide() else {
            panic!("a ready renderer should receive the request");
        };
        assert!(second > first);
        assert!(gate.request_unanswered(second));
        gate.acknowledge(second);
        assert!(!gate.request_unanswered(second));
    }

    #[test]
    fn update_download_progress_throttle_suppresses_chunks_but_emits_completion() {
        let started = Instant::now();
        let total = Some(100_000);

        assert!(should_emit_update_download_progress(
            1_000, total, None, started
        ));
        let last_emitted = Some((1_000, started));
        assert!(
            !should_emit_update_download_progress(
                65_000,
                total,
                last_emitted,
                started + Duration::from_millis(99),
            ),
            "intermediate chunks inside the throttle interval must be suppressed"
        );
        assert!(
            should_emit_update_download_progress(
                100_000,
                total,
                last_emitted,
                started + Duration::from_millis(99),
            ),
            "the completed download must emit even inside the throttle interval"
        );
    }

    static SQLITE_ROOT_SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

    struct SqliteTempRoot(PathBuf);

    impl SqliteTempRoot {
        fn new() -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time should be after unix epoch")
                .as_nanos();
            let seq = SQLITE_ROOT_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "tw-sqlite-wal-{}-{nanos}-{seq}",
                std::process::id()
            ));
            fs::create_dir_all(&root).expect("SQLite test root should be created");
            Self(root)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for SqliteTempRoot {
        fn drop(&mut self) {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;

                if let Ok(metadata) = fs::metadata(&self.0) {
                    let mut permissions = metadata.permissions();
                    permissions.set_mode(0o700);
                    let _ = fs::set_permissions(&self.0, permissions);
                }
            }
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn terminal_workspace_database_path_uses_new_file_name() {
        let root = SqliteTempRoot::new();
        let database_path =
            terminal_workspace_database_path(root.path()).expect("database path should resolve");

        assert_eq!(database_path, root.path().join("terminalworkspace.db"));
    }

    #[test]
    fn legacy_database_migration_copies_database_and_sidecars() {
        let root = SqliteTempRoot::new();
        let legacy_path = legacy_database_path(root.path()).expect("legacy path should resolve");
        let terminal_workspace_path =
            terminal_workspace_database_path(root.path()).expect("database path should resolve");
        fs::write(&legacy_path, b"legacy-main").expect("legacy database should be written");
        fs::write(
            sqlite_database_sidecar_path(&legacy_path, "wal").expect("legacy wal path"),
            b"legacy-wal",
        )
        .expect("legacy WAL sidecar should be written");
        fs::write(
            sqlite_database_sidecar_path(&legacy_path, "shm").expect("legacy shm path"),
            b"legacy-shm",
        )
        .expect("legacy SHM sidecar should be written");

        migrate_legacy_database(root.path()).expect("legacy database should migrate");

        assert_eq!(
            fs::read(&terminal_workspace_path).expect("new database should be readable"),
            b"legacy-main"
        );
        assert_eq!(
            fs::read(
                sqlite_database_sidecar_path(&terminal_workspace_path, "wal")
                    .expect("new wal path")
            )
            .expect("new WAL sidecar should be readable"),
            b"legacy-wal"
        );
        assert_eq!(
            fs::read(
                sqlite_database_sidecar_path(&terminal_workspace_path, "shm")
                    .expect("new shm path")
            )
            .expect("new SHM sidecar should be readable"),
            b"legacy-shm"
        );
        assert!(
            legacy_path.exists(),
            "legacy database stays in place for one-release rollback"
        );
    }

    #[test]
    fn legacy_database_migration_copies_rollback_journal_and_removes_stale_sidecars() {
        let root = SqliteTempRoot::new();
        let legacy_path = legacy_database_path(root.path()).expect("legacy path should resolve");
        let terminal_workspace_path =
            terminal_workspace_database_path(root.path()).expect("database path should resolve");
        fs::write(&legacy_path, b"legacy-main").expect("legacy database should be written");
        fs::write(
            sqlite_database_sidecar_path(&legacy_path, "journal").expect("legacy journal path"),
            b"legacy-journal",
        )
        .expect("legacy rollback journal should be written");
        // An earlier interrupted attempt left a WAL next to the target, and the
        // legacy database has since been checkpointed (no legacy WAL any more).
        let stale_wal =
            sqlite_database_sidecar_path(&terminal_workspace_path, "wal").expect("new wal path");
        fs::write(&stale_wal, b"stale-wal").expect("stale WAL should be written");

        migrate_legacy_database(root.path()).expect("legacy database should migrate");

        assert_eq!(
            fs::read(sqlite_database_sidecar_path(&terminal_workspace_path, "journal").unwrap())
                .expect("journal should be copied"),
            b"legacy-journal"
        );
        assert!(
            !stale_wal.exists(),
            "a sidecar from an earlier attempt must not outlive a checkpointed legacy database"
        );
        assert_eq!(fs::read(&terminal_workspace_path).unwrap(), b"legacy-main");
    }

    #[test]
    fn legacy_database_migration_loses_publish_race_without_clobbering_winner() {
        let root = SqliteTempRoot::new();
        let legacy_path = legacy_database_path(root.path()).expect("legacy path should resolve");
        let terminal_workspace_path =
            terminal_workspace_database_path(root.path()).expect("database path should resolve");
        fs::write(&legacy_path, b"legacy-main").expect("legacy database should be written");
        // Simulate the other process having published already: hard_link must
        // refuse, and our temp copy must be discarded rather than renamed over it.
        fs::write(&terminal_workspace_path, b"winner-main").expect("winner should be written");
        let temp_path = sqlite_database_migration_temp_path(&terminal_workspace_path).unwrap();
        fs::write(&temp_path, b"loser-copy").expect("loser temp should be written");

        assert!(matches!(
            fs::hard_link(&temp_path, &terminal_workspace_path).map_err(|e| e.kind()),
            Err(io::ErrorKind::AlreadyExists)
        ));
        migrate_legacy_database(root.path()).expect("migration should skip cleanly");

        assert_eq!(fs::read(&terminal_workspace_path).unwrap(), b"winner-main");
        assert!(
            temp_path.exists(),
            "the guard short-circuits before touching our temp"
        );
    }

    #[test]
    fn legacy_database_migration_skips_when_new_database_exists() {
        let root = SqliteTempRoot::new();
        let legacy_path = legacy_database_path(root.path()).expect("legacy path should resolve");
        let terminal_workspace_path =
            terminal_workspace_database_path(root.path()).expect("database path should resolve");
        fs::write(&legacy_path, b"legacy-main").expect("legacy database should be written");
        fs::write(&terminal_workspace_path, b"current-main")
            .expect("current database should be written");
        fs::write(
            sqlite_database_sidecar_path(&legacy_path, "wal").expect("legacy wal path"),
            b"legacy-wal",
        )
        .expect("legacy WAL sidecar should be written");

        migrate_legacy_database(root.path()).expect("existing database should not migrate");

        assert_eq!(
            fs::read(&terminal_workspace_path).expect("new database should be readable"),
            b"current-main"
        );
        assert!(
            !sqlite_database_sidecar_path(&terminal_workspace_path, "wal")
                .expect("new wal path")
                .exists(),
            "sidecars should not be copied once the guarded database exists"
        );
    }

    #[test]
    fn legacy_database_migration_recovers_from_interrupted_sidecar_copy() {
        let root = SqliteTempRoot::new();
        let legacy_path = legacy_database_path(root.path()).expect("legacy path should resolve");
        let terminal_workspace_path =
            terminal_workspace_database_path(root.path()).expect("database path should resolve");
        let terminal_workspace_wal =
            sqlite_database_sidecar_path(&terminal_workspace_path, "wal").expect("new wal path");
        fs::write(&legacy_path, b"legacy-main").expect("legacy database should be written");
        fs::write(
            sqlite_database_sidecar_path(&legacy_path, "wal").expect("legacy wal path"),
            b"fresh-wal",
        )
        .expect("legacy WAL sidecar should be written");
        fs::write(&terminal_workspace_wal, b"stale-wal")
            .expect("stale WAL sidecar should model an interrupted prior attempt");

        migrate_legacy_database(root.path()).expect("legacy database should migrate");

        assert_eq!(
            fs::read(&terminal_workspace_wal).expect("new WAL sidecar should be readable"),
            b"fresh-wal"
        );
        assert_eq!(
            fs::read(&terminal_workspace_path).expect("new database should be readable"),
            b"legacy-main"
        );
    }

    #[test]
    fn legacy_database_migration_recovers_from_interrupted_main_temp_copy() {
        let root = SqliteTempRoot::new();
        let legacy_path = legacy_database_path(root.path()).expect("legacy path should resolve");
        let terminal_workspace_path =
            terminal_workspace_database_path(root.path()).expect("database path should resolve");
        let terminal_workspace_temp_path =
            sqlite_database_migration_temp_path(&terminal_workspace_path).expect("new temp path");
        fs::write(&legacy_path, b"legacy-main").expect("legacy database should be written");
        fs::write(&terminal_workspace_temp_path, b"stale-main")
            .expect("stale migration temp file should model an interrupted prior attempt");

        migrate_legacy_database(root.path()).expect("legacy database should migrate");

        assert_eq!(
            fs::read(&terminal_workspace_path).expect("new database should be readable"),
            b"legacy-main"
        );
        assert!(
            !terminal_workspace_temp_path.exists(),
            "temp file should be renamed away after successful migration"
        );
    }

    #[tokio::test]
    async fn sqlite_wal_bootstrap_stays_best_effort_when_config_dir_is_unresolvable() {
        let mut reported_warning = None;
        let result = bootstrap_terminal_workspace_database_wal_best_effort(
            Err(io::Error::other("no app config directory")),
            |warning| reported_warning = Some(warning.to_owned()),
        )
        .await;

        assert!(
            result.is_ok(),
            "an unresolvable config directory degrades to available journal mode, as before #129"
        );
        assert!(
            reported_warning
                .as_deref()
                .is_some_and(|warning| warning.contains("no app config directory")),
            "the degradation must be reported, not silent"
        );
    }

    #[tokio::test]
    async fn sqlite_wal_bootstrap_stays_best_effort_when_config_dir_cannot_be_created() {
        let root = SqliteTempRoot::new();
        let blocker = root.path().join("not-a-directory");
        fs::write(&blocker, b"file").expect("blocking file should be written");

        let mut reported_warning = None;
        let result = bootstrap_terminal_workspace_database_wal_best_effort(
            Ok(blocker.join("app-config")),
            |warning| reported_warning = Some(warning.to_owned()),
        )
        .await;

        assert!(
            result.is_ok(),
            "create_dir_all failure degrades, as before #129"
        );
        assert!(
            reported_warning
                .as_deref()
                .is_some_and(|warning| warning.contains("could not create app config directory")),
            "the degradation must be reported"
        );
    }

    #[tokio::test]
    async fn sqlite_wal_bootstrap_fails_startup_when_legacy_migration_fails() {
        let root = SqliteTempRoot::new();
        let legacy_path = legacy_database_path(root.path()).expect("legacy path should resolve");
        let terminal_workspace_path =
            terminal_workspace_database_path(root.path()).expect("database path should resolve");
        let terminal_workspace_wal =
            sqlite_database_sidecar_path(&terminal_workspace_path, "wal").expect("new wal path");
        fs::write(&legacy_path, b"legacy-main").expect("legacy database should be written");
        fs::write(
            sqlite_database_sidecar_path(&legacy_path, "wal").expect("legacy wal path"),
            b"legacy-wal",
        )
        .expect("legacy WAL sidecar should be written");
        fs::create_dir(&terminal_workspace_wal)
            .expect("directory should block sidecar copy at the destination path");

        let mut reported_warning = None;
        let result = bootstrap_terminal_workspace_database_wal_best_effort(
            Ok(root.path().to_path_buf()),
            |warning| reported_warning = Some(warning.to_owned()),
        )
        .await;

        assert!(
            result.is_err(),
            "legacy migration failures must abort before SQL preload can create an empty database"
        );
        assert!(
            !terminal_workspace_path.exists(),
            "new database guard must not be created when legacy migration fails"
        );
        assert!(
            reported_warning.is_none(),
            "legacy migration failure is fatal, not a degraded WAL warning"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sqlite_wal_bootstrap_is_best_effort_when_wal_is_unavailable() {
        use std::os::unix::fs::PermissionsExt;

        let root = SqliteTempRoot::new();
        let database_path =
            terminal_workspace_database_path(root.path()).expect("database path should resolve");
        let options = SqliteConnectOptions::new()
            .filename(&database_path)
            .create_if_missing(true);
        let connection = options
            .connect()
            .await
            .expect("default-mode database should be created");
        connection
            .close()
            .await
            .expect("default-mode connection should close cleanly");

        let mut permissions = fs::metadata(root.path())
            .expect("SQLite test root metadata should be readable")
            .permissions();
        permissions.set_mode(0o500);
        fs::set_permissions(root.path(), permissions)
            .expect("SQLite test root should become read-only");

        let permission_probe = root.path().join("permission-probe");
        if fs::File::create(&permission_probe).is_ok() {
            let _ = fs::remove_file(permission_probe);
            log::warn!(
                "Skipping WAL best-effort permission test; directory permissions are not enforced"
            );
            return;
        }

        let mut reported_warning = None;
        let result = bootstrap_terminal_workspace_database_wal_best_effort(
            Ok(root.path().to_path_buf()),
            |warning| reported_warning = Some(warning.to_owned()),
        )
        .await;

        assert!(result.is_ok(), "WAL failure must not abort app startup");
        let warning = reported_warning.expect("degraded WAL startup should report a warning");
        assert!(
            warning.contains(&database_path.display().to_string()),
            "warning should identify the database path: {warning}"
        );
        assert!(
            warning.contains("did not complete")
                && warning.contains("continuing with SQLite's available journal mode"),
            "warning must report degraded startup without claiming WAL success: {warning}"
        );
    }

    #[tokio::test]
    async fn sqlite_wal_supports_concurrent_writer_with_reader_snapshot() {
        let root = SqliteTempRoot::new();
        let database_path =
            terminal_workspace_database_path(root.path()).expect("database path should resolve");
        bootstrap_terminal_workspace_database_wal(&database_path)
            .await
            .expect("WAL bootstrap should succeed");

        let default_options = SqliteConnectOptions::new().filename(&database_path);
        let mut reader = default_options
            .clone()
            .connect()
            .await
            .expect("default reader connection should open");
        let observed_mode: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(&mut reader)
            .await
            .expect("default reader should report its journal mode");
        assert!(
            observed_mode.eq_ignore_ascii_case("wal"),
            "a new default connection should inherit WAL, observed {observed_mode:?}"
        );

        sqlx::query("CREATE TABLE wal_test (id INTEGER PRIMARY KEY, value TEXT NOT NULL)")
            .execute(&mut reader)
            .await
            .expect("test table should be created");
        sqlx::query("INSERT INTO wal_test (id, value) VALUES (1, 'initial')")
            .execute(&mut reader)
            .await
            .expect("test row should be inserted");

        let mut writer = default_options
            .connect()
            .await
            .expect("default writer connection should open");
        let mut read_transaction = reader.begin().await.expect("read transaction should begin");
        let initial: String = sqlx::query_scalar("SELECT value FROM wal_test WHERE id = 1")
            .fetch_one(&mut *read_transaction)
            .await
            .expect("initial snapshot should be readable");
        assert_eq!(initial, "initial");

        sqlx::query("UPDATE wal_test SET value = 'updated' WHERE id = 1")
            .execute(&mut writer)
            .await
            .expect("WAL writer should commit while the reader remains active");
        let snapshot: String = sqlx::query_scalar("SELECT value FROM wal_test WHERE id = 1")
            .fetch_one(&mut *read_transaction)
            .await
            .expect("reader snapshot should remain available");
        assert_eq!(snapshot, "initial");

        read_transaction
            .commit()
            .await
            .expect("read transaction should commit");
        let updated: String = sqlx::query_scalar("SELECT value FROM wal_test WHERE id = 1")
            .fetch_one(&mut reader)
            .await
            .expect("fresh read should see the committed update");
        assert_eq!(updated, "updated");

        writer.close().await.expect("writer should close cleanly");
        reader.close().await.expect("reader should close cleanly");
    }

    /// A writer that never accepts data — models a stalled remote / full SSH
    /// window whose peer has stopped reading.
    struct StalledWriter;
    impl std::io::Write for StalledWriter {
        fn write(&mut self, _buf: &[u8]) -> std::io::Result<usize> {
            Err(std::io::Error::new(
                std::io::ErrorKind::WouldBlock,
                "stalled",
            ))
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn write_all_with_deadline_gives_up_on_stalled_remote() {
        // The paste-against-stalled-remote case: the write must return an error
        // within the deadline rather than busy-wait forever and wedge the loop.
        let mut writer = StalledWriter;
        let start = Instant::now();
        let result =
            write_all_with_deadline(&mut writer, b"a large paste", Duration::from_millis(50));
        let elapsed = start.elapsed();
        assert!(result.is_err(), "a stalled write must return Err, not hang");
        assert!(
            elapsed >= Duration::from_millis(50),
            "must respect the deadline"
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "must not hang well past the deadline; took {elapsed:?}"
        );
    }

    #[test]
    fn write_all_with_deadline_writes_all_bytes_when_accepted() {
        // A writer that accepts everything completes without hitting the deadline.
        let mut buffer: Vec<u8> = Vec::new();
        write_all_with_deadline(&mut buffer, b"hello world", Duration::from_secs(1))
            .expect("an accepting writer should succeed");
        assert_eq!(buffer, b"hello world");
    }

    /// Accepts one byte per call, returning WouldBlock on alternate calls — a
    /// slow link that keeps making progress.
    struct SlowProgressWriter {
        accepted: Vec<u8>,
        block_next: bool,
    }
    impl std::io::Write for SlowProgressWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            if self.block_next {
                self.block_next = false;
                return Err(std::io::Error::new(std::io::ErrorKind::WouldBlock, "slow"));
            }
            self.block_next = true;
            self.accepted.push(buf[0]);
            Ok(1)
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn write_all_with_deadline_survives_slow_but_progressing_writes() {
        // Progress resets the idle timer, so a transfer whose TOTAL time far
        // exceeds the deadline still succeeds as long as no single stall does.
        // 20 bytes * (~10ms poll per blocked call) is well over the 50ms idle
        // deadline in total, but no individual stall reaches it.
        let input = b"twenty-byte payload!";
        assert!(input.len() as u128 * NATIVE_SESSION_POLL_INTERVAL_MS as u128 > 50);
        let mut writer = SlowProgressWriter {
            accepted: Vec::new(),
            block_next: false,
        };
        write_all_with_deadline(&mut writer, input, Duration::from_millis(50))
            .expect("a slow-but-progressing write must not be cut off");
        assert_eq!(writer.accepted, input);
    }

    use std::{
        env, process,
        time::{SystemTime, UNIX_EPOCH},
    };

    #[test]
    fn test_registry_survives_poisoned_lock() {
        let registry = NativeSessionRegistry::default();

        // Poison the shared registry mutex the way a real crash would: a
        // thread panics while holding the lock. join() returns Err (the
        // panic is contained to that thread, not the test process).
        let poisoner = {
            let sessions = registry.sessions.clone();
            thread::spawn(move || {
                let _guard = sessions.lock_recover();
                panic!("intentional poison for test_registry_survives_poisoned_lock");
            })
        };
        assert!(poisoner.join().is_err(), "poisoner thread should panic");
        assert!(
            registry.sessions.is_poisoned(),
            "registry mutex should be poisoned after the panic"
        );

        // A normal registry operation must still succeed via lock_recover
        // instead of cascading the panic — one bad session does not brick
        // the rest.
        assert!(
            get_native_session(&registry, "missing").is_none(),
            "registry read should recover from poisoning"
        );

        let (command_sender, _command_receiver) = channel(NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY);
        insert_native_session(
            &registry,
            "s1",
            NativeSessionHandle {
                command_sender,
                host: minimal_ssh_host(),
                state: Arc::new(Mutex::new(NativeSessionState::default())),
            },
        );
        assert!(
            get_native_session(&registry, "s1").is_some(),
            "registry write/read should still work after poisoning"
        );
    }

    #[test]
    fn test_connect_timeout_fails_fast_on_black_hole() {
        // 192.0.2.1 is in TEST-NET-1 (RFC 5737): guaranteed non-routable, so a
        // SYN is dropped and the connect must hit the deadline rather than hang
        // on the OS TCP timeout. (A network that replies with an ICMP
        // unreachable instead just makes it fail faster — still Err, still
        // bounded.)
        let start = Instant::now();
        let result = connect_tcp_with_timeout("192.0.2.1", 22, Duration::from_millis(300));
        let elapsed = start.elapsed();
        assert!(
            result.is_err(),
            "connect to a black-hole address must fail, got {result:?}"
        );
        assert!(
            elapsed < Duration::from_secs(5),
            "connect must resolve within the bounded deadline; took {elapsed:?}"
        );
    }

    #[test]
    fn test_connect_timeout_rejects_unresolvable_host() {
        let result =
            connect_tcp_with_timeout("no-such-host.invalid", 22, Duration::from_millis(300));
        assert!(result.is_err(), "an unresolvable host must return Err");
    }

    #[test]
    fn test_output_coalescing() {
        // Many small chunks that all arrive within one window must coalesce
        // into a single emitted message, not one emit per chunk.
        let mut c = OutputCoalescer::new(Duration::from_millis(12), 64 * 1024);
        let t0 = Instant::now();
        let mut flushes: Vec<String> = Vec::new();
        for i in 0..100 {
            if let Some(flushed) = c.push(format!("chunk{i};").as_bytes(), t0) {
                flushes.push(flushed);
            }
        }
        // Under the size threshold and within the window: nothing emitted yet.
        assert!(flushes.is_empty(), "no emit before window/size threshold");

        // Once the window elapses, the whole burst leaves as exactly one emit.
        if let Some(flushed) = c.poll_flush(t0 + Duration::from_millis(12)) {
            flushes.push(flushed);
        }
        assert_eq!(flushes.len(), 1, "100 chunks in one window => 1 emit");
        let expected: String = (0..100).map(|i| format!("chunk{i};")).collect();
        assert_eq!(flushes[0], expected);
    }

    #[test]
    fn test_output_no_loss_or_reorder() {
        // The concatenation of every flush (size-triggered plus the final
        // take) must equal the exact input byte sequence, in order.
        let mut c = OutputCoalescer::new(Duration::from_millis(12), 32);
        let t0 = Instant::now();
        let inputs = [
            "alpha", "-", "beta", "-", "gamma", "-", "delta", "-", "epsilon",
        ];
        let mut out = String::new();
        for chunk in inputs {
            if let Some(flushed) = c.push(chunk.as_bytes(), t0) {
                out.push_str(&flushed);
            }
        }
        if let Some(flushed) = c.finish() {
            out.push_str(&flushed);
        }
        assert_eq!(out, inputs.concat());
    }

    #[test]
    fn test_output_size_threshold_flushes_immediately() {
        // A single chunk (or run) crossing the size threshold flushes on push,
        // bounding memory for a producer that never pauses.
        let mut c = OutputCoalescer::new(Duration::from_millis(10_000), 8);
        let t0 = Instant::now();
        assert!(c.push(b"1234567", t0).is_none(), "7 bytes < threshold");
        assert_eq!(c.push(b"89", t0), Some("123456789".to_string()));
        // Buffer is empty again after the size flush.
        assert!(c.finish().is_none());
    }

    #[test]
    fn test_interactive_output_after_a_quiet_spell_leaves_at_once() {
        // A typed character is echoed as one small write after nothing else.
        // Holding it for the whole window is a delay the user feels on every key.
        let settle = Duration::from_millis(NATIVE_OUTPUT_QUIET_SETTLE_MS);
        let window = Duration::from_millis(NATIVE_OUTPUT_COALESCE_WINDOW_MS);
        let mut c = OutputCoalescer::interactive(64 * 1024);
        let mut now = Instant::now();
        for key in ["l", "s", " ", "-", "l"] {
            assert!(c.push(key.as_bytes(), now).is_none());
            assert_eq!(c.next_flush_in(now), Some(settle));
            assert_eq!(c.poll_flush(now + settle), Some(key.to_string()));
            assert_eq!(c.next_flush_in(now + settle), None);
            now += settle + window;
        }
    }

    #[test]
    fn test_interactive_output_that_keeps_coming_is_emitted_once_per_window() {
        // The short settle is for output that pauses. A producer that keeps
        // writing must stay at one emit per window.
        let mut c = OutputCoalescer::interactive(64 * 1024);
        let t0 = Instant::now();
        let mut emitted_at: Vec<u64> = Vec::new();
        for ms in 0..=120 {
            let now = t0 + Duration::from_millis(ms);
            let pushed = c.push(b"y\n", now);
            if pushed.or_else(|| c.poll_flush(now)).is_some() {
                emitted_at.push(ms);
            }
        }
        assert_eq!(emitted_at[0], NATIVE_OUTPUT_COALESCE_WINDOW_MS);
        for pair in emitted_at.windows(2) {
            assert!(
                pair[1] - pair[0] >= NATIVE_OUTPUT_COALESCE_WINDOW_MS,
                "emits closer than one window apart: {emitted_at:?}"
            );
        }
        assert!(
            emitted_at.len() >= 8,
            "output must not stall: {emitted_at:?}"
        );
    }

    #[test]
    fn test_interactive_screen_update_in_several_reads_is_one_emit() {
        // A redraw that arrives in reads a millisecond apart is drawn whole.
        let mut c = OutputCoalescer::interactive(64 * 1024);
        let t0 = Instant::now();
        for (ms, chunk) in [(0, "one "), (1, "two "), (2, "three "), (3, "four")] {
            let now = t0 + Duration::from_millis(ms);
            assert!(c.push(chunk.as_bytes(), now).is_none());
            assert!(c.poll_flush(now).is_none());
        }
        assert_eq!(
            c.poll_flush(t0 + Duration::from_millis(3 + NATIVE_OUTPUT_QUIET_SETTLE_MS)),
            Some("one two three four".to_string())
        );
    }

    #[test]
    fn test_output_no_flush_before_window() {
        let mut c = OutputCoalescer::new(Duration::from_millis(12), 64 * 1024);
        let t0 = Instant::now();
        c.push(b"hello", t0);
        assert!(
            c.poll_flush(t0 + Duration::from_millis(11)).is_none(),
            "before the window elapses, nothing flushes"
        );
        assert_eq!(
            c.poll_flush(t0 + Duration::from_millis(12)),
            Some("hello".to_string())
        );
    }

    /// #193: the readers MUST keep draining after their receiver is gone, and
    /// must stop only at EOF.
    ///
    /// This looks like a thread leak and is not. `with_native_ssh_control_session`
    /// deliberately leaves its ControlMaster child running and drops the receiver
    /// when it returns (native_transport.rs:1424); nothing else drains that PTY.
    /// A reader that exited on the first failed send let the buffer fill, blocked
    /// `ssh` on write, and hung every later operation multiplexed over that
    /// control socket — which is exactly how it presented: the localhost sshd
    /// fixture timed out after 30 minutes in CI while the whole suite passed
    /// locally in a second.
    #[test]
    fn test_readers_keep_draining_after_their_receiver_is_gone() {
        /// Yields a fixed number of chunks, then EOF, counting reads.
        struct CountingReader {
            remaining: usize,
            reads: std::sync::Arc<std::sync::atomic::AtomicUsize>,
        }

        impl std::io::Read for CountingReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if self.remaining == 0 {
                    return Ok(0);
                }
                self.remaining -= 1;
                buf[0] = b'x';
                Ok(1)
            }
        }

        for jump in [false, true] {
            let reads = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let (sender, receiver) = native_session_event_channel();
            // The receiver is gone before a single byte is read, so EVERY send
            // fails. The reader still has to consume all 8 chunks.
            drop(receiver);

            let reader = Box::new(CountingReader {
                remaining: 8,
                reads: reads.clone(),
            });
            if jump {
                let writer: Arc<Mutex<Box<dyn std::io::Write + Send>>> =
                    Arc::new(Mutex::new(Box::new(std::io::sink())));
                spawn_jump_session_reader(reader, writer, Vec::new(), sender);
            } else {
                spawn_local_session_reader(reader, sender);
            }

            // 8 chunks plus the read that returns EOF.
            let deadline = Instant::now() + Duration::from_secs(5);
            while reads.load(std::sync::atomic::Ordering::SeqCst) < 9 && Instant::now() < deadline {
                thread::yield_now();
            }
            assert_eq!(
                reads.load(std::sync::atomic::Ordering::SeqCst),
                9,
                "reader (jump={jump}) must drain to EOF even with no receiver"
            );
        }
    }

    #[test]
    fn test_session_event_channel_backpressures_instead_of_queueing() {
        // #193: the queue must stop accepting at its bound rather than growing.
        let (sender, receiver) = native_session_event_channel();
        for index in 0..NATIVE_SESSION_EVENT_CHANNEL_CAPACITY {
            sender
                .try_send(JumpSessionEvent::Output(vec![index as u8; 4096]))
                .expect("the queue accepts up to its capacity");
        }

        assert!(
            matches!(
                sender.try_send(JumpSessionEvent::Output(vec![0xff; 4096])),
                Err(std::sync::mpsc::TrySendError::Full(_))
            ),
            "past capacity the queue must refuse, not grow"
        );

        // And nothing was dropped or reordered on the way in.
        for index in 0..NATIVE_SESSION_EVENT_CHANNEL_CAPACITY {
            // Deliberately not asserting via Debug: JumpSessionEvent carries raw
            // terminal bytes, and deriving Debug on it would put a typed
            // password one stray log line away from disk.
            match receiver.recv().expect("queued event") {
                JumpSessionEvent::Output(bytes) => {
                    assert_eq!(bytes.len(), 4096);
                    assert_eq!(bytes[0], index as u8, "events must arrive in order");
                }
                _ => panic!("expected an Output event"),
            }
        }
    }

    #[test]
    fn test_a_blocked_send_completes_once_the_loop_drains() {
        // Backpressure has to be a pause, not a loss: the blocked send must
        // deliver its event as soon as space appears.
        let (sender, receiver) = native_session_event_channel();
        for _ in 0..NATIVE_SESSION_EVENT_CHANNEL_CAPACITY {
            sender.try_send(JumpSessionEvent::Eof).expect("fill");
        }

        let blocked = thread::spawn(move || {
            sender.send(JumpSessionEvent::Output(b"after-the-block".to_vec()))
        });

        // Draining one slot is what releases it.
        let mut seen = Vec::new();
        for _ in 0..=NATIVE_SESSION_EVENT_CHANNEL_CAPACITY {
            seen.push(receiver.recv().expect("event"));
        }

        blocked
            .join()
            .expect("thread")
            .expect("the blocked send delivers");
        match seen.last().expect("last event") {
            JumpSessionEvent::Output(bytes) => assert_eq!(bytes, b"after-the-block"),
            _ => panic!("the blocked event must arrive last and intact"),
        }
    }

    #[test]
    fn test_output_three_byte_scalar_survives_a_split() {
        // The actual bug: a 3-byte character straddling a read boundary used to
        // become two replacement characters, permanently. Feeding it one byte
        // per flush is the worst case.
        let mut c = OutputCoalescer::new(Duration::from_millis(12), 64 * 1024);
        let euro = "€".as_bytes();
        assert_eq!(euro.len(), 3);
        let mut t = Instant::now();
        let mut out = String::new();

        for byte in euro {
            c.push(&[*byte], t);
            t += Duration::from_millis(12);
            if let Some(flushed) = c.poll_flush(t) {
                out.push_str(&flushed);
            }
        }

        assert_eq!(
            out, "€",
            "a split scalar must survive intact, not become U+FFFD"
        );
    }

    #[test]
    fn test_output_four_byte_scalar_survives_three_boundaries() {
        // A 4-byte scalar can straddle more than one boundary, so holding back
        // has to survive being asked twice in a row.
        let mut c = OutputCoalescer::new(Duration::from_millis(12), 64 * 1024);
        let emoji = "🦀".as_bytes();
        assert_eq!(emoji.len(), 4);
        let mut t = Instant::now();
        let mut out = String::new();

        for byte in emoji {
            c.push(&[*byte], t);
            t += Duration::from_millis(12);
            if let Some(flushed) = c.poll_flush(t) {
                out.push_str(&flushed);
            }
        }

        assert_eq!(out, "🦀");
    }

    #[test]
    fn test_output_invalid_bytes_do_not_stall_the_stream() {
        // Genuinely malformed input must not be mistaken for "incomplete" and
        // held: that would let a bad stream freeze the terminal.
        let mut c = OutputCoalescer::new(Duration::from_millis(12), 64 * 1024);
        let t0 = Instant::now();

        c.push(&[0xff], t0);
        let first = c
            .poll_flush(t0 + Duration::from_millis(12))
            .expect("an invalid byte flushes immediately rather than being held");
        assert_eq!(first, "\u{FFFD}");

        c.push(b"ok", t0 + Duration::from_millis(12));
        assert_eq!(
            c.poll_flush(t0 + Duration::from_millis(24)),
            Some("ok".to_string()),
            "the stream keeps working after invalid input"
        );
    }

    #[test]
    fn test_output_finish_does_not_drop_a_truncated_tail() {
        // At close there is no next chunk, so a held-back fragment has to be
        // surfaced rather than silently discarded.
        let mut c = OutputCoalescer::new(Duration::from_millis(12), 64 * 1024);
        let t0 = Instant::now();

        // First two bytes of a 3-byte scalar, then the session ends.
        c.push(&"€".as_bytes()[..2], t0);
        assert_eq!(
            c.poll_flush(t0 + Duration::from_millis(12)),
            None,
            "an incomplete scalar alone emits nothing yet"
        );
        assert_eq!(c.finish(), Some("\u{FFFD}".to_string()));
        assert_eq!(c.finish(), None, "finishing twice is harmless");
    }

    #[test]
    fn test_output_size_threshold_counts_source_bytes() {
        // max_bytes is a byte budget, not a character count.
        let mut c = OutputCoalescer::new(Duration::from_millis(10_000), 6);
        let t0 = Instant::now();

        assert!(c.push("€".as_bytes(), t0).is_none(), "3 bytes < 6");
        assert_eq!(c.push("€".as_bytes(), t0), Some("€€".to_string()));
    }

    #[test]
    fn test_prompt_window_trimming_survives_multibyte_output() {
        // Regression for the panic this ticket uncovered: the window used to be
        // a String trimmed by a byte count, and String::drain asserts the range
        // lands on a character boundary. CJK is 3 bytes wide and the window is
        // 512, so the very first overflow lands mid-character and killed the
        // reader thread.
        let mut prompt_window: Vec<u8> = Vec::new();
        prompt_window.extend_from_slice("日本語の出力".repeat(40).as_bytes());
        assert!(prompt_window.len() > NATIVE_SESSION_PROMPT_WINDOW_SIZE);

        // The exact maintenance spawn_jump_session_reader performs.
        let excess = prompt_window.len() - NATIVE_SESSION_PROMPT_WINDOW_SIZE;
        prompt_window.drain(0..excess);
        assert_eq!(prompt_window.len(), NATIVE_SESSION_PROMPT_WINDOW_SIZE);

        // And a prompt arriving after that trim is still detected, even though
        // the window now starts mid-character.
        prompt_window.extend_from_slice(b"user@host's password:");
        assert_eq!(
            detect_prompt_kind(&prompt_window),
            Some(PromptResponseKind::Password)
        );
    }

    #[test]
    fn test_prompt_detected_when_split_across_reads() {
        // The prompt window exists because a prompt can straddle two reads.
        let mut prompt_window: Vec<u8> = Vec::new();
        prompt_window.extend_from_slice(b"user@host's pass");
        assert_eq!(detect_prompt_kind(&prompt_window), None);
        prompt_window.extend_from_slice(b"word:");
        assert_eq!(
            detect_prompt_kind(&prompt_window),
            Some(PromptResponseKind::Password)
        );
    }

    /// #205: the renderer -> loop input channel is bounded, so a session whose
    /// write path has stalled cannot let the renderer queue keystrokes without
    /// limit. Past capacity the send is REFUSED rather than dropped — silently
    /// discarding a keystroke is the one outcome the ticket forbids.
    #[tokio::test]
    async fn input_channel_refuses_rather_than_growing_without_limit() {
        let (sender, mut receiver) =
            channel::<NativeSessionCommand>(NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY);

        for index in 0..NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY {
            sender
                .try_send(NativeSessionCommand::Input(format!("keystroke-{index}")))
                .expect("the queue accepts up to its capacity");
        }

        let overflow = sender
            .try_send(NativeSessionCommand::Input("one too many".to_string()))
            .expect_err("past capacity the queue must refuse, not grow");
        assert!(matches!(overflow, TrySendError::Full(_)));

        // Nothing already accepted was lost, and order is preserved.
        for index in 0..NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY {
            match receiver.recv().await.expect("queued input") {
                NativeSessionCommand::Input(data) => {
                    assert_eq!(data, format!("keystroke-{index}"));
                }
                _ => panic!("expected an Input command"),
            }
        }

        // And draining frees capacity again, so a stall that clears resumes.
        sender
            .try_send(NativeSessionCommand::Input("after drain".to_string()))
            .expect("capacity returns once the loop drains");
    }

    /// #205: Close is fire-and-forget and stays that way on a bounded channel.
    ///
    /// It is a promptness optimisation, not the shutdown guarantee. Dropping
    /// the sender disconnects the channel, and every session loop already
    /// treats a disconnected receiver as close — so a Close that cannot be
    /// queued still terminates the session.
    #[tokio::test]
    async fn a_dropped_sender_still_closes_a_session_whose_queue_is_full() {
        let (sender, mut receiver) =
            channel::<NativeSessionCommand>(NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY);
        for _ in 0..NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY {
            sender
                .try_send(NativeSessionCommand::Input("filler".to_string()))
                .expect("fill");
        }

        // The registry has already removed the handle at this point, so the
        // Close that cannot fit is discarded exactly as production discards it.
        assert!(matches!(
            sender.try_send(NativeSessionCommand::Close),
            Err(TrySendError::Full(_))
        ));
        drop(sender);

        // Drain what was queued, then observe the disconnect the loops act on.
        for _ in 0..NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY {
            receiver.recv().await.expect("queued filler");
        }
        assert!(
            receiver.recv().await.is_none(),
            "a dropped sender must surface as disconnect, which is what closes the loop"
        );
    }

    #[test]
    fn test_registry_insert_remove_leaves_no_orphan() {
        // create_backend_session now inserts the handle BEFORE spawning the loop
        // and removes it if a direct-SSH connect fails. Both that failure path
        // and every loop's remove-on-exit rely on the registry ending empty with
        // no orphaned handle, and on a racing double-remove being a harmless
        // no-op. This pins that invariant.
        let registry = NativeSessionRegistry::default();
        let (command_sender, _command_receiver) = channel(NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY);
        insert_native_session(
            &registry,
            "s1",
            NativeSessionHandle {
                command_sender,
                host: minimal_ssh_host(),
                state: Arc::new(Mutex::new(NativeSessionState::default())),
            },
        );
        assert!(get_native_session(&registry, "s1").is_some());

        assert!(
            remove_native_session(&registry, "s1").is_some(),
            "the inserted handle should be removed"
        );
        assert!(
            get_native_session(&registry, "s1").is_none(),
            "no orphan should remain after remove"
        );
        // A second remove (a fast loop exit racing the failure cleanup) is safe.
        assert!(remove_native_session(&registry, "s1").is_none());
    }

    /// Counts kills, so a test can see whether a forward was closed.
    #[derive(Clone, Debug)]
    struct CountingKiller(Arc<std::sync::atomic::AtomicUsize>);

    impl ChildKiller for CountingKiller {
        fn kill(&mut self) -> io::Result<()> {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
        fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
            Box::new(self.clone())
        }
    }

    fn register_test_forward(
        forwards: &NativeForwardRegistry,
        session_id: &str,
        forward_id: &str,
    ) -> Arc<std::sync::atomic::AtomicUsize> {
        let kills = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        insert_native_forward(
            forwards,
            forward_id,
            NativeForwardHandle {
                killer: Arc::new(Mutex::new(Box::new(CountingKiller(kills.clone())))),
                record: PortForwardRecord {
                    created_at: String::new(),
                    direction: "local".to_string(),
                    id: forward_id.to_string(),
                    local_host: "127.0.0.1".to_string(),
                    local_port: 15432,
                    remote_host: "127.0.0.1".to_string(),
                    remote_port: 5432,
                    session_id: session_id.to_string(),
                },
            },
        );
        kills
    }

    #[test]
    fn a_forward_whose_session_closed_while_it_started_is_closed() {
        // The forward registers after its session's cleanup already ran: it
        // must close itself rather than outlive the session.
        let sessions = NativeSessionRegistry::default();
        let forwards = NativeForwardRegistry::default();
        let kills = register_test_forward(&forwards, "gone", "f1");

        assert!(discard_forward_if_session_closed(
            &sessions, &forwards, "gone", "f1"
        ));
        assert_eq!(kills.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(list_native_forwards(&forwards, "gone").is_empty());
    }

    #[test]
    fn a_forward_whose_session_is_open_is_kept() {
        let sessions = NativeSessionRegistry::default();
        let (command_sender, _command_receiver) = channel(NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY);
        insert_native_session(
            &sessions,
            "live",
            NativeSessionHandle {
                command_sender,
                host: minimal_ssh_host(),
                state: Arc::new(Mutex::new(NativeSessionState::default())),
            },
        );
        let forwards = NativeForwardRegistry::default();
        let kills = register_test_forward(&forwards, "live", "f2");

        assert!(!discard_forward_if_session_closed(
            &sessions, &forwards, "live", "f2"
        ));
        assert_eq!(kills.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(list_native_forwards(&forwards, "live").len(), 1);
    }

    #[test]
    fn drain_native_sessions_for_app_exit_waits_for_sessions_that_close() {
        let registry = NativeSessionRegistry::default();
        let mut receivers = Vec::new();
        for session_id in ["s1", "s2"] {
            let (command_sender, command_receiver) =
                channel(NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY);
            receivers.push(command_receiver);
            insert_native_session(
                &registry,
                session_id,
                NativeSessionHandle {
                    command_sender,
                    host: minimal_ssh_host(),
                    state: Arc::new(Mutex::new(NativeSessionState::default())),
                },
            );
        }

        let poll_interval = Duration::from_millis(NATIVE_SESSION_POLL_INTERVAL_MS);
        let mut sessions_to_close = ["s1", "s2"].into_iter();
        let mut sleep_calls = Vec::new();

        assert!(
            drain_native_sessions_for_app_exit_with_sleep(&registry, Duration::MAX, |duration| {
                sleep_calls.push(duration);
                let session_id = sessions_to_close
                    .next()
                    .expect("each sleep should advance one session close");
                assert!(remove_native_session(&registry, session_id).is_some());
            },),
            "the drain should complete once every session removes itself"
        );
        assert_eq!(sleep_calls, vec![poll_interval, poll_interval]);
        assert!(sessions_to_close.next().is_none());
        assert_eq!(live_native_session_count(&registry), 0);

        for mut receiver in receivers {
            assert!(matches!(
                receiver.try_recv(),
                Ok(NativeSessionCommand::Close)
            ));
        }
    }

    #[test]
    fn drain_native_sessions_for_app_exit_times_out_when_sessions_stay_live() {
        let registry = NativeSessionRegistry::default();
        let (command_sender, mut receiver) = channel(NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY);
        insert_native_session(
            &registry,
            "stuck",
            NativeSessionHandle {
                command_sender,
                host: minimal_ssh_host(),
                state: Arc::new(Mutex::new(NativeSessionState::default())),
            },
        );

        let mut sleep_calls = 0;
        assert!(
            !drain_native_sessions_for_app_exit_with_sleep(&registry, Duration::ZERO, |_| {
                sleep_calls += 1
            },),
            "the drain must give up once the bounded deadline expires"
        );
        assert_eq!(sleep_calls, 0, "the drain must not sleep past its deadline");
        assert!(matches!(
            receiver.try_recv(),
            Ok(NativeSessionCommand::Close)
        ));
        assert_eq!(
            live_native_session_count(&registry),
            1,
            "the registry stays live when the session never closes"
        );
    }

    fn build_test_host_chain() -> BackendHostConnection {
        BackendHostConnection {
            agent_forwarding: true,
            auth_method: "password".to_string(),
            environment: Some(HashMap::from([(
                "APP_ENV".to_string(),
                "production".to_string(),
            )])),
            host_key_policy: None,
            hostname: "target.internal".to_string(),
            jump_host: Some(Box::new(BackendHostConnection {
                agent_forwarding: false,
                auth_method: "privateKey".to_string(),
                environment: None,
                host_key_policy: None,
                hostname: "jump.internal".to_string(),
                jump_host: None,
                known_host_algorithm: Some("ssh-ed25519".to_string()),
                known_host_public_key: Some("AAAATESTJUMP".to_string()),
                password: "".to_string(),
                passphrase: "jump-passphrase".to_string(),
                port: 2222,
                private_key_path: "~/.ssh/jump".to_string(),
                protocol: "ssh".to_string(),
                sandbox_conversation: None,
                sftp_root: None,
                username: "jump".to_string(),
            })),
            known_host_algorithm: Some("ssh-ed25519".to_string()),
            known_host_public_key: Some("AAAATESTTARGET".to_string()),
            password: "target-password".to_string(),
            passphrase: "".to_string(),
            port: 2223,
            private_key_path: "".to_string(),
            protocol: "ssh".to_string(),
            sandbox_conversation: None,
            sftp_root: None,
            username: "deploy".to_string(),
        }
    }

    fn minimal_ssh_host() -> BackendHostConnection {
        BackendHostConnection {
            agent_forwarding: false,
            auth_method: "password".to_string(),
            environment: None,
            host_key_policy: None,
            hostname: "host.internal".to_string(),
            jump_host: None,
            known_host_algorithm: Some("ssh-ed25519".to_string()),
            known_host_public_key: Some("AAAATEST".to_string()),
            password: "pw".to_string(),
            passphrase: "".to_string(),
            port: 22,
            private_key_path: "".to_string(),
            protocol: "ssh".to_string(),
            sandbox_conversation: None,
            sftp_root: None,
            username: "deploy".to_string(),
        }
    }

    fn host_key_test_store() -> (SqliteTempRoot, NativeHostKeyStore) {
        let root = SqliteTempRoot::new();
        let store = NativeHostKeyStore::new(root.path()).expect("host key store");
        (root, store)
    }

    fn pinned_contents(store: &NativeHostKeyStore) -> String {
        fs::read_to_string(store.path()).unwrap_or_default()
    }

    #[test]
    fn a_dsa_host_key_is_refused_and_never_pinned_on_first_use() {
        let (_root, store) = host_key_test_store();
        let mut host = minimal_ssh_host();
        host.known_host_public_key = None;
        host.known_host_algorithm = None;
        host.host_key_policy = Some("allowUnknown".to_string());

        let error = decide_native_host_key(&host, &store, "ssh-dss", "AAAADSAKEY")
            .expect_err("a DSA key must be refused");
        assert!(
            error.message.contains("too weak to trust"),
            "{}",
            error.message
        );
        assert_ne!(error.code, IpcErrorCode::HostKeyMismatch);
        assert!(pinned_contents(&store).is_empty(), "nothing may be pinned");

        decide_native_host_key(&host, &store, "ssh-ed25519", "AAAAEDKEY")
            .expect("an ed25519 key is still pinned on first use");
        assert!(pinned_contents(&store).contains("AAAAEDKEY"));
    }

    #[test]
    fn the_known_kind_of_host_key_is_asked_for_first() {
        let usual = vec![
            "ssh-ed25519-cert-v01@openssh.com",
            "rsa-sha2-512-cert-v01@openssh.com",
            "ssh-ed25519",
            "ecdsa-sha2-nistp256",
            "rsa-sha2-512",
            "ssh-rsa",
            "ssh-dss",
        ];
        for known in ["ssh-rsa", "rsa-sha2-256"] {
            assert_eq!(
                order_host_key_names(usual.clone(), Some(known)),
                [
                    "rsa-sha2-512",
                    "ssh-rsa",
                    "rsa-sha2-512-cert-v01@openssh.com",
                    "ssh-ed25519-cert-v01@openssh.com",
                    "ssh-ed25519",
                    "ecdsa-sha2-nistp256",
                    "ssh-dss",
                ],
                "{known}"
            );
        }
        // Nothing is asked for first when it is not known or is refused anyway.
        for known in [None, Some("unknown"), Some("ssh-dss")] {
            assert_eq!(order_host_key_names(usual.clone(), known), usual);
        }
    }

    #[test]
    fn a_host_key_of_an_unknown_type_is_refused_and_never_pinned() {
        let (_root, store) = host_key_test_store();
        let mut host = minimal_ssh_host();
        host.host_key_policy = Some("allowUnknown".to_string());
        for approved in [None, Some("AAAANEWTYPE".to_string())] {
            host.known_host_algorithm = approved.as_ref().map(|_| "unknown".to_string());
            host.known_host_public_key = approved;
            let error = decide_native_host_key(&host, &store, "unknown", "AAAANEWTYPE")
                .expect_err("an unknown type is refused");
            assert!(
                error.message.contains("does not support"),
                "{}",
                error.message
            );
        }
        assert!(pinned_contents(&store).is_empty(), "nothing may be pinned");
    }

    // #489: the precedence between an approved key and the pin store, as
    // documented in docs/architecture.md.

    fn pinned_host(store: &NativeHostKeyStore, key: &str) -> BackendHostConnection {
        let mut host = minimal_ssh_host();
        host.known_host_public_key = None;
        host.known_host_algorithm = None;
        host.host_key_policy = Some("allowUnknown".to_string());
        store
            .verify_or_pin(&known_hosts_host_pattern(&host), "ssh-ed25519", key)
            .expect("seed a pin");
        host
    }

    #[test]
    fn an_approved_key_wins_over_a_different_pin_and_leaves_the_pin_alone() {
        let (_root, store) = host_key_test_store();
        let mut host = pinned_host(&store, "AAAAOLDPIN");
        let before = pinned_contents(&store);

        host.known_host_algorithm = Some("ssh-ed25519".to_string());
        host.known_host_public_key = Some("AAAAAPPROVED".to_string());
        decide_native_host_key(&host, &store, "ssh-ed25519", "AAAAAPPROVED")
            .expect("the approved key decides, not the stale pin");
        assert_eq!(
            pinned_contents(&store),
            before,
            "the pin store is not touched"
        );
    }

    #[test]
    fn a_key_other_than_the_approved_one_fails_even_if_it_matches_the_pin() {
        let (_root, store) = host_key_test_store();
        let mut host = pinned_host(&store, "AAAAPINNED");
        host.known_host_algorithm = Some("ssh-ed25519".to_string());
        host.known_host_public_key = Some("AAAAAPPROVED".to_string());

        let error = decide_native_host_key(&host, &store, "ssh-ed25519", "AAAAPINNED")
            .expect_err("no fallback to the pin once a key is approved");
        assert_eq!(error.code, IpcErrorCode::HostKeyMismatch);
    }

    #[test]
    fn with_no_approved_key_the_pin_decides() {
        let (_root, store) = host_key_test_store();
        let host = pinned_host(&store, "AAAAPINNED");

        decide_native_host_key(&host, &store, "ssh-ed25519", "AAAAPINNED")
            .expect("the pinned key connects");
        let error = decide_native_host_key(&host, &store, "ssh-ed25519", "AAAACHANGED")
            .expect_err("a changed key fails against the pin");
        assert_eq!(error.code, IpcErrorCode::HostKeyMismatch);
    }

    #[test]
    fn a_list_that_revokes_a_key_leaves_approved_hosts_alone() {
        let (_root, store) = host_key_test_store();
        let mut host = pinned_host(&store, "AAAAPINNED");
        let mut list = pinned_contents(&store);
        list.push_str("@revoked * ssh-ed25519 AAAAOTHER\n");
        fs::write(store.path(), list).expect("revoke a key");

        let error = decide_native_host_key(&host, &store, "ssh-ed25519", "AAAAPINNED")
            .expect_err("a list that revokes keys is not used");
        assert!(error.message.contains("revokes a key"), "{}", error.message);

        host.known_host_algorithm = Some("ssh-ed25519".to_string());
        host.known_host_public_key = Some("AAAAPINNED".to_string());
        decide_native_host_key(&host, &store, "ssh-ed25519", "AAAAPINNED")
            .expect("an approved key decides");
    }

    #[test]
    fn re_approving_a_rebuilt_host_recovers_from_a_stale_pin() {
        let (_root, store) = host_key_test_store();
        let mut host = pinned_host(&store, "AAAAOLDKEY");
        // The host was rebuilt: unapproved, the new key is refused by the pin.
        assert!(decide_native_host_key(&host, &store, "ssh-ed25519", "AAAANEWKEY").is_err());

        // The user re-scans and approves the new key.
        host.known_host_algorithm = Some("ssh-ed25519".to_string());
        host.known_host_public_key = Some("AAAANEWKEY".to_string());
        decide_native_host_key(&host, &store, "ssh-ed25519", "AAAANEWKEY")
            .expect("re-approval is enough to recover");
    }

    #[test]
    fn require_trusted_with_no_approved_key_is_refused_without_consulting_the_pin() {
        let (_root, store) = host_key_test_store();
        let mut host = pinned_host(&store, "AAAAPINNED");
        host.host_key_policy = Some("requireTrusted".to_string());
        assert!(decide_native_host_key(&host, &store, "ssh-ed25519", "AAAAPINNED").is_err());
    }

    #[test]
    fn a_dsa_host_key_is_refused_even_when_the_user_approved_it() {
        let (_root, store) = host_key_test_store();
        let mut host = minimal_ssh_host();
        host.known_host_algorithm = Some("ssh-dss".to_string());
        host.known_host_public_key = Some("AAAADSAKEY".to_string());

        let error = decide_native_host_key(&host, &store, "ssh-dss", "AAAADSAKEY")
            .expect_err("an approved DSA key must still be refused");
        assert!(
            error.message.contains("too weak to trust"),
            "{}",
            error.message
        );

        host.known_host_public_key = Some("AAAAEDKEY".to_string());
        decide_native_host_key(&host, &store, "ssh-ed25519", "AAAAEDKEY")
            .expect("an approved ed25519 key still passes");
    }

    #[test]
    fn a_dsa_host_key_already_pinned_is_refused_and_the_store_is_unchanged() {
        let (_root, store) = host_key_test_store();
        let mut host = minimal_ssh_host();
        host.known_host_public_key = None;
        host.known_host_algorithm = None;
        host.host_key_policy = Some("allowUnknown".to_string());
        // A pin written before this change, when DSA was still accepted.
        let pattern = known_hosts_host_pattern(&host);
        store
            .verify_or_pin(&pattern, "ssh-dss", "AAAADSAKEY")
            .expect("seed an old DSA pin");
        let before = pinned_contents(&store);

        let error = decide_native_host_key(&host, &store, "ssh-dss", "AAAADSAKEY")
            .expect_err("a matching DSA pin must not let the key through");
        assert!(
            error.message.contains("too weak to trust"),
            "{}",
            error.message
        );
        assert_eq!(pinned_contents(&store), before);
    }

    #[test]
    fn rsa_and_ecdsa_host_keys_are_still_accepted() {
        for algorithm in ["ssh-rsa", "ecdsa-sha2-nistp256", "ssh-ed25519"] {
            let (_root, store) = host_key_test_store();
            let mut host = minimal_ssh_host();
            host.known_host_algorithm = Some(algorithm.to_string());
            host.known_host_public_key = Some("AAAAKEY".to_string());
            decide_native_host_key(&host, &store, algorithm, "AAAAKEY")
                .unwrap_or_else(|error| panic!("{algorithm} must pass: {}", error.message));
        }
    }

    #[test]
    fn copy_key_to_host_refuses_untrusted_host_before_connect() {
        // A requireTrusted host (the default policy) with no pinned key must be
        // refused by the top-of-function validate_ssh_host gate BEFORE any TCP
        // connect or authentication, so the auth password never
        // reaches an unverified server. No network or key file is touched.
        let mut host = minimal_ssh_host();
        host.host_key_policy = None; // default => requireTrusted
        host.known_host_public_key = None; // no pinned key
        let request = CopyKeyToHostRequest {
            private_key_path: "~/.ssh/id_ed25519".to_string(),
            host,
        };
        let response = copy_key_to_host_blocking(&request, &throwaway_host_key_store("refusal"));
        assert_eq!(
            response.failure,
            Some(CopyKeyToHostFailure::RemoteCommandFailed {
                hostname: "host.internal".to_string(),
                command: RemoteCommandFailure::SshFailed {
                    stage: SshFailureStage::Configuration,
                },
            })
        );
    }

    #[test]
    fn copy_key_to_host_refuses_control_char_hostname() {
        // The same gate also blocks ssh_config injection via a newline in the
        // hostname before any connect.
        let mut host = minimal_ssh_host();
        host.hostname = "evil.com\n  ProxyCommand sh -c 'id'".to_string();
        let request = CopyKeyToHostRequest {
            private_key_path: "~/.ssh/id_ed25519".to_string(),
            host,
        };
        let response = copy_key_to_host_blocking(&request, &throwaway_host_key_store("refusal"));
        assert_eq!(
            response.failure,
            Some(CopyKeyToHostFailure::RemoteCommandFailed {
                hostname: "evil.com\n  ProxyCommand sh -c 'id'".to_string(),
                command: RemoteCommandFailure::SshFailed {
                    stage: SshFailureStage::Configuration,
                },
            })
        );
    }

    #[test]
    fn copy_key_to_host_path_rejection_is_typed_and_keeps_home_private() {
        let private_key_path = "~/../terminal-workspace-validator-probe/caller";
        let request = CopyKeyToHostRequest {
            private_key_path: private_key_path.to_string(),
            host: minimal_ssh_host(),
        };
        let response =
            copy_key_to_host_blocking(&request, &throwaway_host_key_store("path-refusal"));

        assert_eq!(
            response.failure,
            Some(CopyKeyToHostFailure::PublicKeyUnreadable {
                public_key_path: format!("{private_key_path}.pub"),
            })
        );
        let serialized = serde_json::to_string(&response).expect("response must serialize");
        assert!(serialized.contains("~/../terminal-workspace-validator-probe/caller.pub"));
        if let Some(home) = env::var_os("HOME") {
            assert!(
                !serialized.contains(&home.to_string_lossy().into_owned()),
                "the expanded HOME path must stay backend-only"
            );
        }
    }

    #[tokio::test]
    async fn copy_key_to_host_join_panic_is_a_typed_worker_failure() {
        let panic_probe = "COPY_KEY_JOIN_PANIC_PROBE";
        let result = tauri::async_runtime::spawn_blocking(move || -> CopyKeyToHostResponse {
            panic!("{panic_probe}");
        })
        .await;
        let response = copy_key_to_host_join_response("build.example", result);

        assert_eq!(
            response.failure,
            Some(CopyKeyToHostFailure::RemoteCommandFailed {
                hostname: "build.example".to_string(),
                command: RemoteCommandFailure::WorkerFailed,
            })
        );
        let serialized = serde_json::to_string(&response).expect("response must serialize");
        assert!(!serialized.contains(panic_probe));
    }

    #[test]
    fn validate_ssh_host_rejects_control_chars_blocking_config_injection() {
        // A newline in hostname/username would inject OpenSSH directives
        // (ProxyCommand/LocalCommand → local RCE) into the generated ssh_config.
        let mut host = minimal_ssh_host();
        host.hostname = "evil.com\n  ProxyCommand sh -c 'id'".to_string();
        assert!(validate_ssh_host(&host).is_err());

        let mut host = minimal_ssh_host();
        host.username = "deploy\n  LocalCommand id".to_string();
        assert!(validate_ssh_host(&host).is_err());

        // A clean host still validates.
        assert!(validate_ssh_host(&minimal_ssh_host()).is_ok());
    }

    #[test]
    fn validate_mosh_host_requires_trusted_key_by_default() {
        let mut host = minimal_ssh_host();
        host.protocol = "mosh".to_string();

        // requireTrusted (default) + no pinned key → rejected (no accept-new TOFU).
        host.known_host_public_key = None;
        host.known_host_algorithm = None;
        assert!(validate_mosh_host(&host).is_err());

        // With a pinned key → ok.
        host.known_host_public_key = Some("AAAATEST".to_string());
        host.known_host_algorithm = Some("ssh-ed25519".to_string());
        assert!(validate_mosh_host(&host).is_ok());

        // Explicit allowUnknown opts the host out → ok without a key.
        host.known_host_public_key = None;
        host.known_host_algorithm = None;
        host.host_key_policy = Some("allowUnknown".to_string());
        assert!(validate_mosh_host(&host).is_ok());
    }

    #[test]
    fn remote_launchers_refuse_saved_local_process_environment() {
        for protocol in ["mosh", "telnet", "serial"] {
            for key in [
                "PERL5OPT",
                "PATH",
                "DYLD_INSERT_LIBRARIES",
                "SSH_AUTH_SOCK",
                "LANG",
            ] {
                let mut host = minimal_ssh_host();
                host.protocol = protocol.to_string();
                host.environment = Some(HashMap::from([(key.to_string(), "fixture".to_string())]));
                let error = match build_external_command_session_spec(&host, "environment-fixture")
                {
                    Ok(_) => panic!("saved environment reached a local launcher"),
                    Err(error) => error,
                };
                assert!(error.contains("Session environment is supported only"));
            }
        }
    }

    #[test]
    fn local_shell_advertises_the_terminal_panes_capabilities() {
        let mut host = minimal_ssh_host();
        host.protocol = "localShell".to_string();
        let spec = build_external_command_session_spec(&host, "local-terminal-fixture")
            .expect("local shell spec should build");

        assert_eq!(
            spec.command.get_env("TERM"),
            Some(std::ffi::OsStr::new("xterm-256color"))
        );
        assert_eq!(
            spec.command.get_env("COLORTERM"),
            Some(std::ffi::OsStr::new("truecolor"))
        );
    }

    #[test]
    fn local_shell_keeps_explicit_session_environment() {
        let mut host = minimal_ssh_host();
        host.protocol = "localShell".to_string();
        host.environment = Some(HashMap::from([
            ("TRUST_BOUNDARY_FIXTURE".to_string(), "retained".to_string()),
            ("TERM".to_string(), "vt100".to_string()),
        ]));
        let spec = build_external_command_session_spec(&host, "local-environment-fixture")
            .expect("local shell supports explicit environment");
        assert_eq!(
            spec.command.get_env("TRUST_BOUNDARY_FIXTURE"),
            Some(std::ffi::OsStr::new("retained"))
        );
        assert_eq!(
            spec.command.get_env("TERM"),
            Some(std::ffi::OsStr::new("vt100"))
        );
    }

    #[test]
    fn mosh_rejects_login_names_that_become_program_options() {
        let mut host = minimal_ssh_host();
        host.protocol = "mosh".to_string();
        host.host_key_policy = Some("allowUnknown".to_string());
        for username in ["--local", "--client=/tmp/fixture", "-oProxyCommand=fixture"] {
            host.username = username.to_string();
            assert!(validate_session_target(&host).is_err());
        }
        host.username = "ordinary-user".to_string();
        assert!(validate_session_target(&host).is_ok());
    }

    #[test]
    fn builds_prompt_responses_in_jump_chain_order() {
        let responses = build_prompt_responses(&build_test_host_chain());
        let kinds = responses
            .iter()
            .map(|response| response.kind)
            .collect::<Vec<_>>();
        let values = responses
            .iter()
            .map(|response| response.value.clone())
            .collect::<Vec<_>>();

        assert_eq!(
            kinds,
            vec![PromptResponseKind::Passphrase, PromptResponseKind::Password]
        );
        assert_eq!(values, vec!["jump-passphrase", "target-password"]);
    }

    #[test]
    fn detects_only_complete_passphrase_prompts() {
        assert_eq!(
            detect_prompt_kind(b"Enter passphrase for key '/tmp/id_fixture_ed25519':"),
            Some(PromptResponseKind::Passphrase)
        );
        assert_eq!(
            detect_prompt_kind(b"Enter passphrase for key '/tmp/id_fixture_ed25519"),
            None
        );
    }

    #[test]
    fn builds_known_hosts_patterns_for_nondefault_ports() {
        let host = build_test_host_chain();
        let chain = build_connection_chain(&host);

        assert_eq!(known_hosts_host_pattern(chain[0]), "[jump.internal]:2222");
        assert_eq!(known_hosts_host_pattern(chain[1]), "[target.internal]:2223");
    }

    #[test]
    fn resolves_remote_paths_relative_to_the_sftp_root() {
        assert_eq!(resolve_remote_path("/srv", "releases/../logs"), "/srv/logs");
        assert_eq!(resolve_remote_path("/srv", "/var/tmp"), "/var/tmp");
        assert_eq!(resolve_remote_path("/", "../../etc"), "/etc");
        assert_eq!(
            resolve_remote_path("/srv/sftp", "uploads/../etc/passwd"),
            "/srv/sftp/etc/passwd"
        );
    }

    #[test]
    fn async_sftp_command_rejects_non_ssh_host_before_sftp_work() {
        let mut host = minimal_ssh_host();
        host.protocol = "telnet".to_string();

        let result = tauri::async_runtime::block_on(terminal_workspace_sftp_list_directory(
            SftpPathRequest {
                host,
                path: "../../etc/passwd".to_string(),
            },
        ));

        match result {
            Ok(_) => panic!("non-SSH SFTP host should be rejected"),
            Err(error) => assert_eq!(error, "Unsupported SSH transport protocol: telnet"),
        }
    }

    #[test]
    fn validates_telnet_serial_and_mosh_session_targets() {
        let telnet_host = BackendHostConnection {
            agent_forwarding: false,
            auth_method: "none".to_string(),
            environment: None,
            host_key_policy: None,
            hostname: "legacy.internal".to_string(),
            jump_host: None,
            known_host_algorithm: None,
            known_host_public_key: None,
            password: "".to_string(),
            passphrase: "".to_string(),
            port: 23,
            private_key_path: "".to_string(),
            protocol: "telnet".to_string(),
            sandbox_conversation: None,
            sftp_root: None,
            username: "".to_string(),
        };
        let serial_host = BackendHostConnection {
            hostname: "/dev/cu.usbserial-1410".to_string(),
            port: 115200,
            protocol: "serial".to_string(),
            ..telnet_host.clone()
        };
        let mosh_host = BackendHostConnection {
            auth_method: "privateKey".to_string(),
            hostname: "ops.internal".to_string(),
            port: 22,
            private_key_path: "~/.ssh/id_ops".to_string(),
            protocol: "mosh".to_string(),
            username: "ops".to_string(),
            // Mosh shares SSH's host-key trust gate: a trusted-by-default host
            // needs a pinned key to validate (no accept-new TOFU at connect).
            known_host_algorithm: Some("ssh-ed25519".to_string()),
            known_host_public_key: Some("AAAATESTOPS".to_string()),
            ..telnet_host.clone()
        };

        assert!(should_use_native_session(&telnet_host));
        assert!(should_use_native_session(&serial_host));
        assert!(should_use_native_session(&mosh_host));
        assert!(validate_session_target(&telnet_host).is_ok());
        assert!(validate_session_target(&serial_host).is_ok());
        assert!(validate_session_target(&mosh_host).is_ok());
    }

    /// #152(a): telnet takes the hostname as a bare positional argument, so a
    /// hostname beginning with `-` reaches the client where it reads a flag.
    /// Against the pre-fix code this passes validation and `--version` would be
    /// handed to telnet as an option.
    #[test]
    fn rejects_a_telnet_hostname_that_would_read_as_a_flag() {
        let host = BackendHostConnection {
            agent_forwarding: false,
            auth_method: "none".to_string(),
            environment: None,
            host_key_policy: None,
            hostname: "--version".to_string(),
            jump_host: None,
            known_host_algorithm: None,
            known_host_public_key: None,
            password: "".to_string(),
            passphrase: "".to_string(),
            port: 23,
            private_key_path: "".to_string(),
            protocol: "telnet".to_string(),
            sandbox_conversation: None,
            sftp_root: None,
            username: "".to_string(),
        };

        let error = validate_session_target(&host)
            .expect_err("a leading-dash telnet hostname must be refused");
        assert!(error.contains("--version"), "{error}");

        // A single dash is enough to be read as an option cluster.
        let short = BackendHostConnection {
            hostname: "-l".to_string(),
            ..host.clone()
        };
        assert!(validate_session_target(&short).is_err());

        // And an ordinary hostname is untouched — nothing legitimate starts
        // with a dash.
        let ordinary = BackendHostConnection {
            hostname: "legacy.internal".to_string(),
            ..host.clone()
        };
        assert!(validate_session_target(&ordinary).is_ok());

        // Serial is deliberately NOT covered by this rule: `screen` gets a `--`
        // separator instead, and `cu`'s shape (`-l <device>`) already consumes
        // the value as an argument rather than an option. Verified against the
        // installed cu: `cu -l --version -s 9600` reports "--version: Line in
        // use", i.e. it took it as a device name.
        let serial = BackendHostConnection {
            hostname: "-dev-oddly-named".to_string(),
            port: 115200,
            protocol: "serial".to_string(),
            ..host.clone()
        };
        assert!(validate_session_target(&serial).is_ok());
    }

    /// #152(a): the serial device is data even when its name begins with `-`,
    /// so the screen invocation must carry a `--` separator ahead of it.
    #[test]
    fn serial_screen_invocation_separates_options_from_the_device() {
        let host = BackendHostConnection {
            agent_forwarding: false,
            auth_method: "none".to_string(),
            environment: None,
            host_key_policy: None,
            hostname: "/dev/cu.usbserial-1410".to_string(),
            jump_host: None,
            known_host_algorithm: None,
            known_host_public_key: None,
            password: "".to_string(),
            passphrase: "".to_string(),
            port: 115200,
            private_key_path: "".to_string(),
            protocol: "serial".to_string(),
            sandbox_conversation: None,
            sftp_root: None,
            username: "".to_string(),
        };

        let Ok(spec) = build_external_command_session_spec(&host, "test-serial-argv") else {
            // Neither screen nor cu installed — nothing to assert on this host.
            return;
        };
        let argv: Vec<String> = spec
            .command
            .get_argv()
            .iter()
            .map(|value| value.to_string_lossy().into_owned())
            .collect();

        // Which branch ran is decided by what is installed, so establish it from
        // argv[0] rather than assuming. `contains` not `ends_with`: the fixtures
        // point TERMSNIP_SCREEN_PATH at a `screen-fixture` stub, and an
        // ends_with guard silently matched neither branch — a test that no-ops
        // is worse than no test.
        let executable = argv.first().expect("argv always has the executable");
        let device = argv
            .iter()
            .position(|value| value == "/dev/cu.usbserial-1410")
            .expect("the device must be present in argv");

        if executable.contains("screen") {
            let separator = argv
                .iter()
                .position(|value| value == "--")
                .expect("screen must receive a -- separator before the device");
            assert!(
                separator < device,
                "the separator must precede the device: {argv:?}"
            );
        } else {
            // The cu branch: `-l <device>` already consumes the value as an
            // argument, so no separator is expected or wanted.
            assert!(
                executable.contains("cu"),
                "unexpected serial runtime: {argv:?}"
            );
            assert_eq!(
                argv.get(device - 1).map(String::as_str),
                Some("-l"),
                "{argv:?}"
            );
        }
    }

    #[test]
    fn reports_builtin_and_unknown_protocol_runtime_status() {
        let ssh_status = build_protocol_runtime_status("ssh");
        let unknown_status = build_protocol_runtime_status("gopher");

        assert!(ssh_status.available);
        assert_eq!(ssh_status.protocol, "ssh");
        assert!(!unknown_status.available);
        assert!(unknown_status
            .message
            .contains("Unsupported protocol runtime"));
    }

    #[test]
    fn builds_mosh_ssh_command_with_known_hosts_and_key_path() {
        let host = BackendHostConnection {
            agent_forwarding: true,
            auth_method: "privateKey".to_string(),
            environment: None,
            host_key_policy: None,
            hostname: "ops.internal".to_string(),
            jump_host: None,
            known_host_algorithm: Some("ssh-ed25519".to_string()),
            known_host_public_key: Some("AAAATESTMOSH".to_string()),
            password: "".to_string(),
            passphrase: "passphrase".to_string(),
            port: 60022,
            private_key_path: "~/.ssh/id_ops".to_string(),
            protocol: "mosh".to_string(),
            sandbox_conversation: None,
            sftp_root: None,
            username: "ops".to_string(),
        };
        let known_hosts_path = PathBuf::from("/tmp/terminal-workspace-known-hosts");
        let ssh_command = build_mosh_ssh_command(&host, Some(&known_hosts_path))
            .expect("an allowlisted key path should build the ssh command");

        assert!(ssh_command.contains("/usr/bin/ssh"));
        assert!(ssh_command.contains("-p 60022"));
        assert!(
            ssh_command.contains("'UserKnownHostsFile=\"/tmp/terminal-workspace-known-hosts\"'")
        );
        assert!(ssh_command.contains("StrictHostKeyChecking=yes"));
        assert!(ssh_command.contains("IdentitiesOnly=yes"));
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn mosh_ssh_command_keeps_paths_with_spaces_whole() {
        let mut host = minimal_ssh_host();
        host.auth_method = "privateKey".to_string();
        host.private_key_path = "~/Key Files/it's # mine".to_string();
        let known_hosts_path = PathBuf::from("/tmp/Application Support/known_hosts");
        let ssh_command =
            build_mosh_ssh_command(&host, Some(&known_hosts_path)).expect("command builds");
        let output = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                &format!("{ssh_command} -F /dev/null -G example.invalid"),
            ])
            .output()
            .expect("ssh -G should run");
        let settings = String::from_utf8_lossy(&output.stdout).into_owned();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        for expected in [
            format!("userknownhostsfile {}", known_hosts_path.display()),
            format!(
                "identityfile {}",
                expand_home(&host.private_key_path).display()
            ),
        ] {
            assert!(settings.lines().any(|line| line == expected), "{settings}");
        }
    }

    fn refuses_unowned_identity_path(error: String, requested_path: &str) {
        let failure: serde_json::Value =
            serde_json::from_str(&error).expect("identity-path rejection should stay typed");
        assert_eq!(
            failure,
            json!({
                "reason": "path-outside-allowed-roots",
                "path": requested_path,
            })
        );
    }

    #[test]
    fn mosh_refuses_unowned_identity_path_before_building_ssh_argv() {
        let host = BackendHostConnection {
            agent_forwarding: false,
            auth_method: "privateKey".to_string(),
            environment: None,
            host_key_policy: Some("allowUnknown".to_string()),
            hostname: "ops.internal".to_string(),
            jump_host: None,
            known_host_algorithm: None,
            known_host_public_key: None,
            password: "".to_string(),
            passphrase: "".to_string(),
            port: 22,
            private_key_path: "~/../terminal-workspace-validator-probe/id_ops".to_string(),
            protocol: "mosh".to_string(),
            sandbox_conversation: None,
            sftp_root: None,
            username: "ops".to_string(),
        };

        let error = build_mosh_ssh_command(&host, None)
            .expect_err("an unowned identity path must be refused before argv assembly");
        refuses_unowned_identity_path(error, &host.private_key_path);

        let session_dir =
            create_native_ssh_session_dir("mosh-refused").expect("session dir should be created");
        assert!(stage_mosh_ssh_command(&host, Some(&session_dir)).is_err());
        assert!(!session_dir.exists());
    }

    #[test]
    fn ssh2_refuses_unowned_identity_path_before_authentication() {
        let host = BackendHostConnection {
            auth_method: "privateKey".to_string(),
            private_key_path: "~/../terminal-workspace-validator-probe/id_ops".to_string(),
            passphrase: "passphrase".to_string(),
            ..minimal_ssh_host()
        };

        let error = validate_connection_identity_key_path(&host.private_key_path)
            .expect_err("an unowned identity path must be refused before ssh2 auth");
        refuses_unowned_identity_path(error, &host.private_key_path);
    }

    #[test]
    fn parses_sftp_directory_listing_output() {
        let output = r#"
Connected to target.internal.
drwxr-xr-x    2 ops ops 4096 Apr  2 18:10 apps
-rw-r--r--    1 ops ops 128 Apr  1 2026 README.md
lrwxr-xr-x    1 ops ops  11 Mar 31 12:00 current -> releases
"#;

        let entries = parse_sftp_directory_listing("/srv", output);

        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].name, "apps");
        assert_eq!(entries[0].kind, "directory");
        assert_eq!(entries[0].path, "/srv/apps");
        assert_eq!(entries[0].permissions.as_deref(), Some("755"));
        assert_eq!(entries[1].name, "current");
        assert_eq!(entries[1].kind, "file");
        assert_eq!(entries[1].path, "/srv/current");
        assert_eq!(entries[2].name, "README.md");
        assert_eq!(entries[2].permissions.as_deref(), Some("644"));
        assert_eq!(
            entries[2].modified_at.as_deref(),
            Some("2026-04-01T00:00:00+00:00")
        );
        assert_eq!(parse_sftp_modified_at("Feb", "29", "2026"), None);
    }

    #[test]
    fn normalizes_private_key_algorithms() {
        assert_eq!(normalize_key_algorithm("ssh-ed25519"), "ED25519");
        assert_eq!(normalize_key_algorithm("ecdsa-sha2-nistp521"), "ECDSA");
        assert_eq!(normalize_key_algorithm("rsa-sha2-512"), "RSA");
        assert_eq!(normalize_key_algorithm("ssh-dss"), "UNKNOWN");
    }

    #[test]
    fn computes_known_host_scan_fingerprints() {
        assert_eq!(
            compute_public_key_fingerprint("SGVsbG8=").as_deref(),
            Ok("SHA256:GF+NsyJx/iX1Yab8k4suJkMG7DBO2lGAB9F2SCY4GWk")
        );
    }

    // These three round-trips used to hit the real login keychain, which is
    // locked on a headless CI runner, so they were #[ignore]d and ran
    // nowhere. They now run against a throwaway keychain inside an
    // isolated HOME — the isolation keychain_support's argv test already
    // proves works headless — spawned as a detached child (setsid, null
    // stdin) so no interactive prompt can hang them and the login keychain
    // is never touched.
    #[cfg(target_os = "macos")]
    const KEYCHAIN_ROUND_TRIP_CHILD: &str = "TERMSNIP_KEYCHAIN_ROUND_TRIP_CHILD";

    #[cfg(target_os = "macos")]
    unsafe extern "C" {
        fn setsid() -> c_int;
    }

    #[cfg(target_os = "macos")]
    fn assert_security_success(args: &[&str]) -> Output {
        let output = run_security_command(args).expect("security CLI should spawn");
        assert!(
            output.status.success(),
            "security {args:?} failed: {}",
            format_security_error(&output)
        );
        output
    }

    /// Run `body` in a child process whose default keychain is a throwaway
    /// file inside a temp HOME, then assert the child passed. In the child
    /// (detected by `KEYCHAIN_ROUND_TRIP_CHILD`) the throwaway keychain is
    /// created, unlocked, and made both the default and the only search-list
    /// entry, so every `security` call the body makes lands there instead of
    /// the login keychain; the keychain is deleted when the body returns.
    #[cfg(target_os = "macos")]
    fn run_in_isolated_keychain(test_path: &str, body: impl FnOnce()) {
        if std::env::var_os(KEYCHAIN_ROUND_TRIP_CHILD).is_some() {
            // Same three preconditions as keychain_support's isolated child:
            // fail fast instead of hanging on a security prompt for the full
            // job timeout if the spawn contract (setsid, null stdin, isolated
            // home) ever regresses.
            let tty = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open("/dev/tty");
            assert!(
                tty.is_err(),
                "the isolated round-trip test child unexpectedly acquired a controlling TTY"
            );

            let mut inherited_stdin_byte = [0u8; 1];
            let inherited_stdin_read =
                std::io::Read::read(&mut std::io::stdin(), &mut inherited_stdin_byte)
                    .expect("the nulled inherited stdin should be readable as EOF");
            assert_eq!(
                inherited_stdin_read, 0,
                "the isolated round-trip test child must inherit /dev/null as stdin"
            );

            let isolated_home = std::path::PathBuf::from(
                std::env::var_os("HOME").expect("isolated HOME must be set"),
            );
            assert_eq!(
                std::env::var_os("CFFIXED_USER_HOME").as_deref(),
                Some(isolated_home.as_os_str()),
                "CoreFoundation and POSIX home resolution must share the isolated home"
            );
            let keychain_dir = isolated_home.join("Library/Keychains");
            std::fs::create_dir_all(&keychain_dir)
                .expect("isolated keychain directory should be created");
            // The default/search-list change below persists through
            // CFPreferences, which writes under the isolated HOME — same
            // reason keychain_support's child creates it.
            std::fs::create_dir_all(isolated_home.join("Library/Preferences"))
                .expect("isolated preferences directory should be created");
            let keychain_path = keychain_dir.join("terminal-workspace-round-trip.keychain-db");
            let keychain_arg = keychain_path
                .to_str()
                .expect("temporary keychain path should be UTF-8");
            let keychain_password = "terminal-workspace-isolated-keychain-password";

            assert_security_success(&["create-keychain", "-p", keychain_password, keychain_arg]);
            assert_security_success(&["list-keychains", "-d", "user", "-s", keychain_arg]);
            assert_security_success(&["default-keychain", "-d", "user", "-s", keychain_arg]);
            assert_security_success(&["unlock-keychain", "-p", keychain_password, keychain_arg]);

            let isolated_default = assert_security_success(&["default-keychain", "-d", "user"]);
            assert!(
                trim_security_output(&isolated_default.stdout).contains(keychain_arg),
                "the default keychain inside the isolated home must be the throwaway keychain"
            );

            // The default/search-list assertions above cannot alone prove the
            // preference domain is isolated: if CFFIXED_USER_HOME were
            // ignored, this same process would write and read the shared
            // domain and still report the throwaway path — while the real
            // user's default keychain ended up repointed at a temp file this
            // child deletes. Requiring the preference write to land under the
            // isolated HOME distinguishes the two cases.
            let prefs_dir = isolated_home.join("Library/Preferences");
            let prefs_landed = std::fs::read_dir(&prefs_dir)
                .map(|mut entries| entries.next().is_some())
                .unwrap_or(false);
            assert!(
                prefs_landed,
                "the user preference write must land under the isolated HOME ({}), not a shared domain",
                prefs_dir.display()
            );

            body();

            assert_security_success(&["delete-keychain", keychain_arg]);
            return;
        }

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock should be after the Unix epoch")
            .as_nanos();
        let seq = KEYCHAIN_HOME_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let isolated_home = std::env::temp_dir().join(format!(
            "terminal-workspace-keychain-round-trip-{}-{unique}-{seq}",
            process::id()
        ));
        std::fs::create_dir_all(&isolated_home)
            .expect("isolated keychain test home should be created");

        let mut command =
            Command::new(std::env::current_exe().expect("the Rust test executable should resolve"));
        command
            .arg("--exact")
            .arg(test_path)
            .arg("--nocapture")
            .env(KEYCHAIN_ROUND_TRIP_CHILD, "1")
            .env("HOME", &isolated_home)
            .env("CFFIXED_USER_HOME", &isolated_home)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        use std::os::unix::process::CommandExt;
        unsafe {
            command.pre_exec(|| {
                if setsid() == -1 {
                    Err(std::io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }

        let output = command.output();
        let cleanup = std::fs::remove_dir_all(&isolated_home);
        let output = output.expect("the isolated keychain test child should start");
        cleanup.expect("the isolated keychain test home should be removable");

        assert!(
            output.status.success(),
            "isolated keychain child for {test_path} failed\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn keychain_secret_round_trip() {
        run_in_isolated_keychain("tests::keychain_secret_round_trip", || {
            let unique_suffix = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time should be after unix epoch")
                .as_nanos();
            // #274: same reason as the filesystem roots — pid is shared and the
            // clock is coarse, so the counter is what keeps concurrent tests from
            // sharing a keychain account.
            let seq = KEYCHAIN_ACCOUNT_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let account = format!(
                "terminal-workspace-test-{}-{unique_suffix}-{seq}",
                process::id()
            );
            let service = format!("{KEYCHAIN_PASSWORD_SERVICE}.tests");

            store_keychain_secret(&service, &account, "test-secret")
                .expect("storing test keychain secret should succeed");
            let loaded = load_keychain_secret(&service, &account)
                .expect("loading test keychain secret should succeed");
            assert_eq!(loaded.as_deref(), Some("test-secret"));

            delete_keychain_secret(&service, &account)
                .expect("deleting test keychain secret should succeed");
            let cleared = load_keychain_secret(&service, &account)
                .expect("loading deleted test keychain secret should succeed");
            assert_eq!(cleared, None);
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn keychain_key_passphrase_round_trip() {
        // Same shape as the per-host round-trip but exercises the new
        // fingerprint-keyed service so a regression in the constant or in
        // the per-fingerprint command path surfaces here. See
        // parity-and-hardening-plan.md P1-S5.
        run_in_isolated_keychain("tests::keychain_key_passphrase_round_trip", || {
            let unique_suffix = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time should be after unix epoch")
                .as_nanos();
            let seq = KEYCHAIN_ACCOUNT_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let fingerprint = format!(
                "SHA256:terminal-workspace-test-{}-{unique_suffix}-{seq}",
                process::id()
            );
            let service = format!("{KEYCHAIN_KEY_PASSPHRASE_SERVICE}.tests");

            store_keychain_secret(&service, &fingerprint, "key-pass")
                .expect("storing test key passphrase should succeed");
            let loaded = load_keychain_secret(&service, &fingerprint)
                .expect("loading test key passphrase should succeed");
            assert_eq!(loaded.as_deref(), Some("key-pass"));

            delete_keychain_secret(&service, &fingerprint)
                .expect("deleting test key passphrase should succeed");
            let cleared = load_keychain_secret(&service, &fingerprint)
                .expect("loading deleted test key passphrase should succeed");
            assert_eq!(cleared, None);
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn keychain_identity_passphrase_round_trip() {
        // Same shape as the per-host and per-fingerprint round-trips,
        // exercising the new per-identity service introduced by P2-DM1
        // batch 3. Catches regressions in either the constant or the
        // command-level wrapper.
        run_in_isolated_keychain("tests::keychain_identity_passphrase_round_trip", || {
            let unique_suffix = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time should be after unix epoch")
                .as_nanos();
            let seq = KEYCHAIN_ACCOUNT_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let identity_id = format!(
                "terminal-workspace-identity-test-{}-{unique_suffix}-{seq}",
                process::id()
            );
            let service = format!("{KEYCHAIN_IDENTITY_PASSPHRASE_SERVICE}.tests");

            store_keychain_secret(&service, &identity_id, "identity-pass")
                .expect("storing test identity passphrase should succeed");
            let loaded = load_keychain_secret(&service, &identity_id)
                .expect("loading test identity passphrase should succeed");
            assert_eq!(loaded.as_deref(), Some("identity-pass"));

            delete_keychain_secret(&service, &identity_id)
                .expect("deleting test identity passphrase should succeed");
            let cleared = load_keychain_secret(&service, &identity_id)
                .expect("loading deleted test identity passphrase should succeed");
            assert_eq!(cleared, None);
        });
    }

    #[test]
    fn validates_identity_id_shape() {
        assert!(validate_identity_id("identity-prod-bastion-ops").is_ok());
        assert!(validate_identity_id("00000000-0000-0000-0000-000000000000").is_ok());
        assert!(validate_identity_id("").is_err());
        assert!(validate_identity_id("   ").is_err());
        // Rejects unreasonably long ids — defense-in-depth against bogus
        // renderer input filling the Keychain index with garbage.
        assert!(validate_identity_id(&"x".repeat(257)).is_err());
    }

    #[test]
    fn validates_key_fingerprint_shape() {
        assert!(validate_key_fingerprint("SHA256:abc").is_ok());
        assert!(validate_key_fingerprint("MD5:aa:bb:cc").is_ok());
        // Unknown algorithms still pass — Keychain accounts are arbitrary
        // strings and rejecting future algorithms would be an upgrade footgun.
        assert!(validate_key_fingerprint("BLAKE3:xyz").is_ok());

        assert!(validate_key_fingerprint("").is_err());
        assert!(validate_key_fingerprint("   ").is_err());
        assert!(validate_key_fingerprint("no-colon-here").is_err());
        assert!(validate_key_fingerprint(":no-algo").is_err());
        assert!(validate_key_fingerprint("SHA256:").is_err());
        assert!(validate_key_fingerprint("SHA256:   ").is_err());
    }

    #[test]
    fn public_known_host_scan_smoke() {
        let Ok(hostname) = env::var("TERMSNIP_PUBLIC_SCAN_HOST") else {
            log::warn!("Skipping public known-host scan smoke; TERMSNIP_PUBLIC_SCAN_HOST is unset");
            return;
        };
        let port = env::var("TERMSNIP_PUBLIC_SCAN_PORT")
            .ok()
            .and_then(|value| value.parse::<u16>().ok())
            .unwrap_or(22);

        let result = scan_known_host(&KnownHostScanRequest { hostname, port })
            .expect("public known-host scan should succeed");

        assert!(!result.entries.is_empty());
        assert!(result.entries.iter().all(|entry| {
            entry.port == port
                && !entry.algorithm.trim().is_empty()
                && !entry.public_key.trim().is_empty()
                && entry.fingerprint.starts_with("SHA256:")
        }));
    }
}
