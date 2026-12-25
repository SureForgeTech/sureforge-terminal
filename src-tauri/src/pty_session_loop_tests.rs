//! #483: tests that run the two production PTY session loops,
//! `run_external_command_session_loop` and `run_jump_host_session_loop`, end to
//! end, through a recording event sink instead of a Tauri window.
//!
//! They exist so the two loops can later be merged into one with proof that
//! nothing changed. Every test has a time limit: a hung loop is the failure
//! mode these loops have shown before, and it must fail the test rather than
//! hang the suite.

use super::*;
use serde_json::Value;
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};

const LOOP_TIME_LIMIT: Duration = Duration::from_secs(20);
static SESSION_SEQ: AtomicUsize = AtomicUsize::new(0);

/// One event the loop sent, decoded. `Message` carries the decoded session
/// message (`{"type": "data" | "status" | "error", ...}`).
#[derive(Clone, Debug)]
enum Recorded {
    Message(Value),
    Close,
}

pub(crate) type CloseProbe = Arc<dyn Fn() -> bool + Send + Sync>;

#[derive(Clone)]
pub(crate) struct RecordingSink {
    events: Arc<Mutex<Vec<Recorded>>>,
    /// Evaluated at the moment the close event is sent, so a test can see
    /// what exists on disk at that point (cleanup before or after close).
    close_probe: Option<CloseProbe>,
    close_probe_result: Arc<Mutex<Option<bool>>>,
}

impl RecordingSink {
    fn new(close_probe: Option<CloseProbe>) -> Self {
        Self {
            events: Arc::default(),
            close_probe,
            close_probe_result: Arc::default(),
        }
    }

    fn events(&self) -> Vec<Recorded> {
        self.events.lock_recover().clone()
    }

    pub(crate) fn output(&self) -> String {
        self.events()
            .iter()
            .filter_map(|event| match event {
                Recorded::Message(value) if value["type"] == "data" => {
                    value["data"].as_str().map(str::to_string)
                }
                _ => None,
            })
            .collect()
    }

    pub(crate) fn statuses(&self) -> Vec<String> {
        self.events()
            .iter()
            .filter_map(|event| match event {
                Recorded::Message(value) if value["type"] == "status" => {
                    value["state"].as_str().map(str::to_string)
                }
                _ => None,
            })
            .collect()
    }

    pub(crate) fn errors(&self) -> Vec<String> {
        self.events()
            .iter()
            .filter_map(|event| match event {
                Recorded::Message(value) if value["type"] == "error" => {
                    value["message"].as_str().map(str::to_string)
                }
                _ => None,
            })
            .collect()
    }

    /// Short labels in order, e.g. `status:connected`, `data`, `error`, `close`.
    fn timeline(&self) -> Vec<String> {
        self.events()
            .iter()
            .map(|event| match event {
                Recorded::Close => "close".to_string(),
                Recorded::Message(value) => match value["type"].as_str() {
                    Some("status") => format!("status:{}", value["state"].as_str().unwrap_or("")),
                    Some(other) => other.to_string(),
                    None => "unknown".to_string(),
                },
            })
            .collect()
    }

    pub(crate) fn wait_for_output(&self, needle: &str) {
        self.wait_for_output_after(0, needle);
    }

    fn wait_for_output_after(&self, offset: usize, needle: &str) {
        let deadline = Instant::now() + LOOP_TIME_LIMIT;
        while !self
            .output()
            .get(offset..)
            .is_some_and(|new_output| new_output.contains(needle))
        {
            assert!(
                Instant::now() < deadline,
                "timed out waiting for {needle:?}; output so far: {:?}",
                self.output()
            );
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl SessionEventSink for RecordingSink {
    fn emit_stream_event(&self, event: SessionStreamEvent) {
        let recorded = match event.kind {
            "close" => {
                if let Some(probe) = &self.close_probe {
                    *self.close_probe_result.lock_recover() = Some(probe());
                }
                Recorded::Close
            }
            _ => {
                let raw = event.data.expect("message events carry data");
                Recorded::Message(serde_json::from_str(&raw).expect("session message is JSON"))
            }
        };
        self.events.lock_recover().push(recorded);
    }
}

pub(crate) struct LoopRun {
    pub(crate) sink: RecordingSink,
    pub(crate) commands: mpsc::Sender<NativeSessionCommand>,
    registry: NativeSessionRegistry,
    session_id: String,
    done: Receiver<()>,
}

impl LoopRun {
    pub(crate) fn send(&self, command: NativeSessionCommand) {
        self.commands
            .send(command)
            .expect("loop should still be receiving commands");
    }

    /// Wait for the loop thread to return. Panics (fails the test) on a hang.
    pub(crate) fn finish(&self) {
        self.done
            .recv_timeout(LOOP_TIME_LIMIT)
            .expect("session loop did not return within the time limit");
    }
}

fn next_session_id(label: &str) -> String {
    format!(
        "loop-test-{label}-{}-{}",
        std::process::id(),
        SESSION_SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

fn new_state() -> Arc<Mutex<NativeSessionState>> {
    Arc::new(Mutex::new(NativeSessionState {
        buffered_messages: Vec::new(),
        connection_state: "connecting".to_string(),
        stream_id: Some("stream-1".to_string()),
        sandbox_start: SandboxStart::Unmanaged,
    }))
}

/// Registers the session the way `create_native_session` does, so the test
/// can check the loop removes it on the way out.
fn register(registry: &NativeSessionRegistry, session_id: &str, host: &BackendHostConnection) {
    let (command_sender, _receiver) = channel(NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY);
    insert_native_session(
        registry,
        session_id,
        NativeSessionHandle {
            command_sender,
            host: host.clone(),
            state: new_state(),
        },
    );
}

fn local_host(protocol: &str) -> BackendHostConnection {
    BackendHostConnection {
        agent_forwarding: false,
        auth_method: "none".to_string(),
        environment: None,
        host_key_policy: None,
        hostname: "127.0.0.1".to_string(),
        jump_host: None,
        known_host_algorithm: None,
        known_host_public_key: None,
        password: String::new(),
        passphrase: String::new(),
        port: 22,
        private_key_path: String::new(),
        protocol: protocol.to_string(),
        sandbox_conversation: None,
        sftp_root: None,
        username: "loop-test".to_string(),
    }
}

fn shell_spec(
    script: &str,
    exit_label: &str,
    prompt_responses: Vec<PromptResponse>,
    cleanup_dir: Option<PathBuf>,
) -> ExternalCommandSessionSpec {
    let mut command = CommandBuilder::new("/bin/sh");
    command.arg("-c");
    command.arg(script);
    command.cwd(env::temp_dir());
    ExternalCommandSessionSpec {
        command,
        exit_label: exit_label.to_string(),
        prompt_responses,
        cleanup_dir,
    }
}

fn start_external(
    spec: Result<ExternalCommandSessionSpec, String>,
    close_probe: Option<CloseProbe>,
) -> LoopRun {
    let sink = RecordingSink::new(close_probe);
    let registry = NativeSessionRegistry::default();
    let session_id = next_session_id("external");
    let host = local_host("localShell");
    register(&registry, &session_id, &host);
    let (commands, receiver) = mpsc::channel();
    let (done_sender, done) = mpsc::channel();
    {
        let sink = sink.clone();
        let registry = registry.clone();
        let session_id = session_id.clone();
        thread::spawn(move || {
            run_external_command_session_loop_with_spec(
                sink,
                registry,
                NativeForwardRegistry::default(),
                session_id,
                new_state(),
                host,
                receiver,
                move |_, _| spec,
            );
            let _ = done_sender.send(());
        });
    }
    LoopRun {
        sink,
        commands,
        registry,
        session_id,
        done,
    }
}

pub(crate) fn start_jump(host: BackendHostConnection, close_probe: Option<CloseProbe>) -> LoopRun {
    let sink = RecordingSink::new(close_probe);
    let registry = NativeSessionRegistry::default();
    let session_id = next_session_id("jump");
    register(&registry, &session_id, &host);
    let (commands, receiver) = mpsc::channel();
    let (done_sender, done) = mpsc::channel();
    {
        let sink = sink.clone();
        let registry = registry.clone();
        let session_id = session_id.clone();
        thread::spawn(move || {
            run_jump_host_session_loop(
                sink,
                registry,
                NativeForwardRegistry::default(),
                session_id,
                new_state(),
                host,
                receiver,
            );
            let _ = done_sender.send(());
        });
    }
    LoopRun {
        sink,
        commands,
        registry,
        session_id,
        done,
    }
}

pub(crate) fn assert_torn_down(run: &LoopRun) {
    assert!(
        get_native_session(&run.registry, &run.session_id).is_none(),
        "the loop should remove its session from the registry"
    );
    let timeline = run.sink.timeline();
    assert_eq!(
        timeline.iter().rev().take(2).cloned().collect::<Vec<_>>(),
        vec!["close".to_string(), "status:disconnected".to_string()],
        "a session must end with disconnected then close; got {timeline:?}"
    );
}

fn temp_cleanup_dir(label: &str) -> PathBuf {
    let dir = env::temp_dir().join(next_session_id(label));
    fs::create_dir_all(&dir).expect("cleanup dir should be created");
    dir
}

/// A port nothing listens on, so `ssh` fails at connect without any network
/// traffic beyond loopback.
fn closed_loopback_port() -> u16 {
    TcpListener::bind(("127.0.0.1", 0))
        .expect("ephemeral port should bind")
        .local_addr()
        .expect("listener has an address")
        .port()
}

// ---- external-command loop -------------------------------------------------

#[test]
fn opening_a_session_replays_buffered_events_before_live_pty_output() {
    struct StartupSink {
        state: Arc<Mutex<NativeSessionState>>,
        recording: RecordingSink,
    }

    impl SessionEventSink for StartupSink {
        fn emit_stream_event(&self, event: SessionStreamEvent) {
            // A producer needs this lock before it can send a live event.
            assert!(
                self.state.try_lock().is_err(),
                "startup must exclude live emitters"
            );
            self.recording.emit_stream_event(event);
        }
    }

    let registry = NativeSessionRegistry::default();
    let session_id = next_session_id("startup");
    let (command_sender, _receiver) = channel(NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY);
    let state = Arc::new(Mutex::new(NativeSessionState {
        buffered_messages: vec![encode_session_message(
            "data",
            json!({ "data": "prompt> " }),
        )],
        connection_state: "connecting".to_string(),
        stream_id: None,
        sandbox_start: SandboxStart::Unmanaged,
    }));
    insert_native_session(
        &registry,
        &session_id,
        NativeSessionHandle {
            command_sender,
            host: local_host("localShell"),
            state: state.clone(),
        },
    );
    let sink = StartupSink {
        state: state.clone(),
        recording: RecordingSink::new(None),
    };

    let opened = open_native_session_stream(&sink, &registry, &session_id).expect("stream opens");
    set_native_session_connection_state(&sink.recording, &session_id, &state, "connected");

    assert_eq!(
        state.lock_recover().stream_id.as_deref(),
        Some(opened.stream_id.as_str())
    );
    assert_eq!(
        sink.recording.timeline(),
        ["status:connecting", "data", "status:connected"]
    );
    assert_eq!(sink.recording.output(), "prompt> ");
}

#[test]
fn short_sandbox_process_waits_for_attachment_then_reports_its_output() {
    let registry = NativeSessionRegistry::default();
    let id = next_session_id("sandbox-check");
    let host = local_host("sandbox-check");
    let (command_sender, _receiver) = channel(NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY);
    let signal = Arc::new(Condvar::new());
    let state = Arc::new(Mutex::new(NativeSessionState {
        connection_state: "connecting".to_string(),
        sandbox_start: SandboxStart::Waiting(signal.clone()),
        ..NativeSessionState::default()
    }));
    insert_native_session(
        &registry,
        &id,
        NativeSessionHandle {
            command_sender,
            host: host.clone(),
            state: state.clone(),
        },
    );
    assert!(matches!(
        state.lock_recover().sandbox_start,
        SandboxStart::Waiting(_)
    ));
    let sink = RecordingSink::new(None);
    open_native_session_stream(&sink, &registry, &id).expect("attach opens the gate");
    assert!(wait_for_sandbox_stream(
        &registry,
        &id,
        &state,
        &signal,
        Duration::ZERO
    ));

    let (_commands, receiver) = mpsc::channel();
    run_external_command_session_loop_with_spec(
        sink.clone(),
        registry.clone(),
        NativeForwardRegistry::default(),
        id.clone(),
        state,
        host,
        receiver,
        |_, _| {
            Ok(shell_spec(
                "printf 'Sandbox ready'",
                "Sandbox check",
                Vec::new(),
                None,
            ))
        },
    );
    assert_eq!(sink.output(), "Sandbox ready");
    assert_eq!(
        sink.timeline(),
        [
            "status:connecting",
            "status:connected",
            "data",
            "status:disconnected",
            "close"
        ]
    );
    assert!(get_native_session(&registry, &id).is_none());
}

#[test]
fn expired_sandbox_attachment_removes_the_unstarted_session() {
    let registry = NativeSessionRegistry::default();
    let id = next_session_id("sandbox-abandoned");
    let (command_sender, _receiver) = channel(NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY);
    let signal = Arc::new(Condvar::new());
    insert_native_session(
        &registry,
        &id,
        NativeSessionHandle {
            command_sender,
            host: local_host("sandbox-open"),
            state: Arc::new(Mutex::new(NativeSessionState {
                sandbox_start: SandboxStart::Waiting(signal.clone()),
                ..NativeSessionState::default()
            })),
        },
    );
    // Model an opener that fetched its handle immediately before timeout.
    let stale = get_native_session(&registry, &id).expect("registered session");
    assert!(!wait_for_sandbox_stream(
        &registry,
        &id,
        &stale.state,
        &signal,
        Duration::ZERO
    ));
    assert!(get_native_session(&registry, &id).is_none());
    let sink = RecordingSink::new(None);
    assert!(attach_native_session_stream(&sink, &stale, &id).is_err());
    assert!(sink.timeline().is_empty());
}

#[test]
fn external_loop_streams_output_and_ends_cleanly_when_the_command_exits() {
    let run = start_external(
        Ok(shell_spec(
            "printf 'hello-from-loop'",
            "Test command",
            Vec::new(),
            None,
        )),
        None,
    );
    run.finish();

    assert!(run.sink.output().contains("hello-from-loop"));
    assert_eq!(
        run.sink.statuses(),
        vec!["connected".to_string(), "disconnected".to_string()]
    );
    assert!(run.sink.errors().is_empty(), "{:?}", run.sink.errors());
    assert_torn_down(&run);
}

#[test]
fn external_loop_executes_a_command_typed_into_a_real_shell() {
    let run = start_external(
        Ok(shell_spec(
            "stty -echo; printf 'ready> '; exec env -i PATH=/usr/bin:/bin /bin/sh -s",
            "Test command",
            Vec::new(),
            None,
        )),
        None,
    );
    run.sink.wait_for_output("ready> ");
    for key in "printf '%s%s\\n' native- shell-ok; exit\r".chars() {
        run.send(NativeSessionCommand::Input(key.to_string()));
    }
    run.finish();

    assert!(
        run.sink.output().contains("native-shell-ok"),
        "{:?}",
        run.sink.output()
    );
    assert!(run.sink.errors().is_empty(), "{:?}", run.sink.errors());
    assert_torn_down(&run);
}

#[test]
fn external_loop_passes_terminal_control_bytes_to_a_raw_pty() {
    let run = start_external(
        Ok(shell_spec(
            "stty raw -echo; printf 'key-probe-ready'; od -An -tx1 -N 4",
            "Key probe",
            Vec::new(),
            None,
        )),
        None,
    );
    run.sink.wait_for_output("key-probe-ready");
    run.send(NativeSessionCommand::Input("\x1b[A\x03".to_string()));
    run.finish();

    let output = run.sink.output();
    let bytes: Vec<_> = output
        .split_once("key-probe-ready")
        .expect("key probe banner")
        .1
        .split_whitespace()
        .collect();
    assert_eq!(bytes, ["1b", "5b", "41", "03"]);
    assert!(run.sink.errors().is_empty(), "{:?}", run.sink.errors());
    assert_torn_down(&run);
}

#[test]
#[ignore = "requires OpenCode and Cursor Agent CLI installed"]
fn external_loop_runs_installed_agent_clis() {
    let root = temp_cleanup_dir("agent-cli");
    let mut spec = shell_spec(
        "stty -echo; printf 'agent-cli-ready'; exec env -i PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin HOME=\"$PWD\" TERM=xterm-256color AGENT_CLI_CREDENTIAL_STORE=file /bin/sh -s",
        "Agent CLI smoke test",
        Vec::new(),
        Some(root.clone()),
    );
    spec.command.cwd(root);
    let run = start_external(Ok(spec), None);
    run.sink.wait_for_output("agent-cli-ready");
    run.send(NativeSessionCommand::Input(
        "opencode --version && cursor-agent --version && printf '%s%s' agent-clis- ready; exit\r"
            .to_string(),
    ));
    run.finish();

    assert!(
        run.sink.output().contains("agent-clis-ready"),
        "{:?}",
        run.sink.output()
    );
    assert!(run.sink.errors().is_empty(), "{:?}", run.sink.errors());
    assert_torn_down(&run);
}

fn start_isolated_agent_cli(label: &str, command: &str) -> LoopRun {
    let root = temp_cleanup_dir("agent-tui");
    let script = format!(
        concat!(
            "exec env -i PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin ",
            "HOME=\"$PWD\" TERM=xterm-256color COLORTERM=truecolor LANG=en_US.UTF-8 ",
            "OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_DEFAULT_PLUGINS=1 ",
            "AGENT_CLI_CREDENTIAL_STORE=file CURSOR_NO_AUTO_UPDATE=1 NO_OPEN_BROWSER=1 ",
            "/bin/sh -c {}",
        ),
        shell_quote(&format!(
            "{command}; status=$?; printf 'shell-returned:%s:%s:end\\n' \"$status\" \"$(stty size)\"; exit \"$status\""
        )),
    );
    let mut spec = shell_spec(&script, label, Vec::new(), Some(root.clone()));
    spec.command.cwd(root);
    start_external(Ok(spec), None)
}

#[test]
#[ignore = "interactive UI landmarks verified with OpenCode 2.5.1"]
fn external_loop_runs_interactive_opencode_and_returns_to_the_shell() {
    let run = start_isolated_agent_cli("OpenCode TUI", "opencode --standalone");
    run.sink.wait_for_output("ctrl+p");
    assert!(run.sink.output().contains("\x1b[?1049h"));

    // Type into the real composer without submitting a request to a provider.
    let marker = "terminal-input-probe";
    run.send(NativeSessionCommand::Input(marker.to_string()));
    run.sink.wait_for_output(marker);
    run.send(NativeSessionCommand::Resize { cols: 80, rows: 22 });
    // First Ctrl+C clears the composer. A second on an empty prompt exits.
    let before_clear = run.sink.output().len();
    run.send(NativeSessionCommand::Input("\x03".to_string()));
    run.sink.wait_for_output_after(before_clear, "Ask anything");
    run.send(NativeSessionCommand::Input("\x03".to_string()));
    run.finish();

    assert!(run.sink.output().contains("\x1b[?1049l"));
    assert!(run.sink.output().contains("shell-returned:0:22 80:end"));
    assert!(run.sink.errors().is_empty(), "{:?}", run.sink.errors());
    assert_torn_down(&run);
}

#[test]
#[ignore = "login screen landmark verified with Cursor Agent 2026.12.15-99da7c2"]
fn external_loop_runs_cursor_agent_login_screen_and_returns_to_the_shell() {
    let run = start_isolated_agent_cli("Cursor Agent TUI", "cursor-agent");
    run.sink.wait_for_output("Press any key to log in");

    run.send(NativeSessionCommand::Resize { cols: 80, rows: 22 });
    // Ctrl+C exits the unauthenticated screen without initiating a browser login.
    run.send(NativeSessionCommand::Input("\x03".to_string()));
    run.finish();

    assert!(run.sink.output().contains("shell-returned:0:22 80:end"));
    assert!(run.sink.errors().is_empty(), "{:?}", run.sink.errors());
    assert_torn_down(&run);
}

#[test]
fn external_loop_applies_resize_to_the_pty() {
    let run = start_external(
        Ok(shell_spec(
            "printf 'ready> '; read -r _; printf 'size:%s:end' \"$(stty size)\"",
            "Test command",
            Vec::new(),
            None,
        )),
        None,
    );
    run.sink.wait_for_output("ready> ");
    run.send(NativeSessionCommand::Resize {
        cols: 101,
        rows: 37,
    });
    run.send(NativeSessionCommand::Input("\n".to_string()));
    run.finish();

    assert!(
        run.sink.output().contains("size:37 101:end"),
        "{:?}",
        run.sink.output()
    );
    assert_torn_down(&run);
}

#[test]
fn external_loop_close_command_stops_a_running_process() {
    let run = start_external(
        Ok(shell_spec(
            "printf 'ready> '; sleep 30",
            "Test command",
            Vec::new(),
            None,
        )),
        None,
    );
    run.sink.wait_for_output("ready> ");
    run.send(NativeSessionCommand::Close);
    run.finish();

    assert!(run.sink.errors().is_empty(), "{:?}", run.sink.errors());
    assert_torn_down(&run);
}

#[test]
fn external_loop_reports_a_failed_exit_with_the_spec_exit_label() {
    let run = start_external(
        Ok(shell_spec("exit 3", "Test command", Vec::new(), None)),
        None,
    );
    run.finish();

    let errors = run.sink.errors();
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert!(
        errors[0].starts_with("Test command exited with code"),
        "{errors:?}"
    );
    assert_eq!(
        run.sink.statuses(),
        vec![
            "connected".to_string(),
            "error".to_string(),
            "disconnected".to_string()
        ]
    );
    assert_torn_down(&run);
}

#[test]
fn external_loop_reports_a_spec_failure_without_starting() {
    let run = start_external(Err("spec refused".to_string()), None);
    run.finish();

    assert_eq!(run.sink.errors(), vec!["spec refused".to_string()]);
    assert_eq!(
        run.sink.statuses(),
        vec!["error".to_string(), "disconnected".to_string()]
    );
    assert_torn_down(&run);
}

#[test]
fn external_loop_without_prompt_responses_does_not_answer_password_prompts() {
    // Local reader: the prompt goes unanswered until the test types a reply.
    let run = start_external(
        Ok(shell_spec(
            "printf 'Password: '; read -r line; printf 'got:%s:end' \"$line\"",
            "Test command",
            Vec::new(),
            None,
        )),
        None,
    );
    run.sink.wait_for_output("Password: ");
    // Give an answering reader time to (wrongly) answer before the test does.
    thread::sleep(Duration::from_millis(300));
    run.send(NativeSessionCommand::Input("from-user\n".to_string()));
    run.finish();

    assert!(
        run.sink.output().contains("got:from-user:end"),
        "{:?}",
        run.sink.output()
    );
}

#[test]
fn external_loop_with_prompt_responses_answers_password_prompts() {
    // Jump reader: the loop answers the prompt itself.
    let run = start_external(
        Ok(shell_spec(
            "printf 'Password: '; read -r line; printf 'got:%s:end' \"$line\"",
            "Test command",
            vec![PromptResponse {
                kind: PromptResponseKind::Password,
                value: "from-loop".to_string(),
            }],
            None,
        )),
        None,
    );
    run.finish();

    assert!(
        run.sink.output().contains("got:from-loop:end"),
        "{:?}",
        run.sink.output()
    );
    assert_torn_down(&run);
}

#[test]
fn external_loop_removes_its_cleanup_dir_before_the_close_event() {
    let cleanup_dir = temp_cleanup_dir("external-cleanup");
    let probe_dir = cleanup_dir.clone();
    let run = start_external(
        Ok(shell_spec(
            "printf done",
            "Test command",
            Vec::new(),
            Some(cleanup_dir.clone()),
        )),
        Some(Arc::new(move || probe_dir.exists())),
    );
    run.finish();

    assert_eq!(
        *run.sink.close_probe_result.lock_recover(),
        Some(false),
        "the external loop removes cleanup_dir before it sends close"
    );
    assert!(!cleanup_dir.exists());
    assert_torn_down(&run);
}

// ---- jump-host loop --------------------------------------------------------

/// Both hops are pinned (with a placeholder key) so the config builder does not
/// consult the durable host-key store, which only Tauri setup publishes. The
/// key is never checked: nothing listens on either port.
fn pinned(mut host: BackendHostConnection) -> BackendHostConnection {
    host.known_host_algorithm = Some("ssh-ed25519".to_string());
    host.known_host_public_key = Some("AAAATEST".to_string());
    host
}

fn unreachable_jump_host(target_port: u16, jump_port: u16) -> BackendHostConnection {
    let mut jump = local_host("ssh");
    jump.port = u32::from(jump_port);
    jump.username = "loop-test-jump".to_string();
    let mut target = local_host("ssh");
    target.port = u32::from(target_port);
    target.jump_host = Some(Box::new(pinned(jump)));
    pinned(target)
}

/// The jump loop's session directory has a random name. Its `ssh_config`
/// names the unique closed port, which identifies the directory on disk.
fn jump_session_dir_exists(target_port: u16) -> bool {
    let Ok(root) = native_ssh_session_root() else {
        return false;
    };
    let Ok(entries) = fs::read_dir(root) else {
        return false;
    };
    let needle = format!("Port {target_port}\n");
    entries.flatten().any(|entry| {
        let name = entry.file_name();
        name.to_string_lossy().starts_with(NATIVE_SSH_DIR_PREFIX)
            && fs::read_to_string(entry.path().join("ssh_config"))
                .map(|config| config.contains(&needle))
                .unwrap_or(false)
    })
}

#[test]
fn jump_loop_reports_a_failed_ssh_and_removes_its_dir_after_the_close_event() {
    let target_port = closed_loopback_port();
    let jump_port = closed_loopback_port();
    let run = start_jump(
        unreachable_jump_host(target_port, jump_port),
        Some(Arc::new(move || jump_session_dir_exists(target_port))),
    );
    run.finish();

    let errors = run.sink.errors();
    assert!(
        errors
            .iter()
            .any(|error| error.starts_with("SSH session exited with code")),
        "{errors:?}"
    );
    assert_eq!(
        run.sink.statuses().first().map(String::as_str),
        Some("connected"),
        "the jump loop reports connected once ssh is spawned"
    );
    assert_eq!(
        *run.sink.close_probe_result.lock_recover(),
        Some(true),
        "the jump loop removes its session dir only after it sends close"
    );
    assert!(!jump_session_dir_exists(target_port));
    assert_torn_down(&run);
}

#[test]
fn jump_loop_close_command_ends_the_session() {
    // ssh may still be connecting or already failed; either way Close must
    // end the loop within the time limit and tear down in order.
    let target_port = closed_loopback_port();
    let jump_port = closed_loopback_port();
    let run = start_jump(unreachable_jump_host(target_port, jump_port), None);
    // The loop may already have ended on its own; a refused send is fine.
    let _ = run.commands.send(NativeSessionCommand::Close);
    run.finish();

    assert_torn_down(&run);
    assert!(!jump_session_dir_exists(target_port));
}

// ---- exit races (found in review of #483) ----------------------------------

/// The process writes a lot and exits at once. Everything it wrote must reach
/// the UI: seeing the exit first must not end the session before the reader
/// has drained the PTY.
#[test]
fn external_loop_delivers_all_output_of_a_command_that_exits_at_once() {
    const BYTES: usize = 200_000;
    for attempt in 0..5 {
        let run = start_external(
            Ok(shell_spec(
                &format!("head -c {BYTES} /dev/zero | tr '\\0' 'x'"),
                "Test command",
                Vec::new(),
                None,
            )),
            None,
        );
        run.finish();
        let received = run
            .sink
            .output()
            .bytes()
            .filter(|byte| *byte == b'x')
            .count();
        assert_eq!(received, BYTES, "attempt {attempt}: output was cut short");
        assert!(run.sink.errors().is_empty(), "{:?}", run.sink.errors());
        assert_torn_down(&run);
    }
}

/// A failed exit must be reported even when the reader sees end-of-file
/// before the loop reads the exit status.
#[test]
fn external_loop_always_reports_a_failed_exit() {
    for attempt in 0..40 {
        let run = start_external(
            Ok(shell_spec(
                "printf x; exit 3",
                "Test command",
                Vec::new(),
                None,
            )),
            None,
        );
        run.finish();
        let errors = run.sink.errors();
        assert_eq!(errors.len(), 1, "attempt {attempt}: {errors:?}");
        assert!(
            errors[0].starts_with("Test command exited with code"),
            "attempt {attempt}: {errors:?}"
        );
        assert_torn_down(&run);
    }
}

/// A clean exit must not be reported as an error, whichever of the reader's
/// end and the exit status the loop sees first.
#[test]
fn external_loop_never_reports_a_clean_exit_as_an_error() {
    for attempt in 0..40 {
        let run = start_external(
            Ok(shell_spec("printf x", "Test command", Vec::new(), None)),
            None,
        );
        run.finish();
        assert!(
            run.sink.errors().is_empty(),
            "attempt {attempt}: {:?}",
            run.sink.errors()
        );
        assert!(run.sink.output().contains('x'), "attempt {attempt}");
    }
}

#[test]
fn a_refused_sandbox_conversation_says_why() {
    let label = sandbox_session::CONVERSATION_LABEL;
    for (code, words) in [
        (2, "did not accept"),
        (80, "no longer has this conversation"),
        (81, "different folder"),
        (82, "is gone"),
        (83, "not available"),
    ] {
        let status = ExitStatus::with_exit_code(code);
        assert!(pty_exit_failure_message(label, &status).contains(words));
        // The same code from an ordinary shell keeps its plain message.
        assert_eq!(
            pty_exit_failure_message("Local shell", &status),
            format!("Local shell exited with code {code}.")
        );
    }
    assert_eq!(
        pty_exit_failure_message(label, &ExitStatus::with_exit_code(1)),
        "Sandbox conversation exited with code 1."
    );
}

#[test]
fn exit_failure_message_names_the_code_or_the_signal() {
    assert_eq!(
        pty_exit_failure_message("Local shell", &ExitStatus::with_exit_code(3)),
        "Local shell exited with code 3."
    );
    assert_eq!(
        pty_exit_failure_message("SSH session", &ExitStatus::with_signal("Terminated: 15")),
        "SSH session was stopped by a signal (Terminated: 15)."
    );
}

#[test]
fn input_failure_after_the_session_started_ending_is_not_reported() {
    let error = "write failed".to_string();
    assert_eq!(
        ignore_once_ending(error.clone(), None, None),
        Err(error.clone())
    );
    assert_eq!(
        ignore_once_ending(error.clone(), Some(Instant::now()), None),
        Ok(())
    );
    assert_eq!(
        ignore_once_ending(error, None, Some(Instant::now())),
        Ok(())
    );
}

#[test]
fn session_end_message_covers_each_way_a_session_ends() {
    let failed = ExitStatus::with_exit_code(3);
    let clean = ExitStatus::with_exit_code(0);
    let end =
        |status: Option<&ExitStatus>, reader_error: Option<&str>, reader_done, closed_by_ui| {
            pty_session_end_failure(
                "Test command",
                status,
                reader_error.map(str::to_string),
                reader_done,
                closed_by_ui,
            )
        };

    assert_eq!(
        end(Some(&failed), Some("EIO"), true, false).as_deref(),
        Some("Test command exited with code 3.")
    );
    // A read error after the exit is the PTY closing.
    assert_eq!(end(Some(&clean), Some("EIO"), true, false), None);
    assert_eq!(end(Some(&clean), None, true, false), None);
    // A read error with the process still running is reported.
    assert_eq!(end(None, Some("EIO"), true, false).as_deref(), Some("EIO"));
    // Output ended, no exit, nobody closed it: explained, not silent.
    assert_eq!(
        end(None, None, true, false).as_deref(),
        Some("Test command stopped sending output but did not exit, so the session was closed.")
    );
    // Closed from the UI: not an error.
    assert_eq!(end(None, None, true, true), None);
    assert_eq!(end(None, None, false, true), None);
}

/// Closing a running session from the UI is not an error.
#[test]
fn external_loop_close_from_the_ui_reports_no_error() {
    let run = start_external(
        Ok(shell_spec(
            "printf 'ready> '; sleep 30",
            "Test command",
            Vec::new(),
            None,
        )),
        None,
    );
    run.sink.wait_for_output("ready> ");
    run.send(NativeSessionCommand::Close);
    run.finish();
    assert!(run.sink.errors().is_empty(), "{:?}", run.sink.errors());
    assert_torn_down(&run);
}

/// The time from sending a key to its echo leaving the loop. The loop used to
/// hold every echo for a 12 ms window, usually after waiting for its next
/// 12 ms poll to notice it. The fastest of several keys is compared, so a busy
/// test machine is unlikely to fail this.
#[test]
fn a_typed_key_is_echoed_without_waiting_for_a_poll() {
    let run = start_external(
        Ok(shell_spec(
            "printf ready; exec cat",
            "Local shell",
            Vec::new(),
            None,
        )),
        None,
    );
    run.sink.wait_for_output("ready");

    let mut fastest = LOOP_TIME_LIMIT;
    for _ in 0..20 {
        // A quiet spell first, as between two typed keys.
        thread::sleep(Duration::from_millis(40));
        let before = run.sink.output().len();
        let sent = Instant::now();
        run.send(NativeSessionCommand::Input("a".to_string()));
        while run.sink.output().len() == before {
            assert!(sent.elapsed() < LOOP_TIME_LIMIT, "the key was never echoed");
            thread::sleep(Duration::from_micros(200));
        }
        fastest = fastest.min(sent.elapsed());
    }
    assert!(
        fastest < Duration::from_millis(12),
        "the fastest echo took {fastest:?}"
    );

    run.send(NativeSessionCommand::Close);
    run.finish();
    assert_torn_down(&run);
}

/// A command that prints without pause must not reach the webview faster than
/// the per-window limit: nothing there can push back, so the loop has to.
#[test]
fn a_flood_of_output_stays_within_the_limit_per_window() {
    let run = start_external(
        Ok(shell_spec("exec yes", "Local shell", Vec::new(), None)),
        None,
    );
    run.sink.wait_for_output("y");
    let started = Instant::now();
    let before = run.sink.events().len();
    thread::sleep(Duration::from_millis(600));
    let events = run.sink.events();
    let elapsed = started.elapsed();
    run.send(NativeSessionCommand::Close);
    run.finish();
    assert_torn_down(&run);

    let emits = events.len() - before;
    let windows = elapsed.as_millis() as usize / NATIVE_OUTPUT_COALESCE_WINDOW_MS as usize;
    // Holding back must not turn into stalling, so the flood has to keep coming.
    assert!(
        emits >= windows / 4,
        "only {emits} emits in {windows} windows of output"
    );
    assert!(
        emits <= windows + 2,
        "{emits} emits in {windows} windows of output"
    );
    for event in &events {
        if let Recorded::Message(value) = event {
            let bytes = value["data"].as_str().map_or(0, str::len);
            assert!(
                bytes <= PTY_OUTPUT_MAX_BYTES_PER_WINDOW,
                "one emit carried {bytes} bytes"
            );
        }
    }
}

/// Closing a tab in the middle of a flood must end the session: the reader is
/// then blocked on a full queue, and on macOS the killed process cannot finish
/// exiting until someone reads what it wrote.
#[test]
fn closing_during_a_flood_ends_the_session() {
    for _ in 0..5 {
        let run = start_external(
            Ok(shell_spec("exec yes", "Local shell", Vec::new(), None)),
            None,
        );
        run.sink.wait_for_output("y");
        thread::sleep(Duration::from_millis(60));
        run.send(NativeSessionCommand::Close);
        run.finish();
        assert!(run.sink.errors().is_empty(), "{:?}", run.sink.errors());
        assert_torn_down(&run);
    }
}

/// A paste into a program that is printing and not reading must neither stall
/// the session nor lose a byte: the loop has to keep taking the output, or the
/// program never gets to reading its input.
#[test]
fn a_large_paste_during_heavy_output_arrives_whole() {
    let run = start_external(
        Ok(shell_spec(
            "stty raw -echo; printf ready; yes | head -c 2000000; \
             printf 'read:'; head -c 200000 | wc -c; sleep 30",
            "Local shell",
            Vec::new(),
            None,
        )),
        None,
    );
    run.sink.wait_for_output("ready");
    run.send(NativeSessionCommand::Input("z".repeat(200_000)));
    run.sink.wait_for_output("read:");
    run.sink.wait_for_output("200000");
    run.send(NativeSessionCommand::Close);
    run.finish();
    assert!(run.sink.errors().is_empty(), "{:?}", run.sink.errors());
    assert_torn_down(&run);
}

/// Closing the tab works even while the program never reads what was pasted.
#[test]
fn closing_ends_a_session_whose_program_ignores_a_large_paste() {
    let run = start_external(
        Ok(shell_spec(
            "stty raw -echo; printf ready; exec yes",
            "Local shell",
            Vec::new(),
            None,
        )),
        None,
    );
    run.sink.wait_for_output("ready");
    run.send(NativeSessionCommand::Input("z".repeat(200_000)));
    thread::sleep(Duration::from_millis(200));
    run.send(NativeSessionCommand::Close);
    run.finish();
    assert_torn_down(&run);
}

/// Input goes out in order and whole, and a failed write is told to the next.
#[test]
fn queued_input_keeps_its_order_and_reports_a_failed_write() {
    struct Program {
        received: Arc<Mutex<Vec<u8>>>,
        limit: usize,
    }
    impl Write for Program {
        fn write(&mut self, input: &[u8]) -> io::Result<usize> {
            let mut received = self.received.lock_recover();
            if received.len() + input.len() > self.limit {
                return Err(io::Error::other("the program is gone"));
            }
            received.extend_from_slice(input);
            Ok(input.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let received = Arc::new(Mutex::new(Vec::new()));
    let expected: Vec<u8> = (0..20_000)
        .flat_map(|index| format!("{index};").into_bytes())
        .collect();
    let mut queue = PtyInputQueue::spawn(Box::new(Program {
        received: received.clone(),
        limit: expected.len(),
    }));
    for part in expected.chunks(7_001) {
        queue
            .write_all(part)
            .expect("the queue takes input at once");
    }
    let deadline = Instant::now() + LOOP_TIME_LIMIT;
    while received.lock_recover().len() < expected.len() {
        assert!(Instant::now() < deadline, "the input never arrived");
        thread::sleep(Duration::from_millis(2));
    }
    assert!(
        *received.lock_recover() == expected,
        "the input changed on the way"
    );

    let error = loop {
        if let Err(error) = queue.write_all(b"x") {
            break error;
        }
        assert!(
            Instant::now() < deadline,
            "the failed write was never reported"
        );
        thread::sleep(Duration::from_millis(2));
    };
    assert_eq!(error.to_string(), "the program is gone");
}

/// Input past the limit ends the session, and its process with it.
#[test]
fn too_much_waiting_input_ends_the_session_and_its_process() {
    let run = start_external(
        Ok(shell_spec(
            "stty raw -echo; printf 'pid:%s;' $$; exec sleep 60",
            "Local shell",
            Vec::new(),
            None,
        )),
        None,
    );
    run.sink.wait_for_output(";");
    let output = run.sink.output();
    let pid = output
        .split("pid:")
        .nth(1)
        .and_then(|rest| rest.split(';').next())
        .expect("the script prints its process id")
        .to_string();
    run.send(NativeSessionCommand::Input(
        "z".repeat(PTY_INPUT_BACKLOG_MAX_BYTES + 100_000),
    ));
    run.send(NativeSessionCommand::Input("z".to_string()));
    run.finish();
    assert_eq!(
        run.sink.errors(),
        vec!["Too much input is waiting for the program in this session.".to_string()]
    );
    let alive = Command::new("kill")
        .args(["-0", &pid])
        .stderr(Stdio::null())
        .status()
        .expect("kill should run")
        .success();
    assert!(!alive, "process {pid} is still running");
}
