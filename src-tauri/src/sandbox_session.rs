//! Fixed native entry points to the locally installed Sandbox launcher.
use portable_pty::CommandBuilder;
use serde::{Deserialize, Serialize};
use std::{
    env, fs,
    io::{Read, Write},
    os::unix::{fs::PermissionsExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc::{self, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};

use crate::ipc_error::IpcError;

const CONVERSATION_PROTOCOL: &str = "sandbox-session";
pub(crate) const CONVERSATION_LABEL: &str = "Sandbox conversation";
const UNAVAILABLE: &str =
    "Install SureForge Sandbox on this Mac, then reconnect. Its oss-lane launcher is missing or unavailable.";
/// The launcher gives up after about 22 seconds; this only bounds a hung one.
const QUERY_TIMEOUT: Duration = Duration::from_secs(40);
const QUERY_REPLY_LIMIT: usize = 1024 * 1024;
const QUERY_POLL: Duration = Duration::from_millis(50);
const QUERY_DRAIN: Duration = Duration::from_millis(500);

/// Names one conversation inside the Sandbox. Both values come from the
/// launcher's own list and go back to it unchanged; it refuses to open the
/// conversation if the folder no longer matches.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxConversation {
    pub session_id: String,
    pub directory: String,
}

impl SandboxConversation {
    fn is_valid(&self) -> bool {
        is_session_id(&self.session_id) && is_directory(&self.directory)
    }
}

fn is_session_id(value: &str) -> bool {
    value.strip_prefix("ses").is_some_and(|rest| {
        (3..=100).contains(&rest.len())
            && rest
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

fn is_directory(value: &str) -> bool {
    value.starts_with('/') && value.len() <= 4096 && !value.chars().any(char::is_control)
}

/// The launcher must be the person's own, and not writable by anyone else.
fn installed_launcher(home: &Path) -> Result<PathBuf, String> {
    let unavailable = || UNAVAILABLE.to_string();
    if !home.is_absolute() {
        return Err(unavailable());
    }
    let launcher = home
        .join(".local/bin/oss-lane")
        .canonicalize()
        .map_err(|_| unavailable())?;
    let file = fs::metadata(&launcher).map_err(|_| unavailable())?;
    let mode = file.permissions().mode();
    if !file.is_file() || mode & 0o100 == 0 || mode & 0o022 != 0 {
        return Err(unavailable());
    }
    Ok(launcher)
}

pub(crate) fn is_sandbox_protocol(protocol: &str) -> bool {
    protocol == CONVERSATION_PROTOCOL || SandboxSession::from_protocol(protocol).is_some()
}

/// What the launcher's documented exit codes mean when it declines to open a
/// conversation. Any other code keeps the general message.
pub(crate) fn conversation_exit_message(code: u32) -> Option<&'static str> {
    Some(match code {
        2 => "Sandbox did not accept this conversation. If it never opened, update SureForge Sandbox, then try again.",
        80 => "Sandbox no longer has this conversation. Choose another one from Agent sessions.",
        81 => "This conversation now belongs to a different folder, so it was not opened. Open it again from Agent sessions.",
        82 => "The folder this conversation used is gone, so it was not opened.",
        83 => "Sandbox is not available. Start or update it, then resume.",
        _ => return None,
    })
}

pub(crate) enum SandboxSession {
    Conversation(SandboxConversation),
    OpenCode,
    Cursor,
    CursorSignIn,
    Check,
}

impl SandboxSession {
    pub(crate) fn from_protocol(protocol: &str) -> Option<Self> {
        match protocol {
            "sandbox-open" => Some(Self::OpenCode),
            "sandbox-cursor" => Some(Self::Cursor),
            "sandbox-cursor-login" => Some(Self::CursorSignIn),
            "sandbox-check" => Some(Self::Check),
            _ => None,
        }
    }

    /// `None` when the connection is not a Sandbox one at all.
    pub(crate) fn from_connection(
        protocol: &str,
        conversation: Option<&SandboxConversation>,
    ) -> Option<Result<Self, String>> {
        if protocol != CONVERSATION_PROTOCOL {
            return Self::from_protocol(protocol).map(Ok);
        }
        Some(match conversation {
            Some(conversation) if conversation.is_valid() => {
                Ok(Self::Conversation(conversation.clone()))
            }
            _ => Err(
                "This saved Sandbox conversation cannot be used. Open it again from Agent sessions."
                    .to_string(),
            ),
        })
    }

    pub(crate) fn label(&self) -> &'static str {
        match self {
            Self::Conversation(_) => CONVERSATION_LABEL,
            Self::OpenCode => "Sandbox OpenCode",
            Self::Cursor => "Sandbox Cursor",
            Self::CursorSignIn => "Sandbox Cursor sign-in",
            Self::Check => "Sandbox health check",
        }
    }

    fn arguments(&self) -> Vec<&str> {
        match self {
            Self::Conversation(SandboxConversation {
                session_id,
                directory,
            }) => vec!["open-session", session_id, directory],
            Self::OpenCode => vec!["open"],
            Self::Cursor => vec!["cursor"],
            Self::CursorSignIn => vec!["cursor-login"],
            Self::Check => vec!["check"],
        }
    }

    pub(crate) fn command(&self, home: &Path) -> Result<CommandBuilder, String> {
        let launcher = installed_launcher(home)?;

        // No login shell, free-form arguments, host credentials, or environment
        // overrides. The installed launcher owns the VM boundary and diagnostics.
        let mut command = CommandBuilder::new(launcher);
        command.env_clear();
        command.env("HOME", home);
        command.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
        command.env("TERM", "xterm-256color");
        command.cwd("/");
        command.args(self.arguments());
        Ok(command)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SandboxQueryStatus {
    Ok,
    NotInstalled,
    /// The installed Sandbox does not know this request.
    Outdated,
    Unavailable,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxSessionSummary {
    pub session_id: String,
    pub title: String,
    pub directory: Option<String>,
    pub repository: Option<String>,
    pub branch: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxSessionsResponse {
    pub status: SandboxQueryStatus,
    pub opencode_version: Option<String>,
    pub sessions: Vec<SandboxSessionSummary>,
}

impl SandboxSessionsResponse {
    fn failed(status: SandboxQueryStatus) -> Self {
        Self {
            status,
            opencode_version: None,
            sessions: Vec::new(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SandboxWaitingKind {
    Permission,
    Question,
    Input,
}

/// One conversation waiting for the person. Only the kind is known here; what
/// is asked, and the answer, stay inside the Sandbox.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxWaitingSession {
    pub session_id: String,
    pub kind: SandboxWaitingKind,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxWaitingResponse {
    pub status: SandboxQueryStatus,
    pub waiting: Vec<SandboxWaitingSession>,
}

#[derive(Deserialize)]
struct LauncherWaiting {
    session_id: String,
    kind: String,
}

#[derive(Deserialize)]
struct LauncherWaitingReply {
    schema_version: u32,
    kind: String,
    status: String,
    waiting: Option<Vec<LauncherWaiting>>,
}

fn parse_waiting(raw: &[u8]) -> SandboxWaitingResponse {
    let failed = |status| SandboxWaitingResponse {
        status,
        waiting: Vec::new(),
    };
    let Ok(reply) = serde_json::from_slice::<LauncherWaitingReply>(raw) else {
        return failed(SandboxQueryStatus::Unavailable);
    };
    if reply.schema_version != 1
        || reply.kind != "sandbox_session"
        || reply.status == "invalid_request"
    {
        return failed(SandboxQueryStatus::Outdated);
    }
    // Without the list there is no answer, and "nothing" would be a guess.
    let (true, Some(waiting)) = (reply.status == "ok", reply.waiting) else {
        return failed(SandboxQueryStatus::Unavailable);
    };
    SandboxWaitingResponse {
        status: SandboxQueryStatus::Ok,
        waiting: waiting
            .into_iter()
            .filter(|entry| is_session_id(&entry.session_id))
            .take(200)
            .map(|entry| SandboxWaitingSession {
                session_id: entry.session_id,
                kind: match entry.kind.as_str() {
                    "permission" => SandboxWaitingKind::Permission,
                    "question" => SandboxWaitingKind::Question,
                    _ => SandboxWaitingKind::Input,
                },
            })
            .collect(),
    }
}

#[derive(Deserialize)]
struct LauncherSession {
    session_id: String,
    title: Option<String>,
    directory: Option<String>,
    repository: Option<String>,
    branch: Option<String>,
}

#[derive(Deserialize)]
struct LauncherReply {
    schema_version: u32,
    kind: String,
    status: String,
    // Absent, rather than null, in Sandbox versions that cannot reopen a
    // conversation. `Some(None)` is a current version that does not know.
    #[serde(default, deserialize_with = "present")]
    opencode_version: Option<Option<String>>,
    #[serde(default)]
    sessions: Vec<LauncherSession>,
}

fn present<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(deserializer).map(Some)
}

fn short(value: Option<String>) -> Option<String> {
    value.filter(|text| {
        !text.is_empty() && text.len() <= 1024 && !text.chars().any(char::is_control)
    })
}

fn parse_sessions(raw: &[u8]) -> SandboxSessionsResponse {
    let Ok(reply) = serde_json::from_slice::<LauncherReply>(raw) else {
        return SandboxSessionsResponse::failed(SandboxQueryStatus::Unavailable);
    };
    if reply.schema_version != 1 || reply.kind != "sandbox_session" {
        return SandboxSessionsResponse::failed(SandboxQueryStatus::Outdated);
    }
    let Some(opencode_version) = reply.opencode_version else {
        return SandboxSessionsResponse::failed(match reply.status.as_str() {
            "ok" | "invalid_request" => SandboxQueryStatus::Outdated,
            _ => SandboxQueryStatus::Unavailable,
        });
    };
    if reply.status != "ok" {
        return SandboxSessionsResponse::failed(SandboxQueryStatus::Unavailable);
    }
    SandboxSessionsResponse {
        status: SandboxQueryStatus::Ok,
        opencode_version: short(opencode_version),
        sessions: reply
            .sessions
            .into_iter()
            .filter(|session| is_session_id(&session.session_id))
            .take(200)
            .map(|session| SandboxSessionSummary {
                session_id: session.session_id,
                title: session
                    .title
                    .unwrap_or_default()
                    .chars()
                    .filter(|character| !character.is_control())
                    .take(300)
                    .collect(),
                directory: session.directory.filter(|path| is_directory(path)),
                repository: short(session.repository),
                branch: short(session.branch),
            })
            .collect(),
    }
}

/// Runs `oss-lane session --json` with one fixed request. The reply is bounded
/// in time and size; `None` means there was no usable reply.
fn query_launcher(
    launcher: &Path,
    home: &Path,
    request: &str,
    timeout: Duration,
) -> Option<Vec<u8>> {
    let deadline = Instant::now() + timeout;
    let mut child = Command::new(launcher)
        .args(["session", "--json"])
        .env_clear()
        .env("HOME", home)
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        // Its own group, so stopping a hung launcher also stops its helpers.
        .process_group(0)
        .spawn()
        .ok()?;
    let mut stdin = child.stdin.take()?;
    let mut stdout = child.stdout.take()?;
    // A launcher that exits without reading closes the pipe; its reply, if
    // any, still decides the outcome.
    let _ = stdin.write_all(request.as_bytes());
    drop(stdin);

    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        while let Ok(count @ 1..) = stdout.read(&mut chunk) {
            if sender.send(chunk[..count].to_vec()).is_err() {
                break;
            }
        }
    });

    let mut reply = Vec::new();
    let mut closed = false;
    let mut exited_at = None;
    loop {
        match receiver.recv_timeout(QUERY_POLL) {
            Ok(chunk) => reply.extend(chunk),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                closed = true;
                thread::sleep(QUERY_POLL);
            }
        }
        if exited_at.is_none() && matches!(child.try_wait(), Ok(Some(_))) {
            exited_at = Some(Instant::now());
        }
        // The launcher reports a refusal with exit 1 and a readable reply. A
        // helper it leaves running can hold the output open, so a finished
        // launcher only gets a moment more.
        if exited_at.is_some_and(|at| closed || at.elapsed() > QUERY_DRAIN) {
            return (reply.len() <= QUERY_REPLY_LIMIT).then_some(reply);
        }
        if reply.len() > QUERY_REPLY_LIMIT || Instant::now() >= deadline {
            if exited_at.is_none() {
                // Not waited for yet, so the group's id cannot be reused.
                let _ = Command::new("/bin/kill")
                    .args(["-KILL", "--", &format!("-{}", child.id())])
                    .stderr(Stdio::null())
                    .status();
            }
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
    }
}

fn home_directory() -> Option<PathBuf> {
    env::var_os("HOME").map(PathBuf::from)
}

fn list_sessions(home: &Path) -> SandboxSessionsResponse {
    let Ok(launcher) = installed_launcher(home) else {
        return SandboxSessionsResponse::failed(SandboxQueryStatus::NotInstalled);
    };
    match query_launcher(&launcher, home, "{\"operation\":\"list\"}", QUERY_TIMEOUT) {
        Some(raw) => parse_sessions(&raw),
        None => SandboxSessionsResponse::failed(SandboxQueryStatus::Unavailable),
    }
}

fn waiting_sessions(home: &Path) -> SandboxWaitingResponse {
    let failed = |status| SandboxWaitingResponse {
        status,
        waiting: Vec::new(),
    };
    let Ok(launcher) = installed_launcher(home) else {
        return failed(SandboxQueryStatus::NotInstalled);
    };
    match query_launcher(
        &launcher,
        home,
        "{\"operation\":\"waiting\"}",
        QUERY_TIMEOUT,
    ) {
        Some(raw) => parse_waiting(&raw),
        None => failed(SandboxQueryStatus::Unavailable),
    }
}

#[tauri::command]
pub(crate) async fn terminal_workspace_sandbox_waiting() -> Result<SandboxWaitingResponse, IpcError>
{
    let Some(home) = home_directory().filter(|_| cfg!(target_os = "macos")) else {
        return Ok(SandboxWaitingResponse {
            status: SandboxQueryStatus::NotInstalled,
            waiting: Vec::new(),
        });
    };
    tauri::async_runtime::spawn_blocking(move || waiting_sessions(&home))
        .await
        .map_err(|error| IpcError::internal(error.to_string()))
}

#[tauri::command]
pub(crate) fn terminal_workspace_sandbox_installed() -> bool {
    cfg!(target_os = "macos")
        && home_directory().is_some_and(|home| installed_launcher(&home).is_ok())
}

#[tauri::command]
pub(crate) async fn terminal_workspace_sandbox_sessions(
) -> Result<SandboxSessionsResponse, IpcError> {
    let Some(home) = home_directory().filter(|_| cfg!(target_os = "macos")) else {
        return Ok(SandboxSessionsResponse::failed(
            SandboxQueryStatus::NotInstalled,
        ));
    };
    tauri::async_runtime::spawn_blocking(move || list_sessions(&home))
        .await
        .map_err(|error| IpcError::internal(error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{ffi::OsStr, os::unix::fs::symlink, path::PathBuf};

    struct TestHome(PathBuf);

    impl TestHome {
        fn new() -> Self {
            let mut nonce = [0; 8];
            getrandom::fill(&mut nonce).unwrap();
            let path = std::env::temp_dir().join(format!(
                "tw-sandbox-session-{:016x}",
                u64::from_ne_bytes(nonce)
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestHome {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn runs_only_fixed_actions_through_the_installed_launcher() {
        let home = TestHome::new();
        let launcher = home.path().join("installed launcher");
        fs::write(&launcher, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o755)).unwrap();
        let bin = home.path().join(".local/bin");
        fs::create_dir_all(&bin).unwrap();
        symlink(&launcher, bin.join("oss-lane")).unwrap();

        for (protocol, subcommand) in [
            ("sandbox-open", "open"),
            ("sandbox-cursor", "cursor"),
            ("sandbox-cursor-login", "cursor-login"),
            ("sandbox-check", "check"),
        ] {
            let command = SandboxSession::from_protocol(protocol)
                .unwrap()
                .command(home.path())
                .unwrap();
            assert_eq!(command.get_argv().len(), 2);
            assert_eq!(
                command.get_argv()[0],
                launcher.canonicalize().unwrap().into_os_string()
            );
            assert_eq!(command.get_argv()[1], OsStr::new(subcommand));
            assert_eq!(command.get_env("TERM"), Some(OsStr::new("xterm-256color")));
            assert!(command.get_env("SSH_AUTH_SOCK").is_none());
            assert!(command.get_env("OSS_LANE_TEST").is_none());
        }
        assert!(SandboxSession::from_protocol("sandbox-open; sh").is_none());
    }

    #[test]
    fn health_output_arrives_through_a_real_pty() {
        use std::io::{BufRead, BufReader};

        let home = TestHome::new();
        let bin = home.path().join(".local/bin");
        fs::create_dir_all(&bin).unwrap();
        let path = bin.join("oss-lane");
        fs::write(
            &path,
            "#!/bin/sh\n[ -t 0 ] && [ -t 1 ] && [ \"$1\" = check ] || exit 7\nprintf 'Sandbox fixture ready\\n'\n",
        )
        .unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();

        let pty = portable_pty::native_pty_system()
            .openpty(portable_pty::PtySize::default())
            .unwrap();
        let mut child = pty
            .slave
            .spawn_command(SandboxSession::Check.command(home.path()).unwrap())
            .unwrap();
        drop(pty.slave);
        let mut output = String::new();
        BufReader::new(pty.master.try_clone_reader().unwrap())
            .read_line(&mut output)
            .unwrap();
        assert!(child.wait().unwrap().success());
        assert_eq!(output.trim_end(), "Sandbox fixture ready");
    }

    #[test]
    fn rejects_missing_and_insecure_launchers_without_falling_back() {
        let home = TestHome::new();
        let action = SandboxSession::OpenCode;
        assert!(action.command(home.path()).is_err());
        assert!(action.command(Path::new("relative-home")).is_err());

        let bin = home.path().join(".local/bin");
        fs::create_dir_all(&bin).unwrap();
        let path = bin.join("oss-lane");
        fs::write(&path, "#!/bin/sh\n").unwrap();
        for mode in [0o644, 0o775, 0o757] {
            fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
            assert!(action.command(home.path()).is_err());
        }
    }

    fn install(home: &TestHome, script: &str) {
        let bin = home.path().join(".local/bin");
        fs::create_dir_all(&bin).unwrap();
        let path = bin.join("oss-lane");
        fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
    }

    fn conversation(session_id: &str, directory: &str) -> SandboxConversation {
        SandboxConversation {
            session_id: session_id.to_string(),
            directory: directory.to_string(),
        }
    }

    #[test]
    fn a_conversation_opens_with_its_exact_id_and_folder_as_separate_arguments() {
        let home = TestHome::new();
        install(&home, "exit 0");
        let target = conversation("ses_abc123", "/workspace/two words; id");
        let command = SandboxSession::from_connection("sandbox-session", Some(&target))
            .unwrap()
            .unwrap()
            .command(home.path())
            .unwrap();
        assert_eq!(
            command.get_argv()[1..],
            ["open-session", "ses_abc123", "/workspace/two words; id"].map(OsStr::new)
        );
    }

    #[test]
    fn an_unusable_conversation_is_refused_before_anything_runs() {
        for target in [
            None,
            Some(conversation("ses_abc123", "relative")),
            Some(conversation("ses_abc123", "/work\nspace")),
            Some(conversation("ses_abc123", "")),
            Some(conversation("--help", "/workspace")),
            Some(conversation("ses_a b c", "/workspace")),
            Some(conversation("ses", "/workspace")),
        ] {
            assert!(matches!(
                SandboxSession::from_connection("sandbox-session", target.as_ref()),
                Some(Err(_))
            ));
        }
        assert!(SandboxSession::from_connection("ssh", None).is_none());
        assert!(is_sandbox_protocol("sandbox-session"));
        assert!(!is_sandbox_protocol("sandbox-session:ses_abc123"));
    }

    #[test]
    fn the_list_keeps_confirmed_details_and_leaves_the_rest_unknown() {
        let home = TestHome::new();
        install(
            &home,
            r#"[ "$1 $2" = "session --json" ] && [ -z "$SSH_AUTH_SOCK" ] || exit 9
[ "$(cat)" = '{"operation":"list"}' ] || exit 8
cat <<'JSON'
{"schema_version":1,"kind":"sandbox_session","status":"ok","opencode_version":"2.5.1","sessions":[
{"session_id":"ses_first1","title":"Fix","directory":"/workspace/a","repository":"owner/name","branch":"main"},
{"session_id":"ses_second","title":"","directory":null,"repository":null,"branch":null},
{"session_id":"--bad","title":"x","directory":"/workspace/a","repository":null,"branch":null},
{"session_id":"ses_third3","title":"a\u001b[31mb","directory":"relative","repository":"a\nb","branch":""}]}
JSON"#,
        );
        let reply = list_sessions(home.path());
        assert_eq!(reply.status, SandboxQueryStatus::Ok);
        assert_eq!(reply.opencode_version.as_deref(), Some("2.5.1"));
        let unknown = |session_id: &str, title: &str| SandboxSessionSummary {
            session_id: session_id.to_string(),
            title: title.to_string(),
            directory: None,
            repository: None,
            branch: None,
        };
        assert_eq!(
            reply.sessions,
            [
                SandboxSessionSummary {
                    directory: Some("/workspace/a".to_string()),
                    repository: Some("owner/name".to_string()),
                    branch: Some("main".to_string()),
                    ..unknown("ses_first1", "Fix")
                },
                unknown("ses_second", ""),
                unknown("ses_third3", "a[31mb"),
            ]
        );
    }

    #[test]
    fn a_reply_that_cannot_be_used_says_why() {
        let head = r#""schema_version":1,"kind":"sandbox_session""#;
        for (raw, status) in [
            // Before conversations could be reopened: no opencode_version key.
            (
                format!(r#"{{{head},"status":"ok","sessions":[]}}"#),
                SandboxQueryStatus::Outdated,
            ),
            (
                format!(r#"{{{head},"status":"invalid_request"}}"#),
                SandboxQueryStatus::Outdated,
            ),
            (
                format!(r#"{{{head},"status":"unavailable"}}"#),
                SandboxQueryStatus::Unavailable,
            ),
            (
                format!(r#"{{{head},"status":"ok","opencode_version":null,"sessions":[]}}"#),
                SandboxQueryStatus::Ok,
            ),
            ("not json".to_string(), SandboxQueryStatus::Unavailable),
        ] {
            assert_eq!(parse_sessions(raw.as_bytes()).status, status, "{raw}");
        }
        let home = TestHome::new();
        assert_eq!(
            list_sessions(home.path()).status,
            SandboxQueryStatus::NotInstalled
        );
    }

    #[test]
    fn waiting_conversations_are_read_by_kind_and_never_guessed() {
        let home = TestHome::new();
        install(
            &home,
            r#"[ "$(cat)" = '{"operation":"waiting"}' ] || exit 8
cat <<'JSON'
{"schema_version":1,"kind":"sandbox_session","status":"ok","waiting":[
{"session_id":"ses_first1","kind":"permission"},{"session_id":"ses_first1","kind":"question"},
{"session_id":"ses_second","kind":"something new"},{"session_id":"--bad","kind":"permission"}]}
JSON"#,
        );
        let waiting = |session_id: &str, kind| SandboxWaitingSession {
            session_id: session_id.to_string(),
            kind,
        };
        let reply = waiting_sessions(home.path());
        assert_eq!(reply.status, SandboxQueryStatus::Ok);
        assert_eq!(
            reply.waiting,
            [
                waiting("ses_first1", SandboxWaitingKind::Permission),
                waiting("ses_first1", SandboxWaitingKind::Question),
                waiting("ses_second", SandboxWaitingKind::Input),
            ]
        );
        let head = r#""schema_version":1,"kind":"sandbox_session""#;
        for (rest, status) in [
            (r#""status":"ok","waiting":[]"#, SandboxQueryStatus::Ok),
            (r#""status":"ok""#, SandboxQueryStatus::Unavailable),
            (r#""status":"unavailable""#, SandboxQueryStatus::Unavailable),
            (
                r#""status":"invalid_request""#,
                SandboxQueryStatus::Outdated,
            ),
        ] {
            let raw = format!("{{{head},{rest}}}");
            assert_eq!(parse_waiting(raw.as_bytes()).status, status, "{raw}");
        }
    }

    #[test]
    fn a_launcher_that_hangs_or_floods_is_stopped() {
        let home = TestHome::new();
        install(&home, "exec sleep 30");
        let launcher = installed_launcher(home.path()).unwrap();
        let started = std::time::Instant::now();
        assert!(query_launcher(&launcher, home.path(), "{}", Duration::from_millis(300)).is_none());
        assert!(started.elapsed() < Duration::from_secs(10));

        install(&home, "exec /usr/bin/yes");
        assert!(query_launcher(&launcher, home.path(), "{}", Duration::from_secs(20)).is_none());

        // Closes its output but never exits.
        install(&home, "exec >&-; exec sleep 30");
        let started = std::time::Instant::now();
        assert!(query_launcher(&launcher, home.path(), "{}", Duration::from_millis(500)).is_none());
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn a_helper_left_running_does_not_hide_a_finished_reply() {
        let home = TestHome::new();
        install(&home, "sleep 5 &\nprintf done");
        let launcher = installed_launcher(home.path()).unwrap();
        let started = std::time::Instant::now();
        let reply = query_launcher(&launcher, home.path(), "{}", Duration::from_secs(20));
        assert_eq!(reply.as_deref(), Some(b"done".as_slice()));
        assert!(started.elapsed() < Duration::from_secs(4));
    }
}
