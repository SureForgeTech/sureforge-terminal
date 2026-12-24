use super::*;
#[cfg(target_os = "macos")]
use std::ffi::c_void;
#[cfg(unix)]
use std::os::unix::{
    ffi::{OsStrExt, OsStringExt},
    fs::{MetadataExt, PermissionsExt},
};
use std::{
    collections::HashSet,
    env,
    ffi::{c_int, OsString},
    fs,
    io::{Read, Write},
    net::{Shutdown, TcpListener, TcpStream},
    ops::Deref,
    path::{Path, PathBuf},
    process::{self, Child as ProcessChild, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex as StdMutex, OnceLock,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::mpsc::channel;

const FIXTURE_TIMEOUT: Duration = Duration::from_secs(15);
const FIXTURE_POLL_INTERVAL: Duration = Duration::from_millis(50);
#[cfg(unix)]
const FIXTURE_REAPER_TIMEOUT: Duration = Duration::from_secs(5);
const FIXTURE_OWNER_LOCK: &str = ".owner.lock";
#[cfg(unix)]
const FIXTURE_REAPER_LOCK: &str = ".terminal-workspace-native-transport-reaper.lock";
#[cfg(unix)]
const TRANSPORT_FIXTURE_PREFIX: &str = "terminal-workspace-native-transport-";
#[cfg(unix)]
const OPENSSH_CONCURRENT_WRITES: usize = 12;

struct TestSshd {
    child: ProcessChild,
}

impl Drop for TestSshd {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct TestHttpServer {
    port: u16,
    join_handle: Option<JoinHandle<()>>,
    shutdown: std::sync::mpsc::Sender<()>,
}

impl Drop for TestHttpServer {
    fn drop(&mut self) {
        let _ = self.shutdown.send(());
        if let Some(join_handle) = self.join_handle.take() {
            let _ = join_handle.join();
        }
    }
}

struct NativeTransportFixture {
    _jump_sshd: TestSshd,
    _target_sshd: TestSshd,
    direct_host: BackendHostConnection,
    jump_target_host: BackendHostConnection,
    http_server: TestHttpServer,
    // Struct fields drop in declaration order. Keep the owner lock and root
    // alive until both sshd children and the HTTP server have stopped.
    _root: FixtureRoot,
}

struct FixtureRoot {
    path: PathBuf,
    _owner_lock: fs::File,
}

impl Deref for FixtureRoot {
    type Target = Path;

    fn deref(&self) -> &Self::Target {
        &self.path
    }
}

impl Drop for FixtureRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
        fixture_roots()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.path);
    }
}

struct ScopedEnvVar {
    key: &'static str,
    original: Option<OsString>,
}

impl ScopedEnvVar {
    fn set(key: &'static str, value: impl AsRef<std::ffi::OsStr>) -> Self {
        let original = env::var_os(key);
        env::set_var(key, value);
        Self { key, original }
    }
}

impl Drop for ScopedEnvVar {
    fn drop(&mut self) {
        if let Some(value) = self.original.take() {
            env::set_var(self.key, value);
        } else {
            env::remove_var(self.key);
        }
    }
}

impl NativeTransportFixture {
    fn new() -> Self {
        let root = make_fixture_root("transport");
        let client_key_path = root.join("client_key");
        let jump_dir = root.join("jump-sshd");
        let target_dir = root.join("target-sshd");
        let remote_root = root.join("remote-root");
        let username = env::var("USER").expect("USER should be set for native transport fixtures");
        let passphrase = "fixture-passphrase";
        let jump_port = reserve_port();
        let target_port = reserve_port();

        fs::create_dir_all(&jump_dir).expect("jump fixture dir should be created");
        fs::create_dir_all(&target_dir).expect("target fixture dir should be created");
        fs::create_dir_all(&remote_root).expect("remote root should be created");
        fs::write(remote_root.join("README.txt"), "fixture-readme\n")
            .expect("remote readme should be written");

        // A directory, a link to that directory, a link to the file and a link
        // to nothing: the listing has to tell them apart, or the file browser
        // offers to download a directory it cannot read.
        fs::create_dir_all(remote_root.join("linked-dir"))
            .expect("fixture linked directory should be created");
        std::os::unix::fs::symlink("linked-dir", remote_root.join("dir-link"))
            .expect("fixture directory link should be created");
        std::os::unix::fs::symlink("README.txt", remote_root.join("file-link"))
            .expect("fixture file link should be created");
        std::os::unix::fs::symlink("missing", remote_root.join("broken-link"))
            .expect("fixture broken link should be created");
        generate_keypair(&client_key_path, "ed25519", Some(passphrase));
        let client_public_key =
            fs::read_to_string(format!("{}.pub", client_key_path.to_string_lossy()))
                .expect("client public key should be readable");
        fs::write(jump_dir.join("authorized_keys"), &client_public_key)
            .expect("jump authorized_keys should be written");
        fs::write(target_dir.join("authorized_keys"), &client_public_key)
            .expect("target authorized_keys should be written");

        let (jump_algorithm, jump_public_key) =
            generate_host_key(&jump_dir.join("ssh_host_ed25519_key"));
        let (target_algorithm, target_public_key) =
            generate_host_key(&target_dir.join("ssh_host_ed25519_key"));
        let jump_sshd = spawn_sshd(
            &jump_dir,
            jump_port,
            &username,
            &jump_dir.join("authorized_keys"),
            &jump_dir.join("ssh_host_ed25519_key"),
        );
        let target_sshd = spawn_sshd(
            &target_dir,
            target_port,
            &username,
            &target_dir.join("authorized_keys"),
            &target_dir.join("ssh_host_ed25519_key"),
        );
        let http_server = start_http_server();

        let jump_host = BackendHostConnection {
            agent_forwarding: false,
            auth_method: "privateKey".to_string(),
            environment: Some(HashMap::from([(
                "TERMSNIP_FIXTURE".to_string(),
                "jump".to_string(),
            )])),
            host_key_policy: None,
            hostname: "127.0.0.1".to_string(),
            jump_host: None,
            known_host_algorithm: Some(jump_algorithm),
            known_host_public_key: Some(jump_public_key),
            password: String::new(),
            passphrase: passphrase.to_string(),
            port: u32::from(jump_port),
            private_key_path: client_key_path.to_string_lossy().into_owned(),
            protocol: "ssh".to_string(),
            sandbox_conversation: None,
            sftp_root: None,
            username: username.clone(),
        };
        let direct_host = BackendHostConnection {
            agent_forwarding: false,
            auth_method: "privateKey".to_string(),
            environment: Some(HashMap::from([(
                "TERMSNIP_FIXTURE".to_string(),
                "direct".to_string(),
            )])),
            host_key_policy: None,
            hostname: "127.0.0.1".to_string(),
            jump_host: None,
            known_host_algorithm: Some(target_algorithm.clone()),
            known_host_public_key: Some(target_public_key.clone()),
            password: String::new(),
            passphrase: passphrase.to_string(),
            port: u32::from(target_port),
            private_key_path: client_key_path.to_string_lossy().into_owned(),
            protocol: "ssh".to_string(),
            sandbox_conversation: None,
            sftp_root: Some(remote_root.to_string_lossy().into_owned()),
            username: username.clone(),
        };
        let jump_target_host = BackendHostConnection {
            agent_forwarding: false,
            auth_method: "privateKey".to_string(),
            environment: Some(HashMap::from([(
                "TERMSNIP_FIXTURE".to_string(),
                "jump-target".to_string(),
            )])),
            host_key_policy: None,
            hostname: "127.0.0.1".to_string(),
            jump_host: Some(Box::new(jump_host.clone())),
            known_host_algorithm: Some(target_algorithm),
            known_host_public_key: Some(target_public_key),
            password: String::new(),
            passphrase: passphrase.to_string(),
            port: u32::from(target_port),
            private_key_path: client_key_path.to_string_lossy().into_owned(),
            protocol: "ssh".to_string(),
            sandbox_conversation: None,
            sftp_root: Some(remote_root.to_string_lossy().into_owned()),
            username,
        };

        Self {
            _jump_sshd: jump_sshd,
            _target_sshd: target_sshd,
            direct_host,
            jump_target_host,
            http_server,
            _root: root,
        }
    }
}

fn fixture_roots() -> &'static StdMutex<HashSet<PathBuf>> {
    static ROOTS: OnceLock<StdMutex<HashSet<PathBuf>>> = OnceLock::new();
    ROOTS.get_or_init(|| StdMutex::new(HashSet::new()))
}

fn make_fixture_root(label: &str) -> FixtureRoot {
    let mut active_roots = fixture_roots()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    #[cfg(unix)]
    let _reaper_lock = lock_fixture_reaper().expect("fixture reaper lock should be acquired");
    #[cfg(unix)]
    sweep_fixture_roots_locked(&active_roots).expect("stale fixture roots should be swept");

    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time should be after unix epoch")
        .as_nanos();
    let root = env::temp_dir().join(format!(
        "terminal-workspace-native-{label}-{}-{suffix}",
        process::id()
    ));
    fs::create_dir_all(&root).expect("fixture root should be created");
    let owner_lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join(FIXTURE_OWNER_LOCK))
        .expect("fixture owner lock should be created");
    if let Err(error) = owner_lock.lock() {
        let _ = fs::remove_dir_all(&root);
        panic!("fixture owner lock should be acquired: {error}");
    }
    active_roots.insert(root.clone());

    FixtureRoot {
        path: root,
        _owner_lock: owner_lock,
    }
}

#[cfg(unix)]
fn lock_fixture_reaper() -> std::io::Result<fs::File> {
    let path = env::temp_dir().join(FIXTURE_REAPER_LOCK);
    if let Ok(metadata) = fs::symlink_metadata(&path) {
        if !metadata.is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "fixture reaper lock is not a regular file",
            ));
        }
    }
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    file.lock()?;
    Ok(file)
}

#[cfg(unix)]
fn sweep_fixture_roots() -> std::io::Result<()> {
    let active_roots = fixture_roots()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let _reaper_lock = lock_fixture_reaper()?;
    sweep_fixture_roots_locked(&active_roots)
}

#[cfg(unix)]
fn sweep_fixture_roots_locked(active_roots: &HashSet<PathBuf>) -> std::io::Result<()> {
    let mut roots = fs::read_dir(env::temp_dir())?
        .filter_map(Result::ok)
        .filter(|entry| {
            entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false)
                && entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(TRANSPORT_FIXTURE_PREFIX)
        })
        .map(|entry| entry.path())
        .collect::<Vec<_>>();
    roots.sort();

    for root in roots {
        if active_roots.contains(&root) {
            continue;
        }
        reap_fixture_root(&root)?;
    }

    Ok(())
}

#[cfg(unix)]
fn reap_fixture_root(root: &Path) -> std::io::Result<()> {
    let owner_lock_path = root.join(FIXTURE_OWNER_LOCK);
    let owner_lock = match fs::symlink_metadata(&owner_lock_path) {
        Ok(metadata) if metadata.is_file() => Some(
            fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&owner_lock_path)?,
        ),
        Ok(_) => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };

    let Some(owner_lock) = owner_lock else {
        // Pre-#292 roots have no owner lock. Their pid can prove only that
        // something is alive, never that it is safe to signal, so retry later.
        if embedded_sshd_pids(root).into_iter().any(process_exists) {
            return Ok(());
        }
        if matching_sshd_processes(root)?.is_empty() {
            remove_fixture_root(root)?;
        }
        return Ok(());
    };

    if owner_lock.try_lock().is_err() {
        return Ok(());
    }

    terminate_matching_sshds(root)?;
    if matching_sshd_processes(root)?.is_empty() && !has_uninspectable_live_embedded_pid(root) {
        remove_fixture_root(root)?;
    }
    Ok(())
}

#[cfg(unix)]
fn remove_fixture_root(root: &Path) -> std::io::Result<()> {
    match fs::remove_dir_all(root) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(unix)]
#[derive(Clone)]
struct SshdIdentity {
    config_path: PathBuf,
    log_path: PathBuf,
}

#[cfg(unix)]
impl SshdIdentity {
    fn expected_argv(&self) -> Vec<OsString> {
        vec![
            OsString::from("/usr/sbin/sshd"),
            OsString::from("-D"),
            OsString::from("-f"),
            self.config_path.as_os_str().to_owned(),
            OsString::from("-E"),
            self.log_path.as_os_str().to_owned(),
        ]
    }

    fn listener_title_prefix(&self) -> OsString {
        let mut prefix = OsString::from("sshd: /usr/sbin/sshd -D -f ");
        prefix.push(&self.config_path);
        prefix.push(" -E ");
        prefix.push(&self.log_path);
        prefix.push(" [listener] ");
        prefix
    }

    /// After setproctitle, /proc/<pid>/cmdline carries only the title (observed
    /// on ubuntu-latest: `["sshd: … [listener] 0 of 10-100 startups"]`); some
    /// kernels also expose the original argv slots as NUL-filled empties. Accept
    /// both: a matching title followed by nothing but empties.
    fn matches_listener_argv(&self, argv: &[OsString]) -> bool {
        argv.first().is_some_and(|title| {
            title
                .as_bytes()
                .starts_with(self.listener_title_prefix().as_bytes())
        }) && argv[1..].iter().all(|arg| arg.is_empty())
    }

    fn matches(&self, process: &ProcessArguments) -> bool {
        process.executable == "/usr/sbin/sshd"
            && (process.argv == self.expected_argv() || self.matches_listener_argv(&process.argv))
    }
}

#[cfg(unix)]
#[derive(Debug, Eq, PartialEq)]
struct ProcessArguments {
    executable: OsString,
    argv: Vec<OsString>,
}

#[cfg(unix)]
fn sshd_identities(root: &Path) -> [SshdIdentity; 2] {
    ["jump-sshd", "target-sshd"].map(|name| {
        let root = root.join(name);
        SshdIdentity {
            config_path: root.join("sshd_config"),
            log_path: root.join("sshd.log"),
        }
    })
}

#[cfg(unix)]
fn embedded_sshd_pids(root: &Path) -> Vec<c_int> {
    ["jump-sshd", "target-sshd"]
        .into_iter()
        .filter_map(|name| fs::read_to_string(root.join(name).join("sshd.pid")).ok())
        .filter_map(|pid| pid.trim().parse::<c_int>().ok())
        .filter(|pid| *pid > 0)
        .collect()
}

#[cfg(target_os = "macos")]
fn matching_sshd_processes(root: &Path) -> std::io::Result<Vec<(c_int, SshdIdentity)>> {
    let identities = sshd_identities(root);
    let output = Command::new("/bin/ps").args(["-axo", "pid="]).output()?;
    if !output.status.success() {
        return Err(std::io::Error::other(
            "could not enumerate fixture processes",
        ));
    }

    let mut matches = Vec::new();
    for pid in String::from_utf8_lossy(&output.stdout)
        .split_whitespace()
        .filter_map(|pid| pid.parse::<c_int>().ok())
    {
        let Some(process) = process_arguments(pid) else {
            continue;
        };
        for identity in &identities {
            if identity.matches(&process) {
                matches.push((pid, identity.clone()));
                break;
            }
        }
    }
    Ok(matches)
}

#[cfg(target_os = "linux")]
fn matching_sshd_processes(root: &Path) -> std::io::Result<Vec<(c_int, SshdIdentity)>> {
    let identities = sshd_identities(root);
    let mut matches = Vec::new();

    for entry in fs::read_dir("/proc")? {
        let Ok(entry) = entry else {
            continue;
        };
        let Some(pid) = entry
            .file_name()
            .to_string_lossy()
            .parse::<c_int>()
            .ok()
            .filter(|pid| *pid > 0)
        else {
            continue;
        };
        let Some(process) = process_arguments(pid) else {
            continue;
        };
        for identity in &identities {
            if identity.matches(&process) {
                matches.push((pid, identity.clone()));
                break;
            }
        }
    }

    Ok(matches)
}

#[cfg(unix)]
fn terminate_matching_sshds(root: &Path) -> std::io::Result<()> {
    for (pid, identity) in matching_sshd_processes(root)? {
        signal_if_matching(pid, &identity, 15);
    }
    if wait_for_matching_sshds_to_exit(root, FIXTURE_REAPER_TIMEOUT)? {
        return Ok(());
    }

    for (pid, identity) in matching_sshd_processes(root)? {
        signal_if_matching(pid, &identity, 9);
    }
    let _ = wait_for_matching_sshds_to_exit(root, FIXTURE_REAPER_TIMEOUT)?;
    Ok(())
}

#[cfg(unix)]
fn wait_for_matching_sshds_to_exit(root: &Path, timeout: Duration) -> std::io::Result<bool> {
    let started_at = Instant::now();
    while started_at.elapsed() < timeout {
        if matching_sshd_processes(root)?.is_empty() {
            return Ok(true);
        }
        thread::sleep(FIXTURE_POLL_INTERVAL);
    }
    Ok(matching_sshd_processes(root)?.is_empty())
}

#[cfg(unix)]
fn signal_if_matching(pid: c_int, identity: &SshdIdentity, signal: c_int) {
    // Re-reading argv immediately before kill narrows, but cannot close, this
    // check-then-signal race: the pid could still be recycled into an sshd
    // using this fixture's nanosecond-unique config and log paths between the
    // check and kill. macOS has no pidfd-style stable process handle.
    if !process_arguments(pid)
        .as_ref()
        .is_some_and(|process| identity.matches(process))
    {
        return;
    }
    unsafe {
        kill(pid, signal);
    }
}

#[cfg(unix)]
fn has_uninspectable_live_embedded_pid(root: &Path) -> bool {
    embedded_sshd_pids(root)
        .into_iter()
        .any(|pid| process_exists(pid) && process_arguments(pid).is_none())
}

#[cfg(unix)]
fn process_exists(pid: c_int) -> bool {
    if unsafe { kill(pid, 0) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() != Some(3)
}

#[cfg(target_os = "macos")]
fn process_arguments(pid: c_int) -> Option<ProcessArguments> {
    const CTL_KERN: c_int = 1;
    const KERN_PROCARGS2: c_int = 49;
    let mut mib = [CTL_KERN, KERN_PROCARGS2, pid];
    let mut buffer = vec![0u8; process_arg_max()];
    let mut buffer_len = buffer.len();
    if unsafe {
        sysctl(
            mib.as_mut_ptr(),
            mib.len() as u32,
            buffer.as_mut_ptr().cast(),
            &mut buffer_len,
            std::ptr::null_mut(),
            0,
        )
    } != 0
        || buffer_len < std::mem::size_of::<c_int>()
    {
        return None;
    }
    buffer.truncate(buffer_len);

    let argc = c_int::from_ne_bytes(buffer[..std::mem::size_of::<c_int>()].try_into().ok()?);
    if argc <= 0 {
        return None;
    }
    let executable_start = std::mem::size_of::<c_int>();
    let executable_end = buffer[executable_start..]
        .iter()
        .position(|byte| *byte == 0)?
        + executable_start;
    let executable = OsString::from_vec(buffer[executable_start..executable_end].to_vec());
    let mut cursor = executable_end + 1;
    while buffer.get(cursor) == Some(&0) {
        cursor += 1;
    }

    let mut argv = Vec::with_capacity(argc as usize);
    for _ in 0..argc {
        let end = buffer[cursor..].iter().position(|byte| *byte == 0)? + cursor;
        argv.push(OsString::from_vec(buffer[cursor..end].to_vec()));
        cursor = end + 1;
    }
    Some(ProcessArguments { executable, argv })
}

#[cfg(target_os = "linux")]
fn process_arguments(pid: c_int) -> Option<ProcessArguments> {
    let executable = fs::read_link(format!("/proc/{pid}/exe"))
        .ok()?
        .into_os_string();
    let cmdline = fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let argv = argv_from_proc_cmdline(&cmdline);
    if argv.is_empty() {
        return None;
    }
    Some(ProcessArguments { executable, argv })
}

/// Split `/proc/<pid>/cmdline` into argv. Every argument is NUL-terminated, so
/// the final NUL yields one trailing empty element that is not an argument and
/// must be dropped — but ONLY that one: a process that rewrote its title via
/// setproctitle (sshd's `sshd: … [listener]` form) leaves its original argv
/// slots NUL-filled, and those interior empties are what
/// `SshdIdentity::matches_listener_argv` counts.
#[cfg(target_os = "linux")]
fn argv_from_proc_cmdline(cmdline: &[u8]) -> Vec<OsString> {
    let mut argv = cmdline
        .split(|byte| *byte == 0)
        .map(|arg| OsString::from_vec(arg.to_vec()))
        .collect::<Vec<_>>();
    if argv.last().is_some_and(|arg| arg.is_empty()) {
        argv.pop();
    }
    argv
}

#[cfg(all(test, target_os = "linux"))]
mod proc_cmdline_tests {
    use super::argv_from_proc_cmdline;

    #[test]
    fn drops_only_the_terminating_nul() {
        let argv = argv_from_proc_cmdline(b"/usr/sbin/sshd\0-D\0-f\0/x/sshd_config\0");
        assert_eq!(argv.len(), 4);
        assert_eq!(argv[3], "/x/sshd_config");
    }

    #[test]
    fn keeps_setproctitle_padding_slots() {
        // title overwrote argv[0]; the 5 original slots are NUL-filled; final NUL terminates.
        let argv = argv_from_proc_cmdline(b"sshd: /usr/sbin/sshd -D [listener] \0\0\0\0\0\0");
        assert_eq!(argv.len(), 6);
        assert!(argv[1..].iter().all(|arg| arg.is_empty()));
        // ubuntu-latest form: title only.
        let argv =
            argv_from_proc_cmdline(b"sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups\0");
        assert_eq!(argv.len(), 1);
    }
}

#[cfg(target_os = "macos")]
fn process_arg_max() -> usize {
    const CTL_KERN: c_int = 1;
    const KERN_ARGMAX: c_int = 8;
    static ARG_MAX: OnceLock<usize> = OnceLock::new();
    *ARG_MAX.get_or_init(|| {
        let mut mib = [CTL_KERN, KERN_ARGMAX];
        let mut value: c_int = 0;
        let mut value_len = std::mem::size_of::<c_int>();
        let result = unsafe {
            sysctl(
                mib.as_mut_ptr(),
                mib.len() as u32,
                (&mut value as *mut c_int).cast(),
                &mut value_len,
                std::ptr::null_mut(),
                0,
            )
        };
        if result == 0 && value > 0 {
            value as usize
        } else {
            262_144
        }
    })
}

#[cfg(unix)]
unsafe extern "C" {
    fn kill(pid: c_int, signal: c_int) -> c_int;

    #[cfg(target_os = "macos")]
    fn sysctl(
        name: *mut c_int,
        name_len: u32,
        old_value: *mut c_void,
        old_len: *mut usize,
        new_value: *mut c_void,
        new_len: usize,
    ) -> c_int;
}

fn reserve_port() -> u16 {
    TcpListener::bind(("127.0.0.1", 0))
        .expect("ephemeral port should bind")
        .local_addr()
        .expect("ephemeral listener should have an address")
        .port()
}

fn wait_for(description: &str, mut predicate: impl FnMut() -> bool) {
    let started_at = Instant::now();
    while started_at.elapsed() < FIXTURE_TIMEOUT {
        if predicate() {
            return;
        }

        thread::sleep(FIXTURE_POLL_INTERVAL);
    }

    panic!("Timed out while waiting for {description}");
}

fn generate_keypair(path: &Path, key_type: &str, passphrase: Option<&str>) {
    let path_string = path.to_string_lossy().into_owned();
    let mut command = Command::new("/usr/bin/ssh-keygen");
    command.args([
        "-q",
        "-t",
        key_type,
        "-C",
        "terminal-workspace-fixture",
        "-N",
        passphrase.unwrap_or(""),
        "-f",
        &path_string,
    ]);
    if key_type == "rsa" {
        command.args(["-b", "4096"]);
    }
    let output = command.output().expect("ssh-keygen should run");

    if !output.status.success() {
        panic!(
            "ssh-keygen failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

fn generate_host_key(path: &Path) -> (String, String) {
    generate_keypair(path, "rsa", None);
    parse_public_key(&PathBuf::from(format!("{}.pub", path.to_string_lossy())))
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

fn spawn_sshd(
    root: &Path,
    port: u16,
    username: &str,
    authorized_keys: &Path,
    host_key: &Path,
) -> TestSshd {
    spawn_sshd_with(root, port, username, authorized_keys, host_key, "")
}

fn spawn_sshd_with(
    root: &Path,
    port: u16,
    username: &str,
    authorized_keys: &Path,
    host_key: &Path,
    extra_config: &str,
) -> TestSshd {
    let config_path = root.join("sshd_config");
    let log_path = root.join("sshd.log");
    fs::write(
        &config_path,
        format!(
            "{extra_config}Port {port}\n\
ListenAddress 127.0.0.1\n\
HostKey {}\n\
PidFile {}\n\
AuthorizedKeysFile {}\n\
PasswordAuthentication no\n\
KbdInteractiveAuthentication no\n\
ChallengeResponseAuthentication no\n\
UsePAM no\n\
PubkeyAuthentication yes\n\
AcceptEnv TERMSNIP_FIXTURE\n\
PermitRootLogin no\n\
AllowUsers {username}\n\
StrictModes no\n\
PrintMotd no\n\
PermitTTY yes\n\
AllowTcpForwarding yes\n\
GatewayPorts yes\n\
UseDNS no\n\
LogLevel VERBOSE\n\
Subsystem sftp internal-sftp\n",
            host_key.to_string_lossy(),
            root.join("sshd.pid").to_string_lossy(),
            authorized_keys.to_string_lossy()
        ),
    )
    .expect("sshd config should be written");

    // Wrap the raw Child before any later operation can panic. Child does not
    // kill on drop, while TestSshd does; during unwinding this local and any
    // TestSshd already returned to NativeTransportFixture::new() drop before
    // that function's first-created FixtureRoot removes the identifying files.
    let mut sshd = TestSshd {
        child: Command::new("/usr/sbin/sshd")
            .arg("-D")
            .arg("-f")
            .arg(&config_path)
            .arg("-E")
            .arg(&log_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("sshd should spawn"),
    };

    wait_for("fixture sshd to start", || {
        if sshd
            .child
            .try_wait()
            .expect("sshd status should be readable")
            .is_some()
        {
            let log_output = fs::read_to_string(&log_path).unwrap_or_default();
            panic!("Fixture sshd exited early: {log_output}");
        }

        fs::read_to_string(&log_path)
            .map(|output| output.contains(&format!("Server listening on 127.0.0.1 port {port}")))
            .unwrap_or(false)
    });

    sshd
}

fn start_http_server() -> TestHttpServer {
    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("fixture http listener should bind");
    let port = listener
        .local_addr()
        .expect("fixture listener should expose its address")
        .port();
    listener
        .set_nonblocking(true)
        .expect("fixture listener should become nonblocking");
    let (shutdown_sender, shutdown_receiver) = std::sync::mpsc::channel();
    let join_handle = thread::spawn(move || loop {
        if shutdown_receiver.try_recv().is_ok() {
            break;
        }

        match listener.accept() {
            Ok((mut socket, _)) => {
                let mut request_buffer = [0u8; 1024];
                let _ = socket.read(&mut request_buffer);
                let body = b"FORWARD_OK";
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes());
                let _ = socket.write_all(body);
                let _ = socket.flush();
                let _ = socket.shutdown(Shutdown::Both);
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(FIXTURE_POLL_INTERVAL);
            }
            Err(_) => break,
        }
    });

    TestHttpServer {
        port,
        join_handle: Some(join_handle),
        shutdown: shutdown_sender,
    }
}

fn read_http_body(port: u16) -> Result<String, String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).map_err(|error| error.to_string())?;
    stream
        .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .map_err(|error| error.to_string())?;
    stream.flush().map_err(|error| error.to_string())?;
    let mut response = String::new();
    stream
        .read_to_string(&mut response)
        .map_err(|error| error.to_string())?;
    Ok(response
        .split("\r\n\r\n")
        .nth(1)
        .unwrap_or_default()
        .to_string())
}

fn insert_fixture_session(
    registry: &NativeSessionRegistry,
    session_id: &str,
    host: BackendHostConnection,
) {
    let (command_sender, _command_receiver) =
        channel(crate::NATIVE_SESSION_COMMAND_CHANNEL_CAPACITY);
    insert_native_session(
        registry,
        session_id,
        NativeSessionHandle {
            command_sender,
            host,
            state: Arc::new(Mutex::new(NativeSessionState {
                buffered_messages: Vec::new(),
                connection_state: "connected".to_string(),
                stream_id: None,
                ..NativeSessionState::default()
            })),
        },
    );
}

fn write_fixture_executable(path: &Path, contents: &str) {
    fs::write(path, contents).expect("fixture executable should be written");
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(path)
            .expect("fixture executable metadata should be readable")
            .permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(path, permissions)
            .expect("fixture executable permissions should be set");
    }
}

fn collect_external_command_output(
    child: &mut Box<dyn Child + Send + Sync>,
    receiver: &std::sync::mpsc::Receiver<JumpSessionEvent>,
    expected_marker: &str,
) -> String {
    let started_at = Instant::now();
    let mut output = String::new();
    // #194: the reader sends raw bytes now; decode through one decoder.
    let mut decoder = crate::Utf8StreamDecoder::default();
    // The same race the session loop had (fixed after #483): the exit can be
    // seen before the reader has delivered the last output. Stopping at the
    // exit made this helper fail now and then on a busy machine, so after the
    // exit it keeps reading until the reader ends, for a bounded time.
    let mut exited_at: Option<Instant> = None;
    let mut reader_done = false;

    while started_at.elapsed() < FIXTURE_TIMEOUT {
        loop {
            match receiver.try_recv() {
                Ok(JumpSessionEvent::Output(chunk)) => {
                    output.push_str(&decoder.decode(&chunk));
                    if output.contains(expected_marker) {
                        return output;
                    }
                }
                Ok(JumpSessionEvent::Error(error)) => {
                    // After the exit a read error is the PTY closing.
                    if exited_at.is_some() {
                        reader_done = true;
                        break;
                    }
                    panic!("fixture external command errored: {error}");
                }
                Ok(JumpSessionEvent::Eof) | Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    reader_done = true;
                    break;
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
            }
        }

        if exited_at.is_none() {
            match child.try_wait() {
                Ok(Some(_)) => exited_at = Some(Instant::now()),
                Ok(None) => {}
                Err(error) => {
                    panic!("fixture external command status should be readable: {error}")
                }
            }
        }
        if let Some(exited) = exited_at {
            if reader_done || exited.elapsed() >= Duration::from_secs(2) {
                break;
            }
        }

        thread::sleep(FIXTURE_POLL_INTERVAL);
    }

    panic!("Timed out waiting for fixture output marker `{expected_marker}` in `{output}`");
}

fn run_external_protocol_fixture(
    host: &BackendHostConnection,
    expected_marker: &str,
    manual_input: Option<&str>,
) -> String {
    let session_id = next_native_session_id();
    let ExternalCommandSessionSpec {
        command,
        prompt_responses,
        cleanup_dir,
        ..
    } = build_external_command_session_spec(host, &session_id)
        .expect("fixture external session spec should build");
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: DEFAULT_TERMINAL_ROWS,
            cols: DEFAULT_TERMINAL_COLS,
            pixel_width: DEFAULT_TERMINAL_PIXEL_WIDTH,
            pixel_height: DEFAULT_TERMINAL_PIXEL_HEIGHT,
        })
        .expect("fixture pty should open");

    let mut child = pair
        .slave
        .spawn_command(command)
        .expect("fixture external command should spawn");
    drop(pair.slave);

    let writer = Arc::new(Mutex::new(
        pair.master
            .take_writer()
            .expect("fixture pty writer should be available"),
    ));
    let reader = pair
        .master
        .try_clone_reader()
        .expect("fixture pty reader should clone");
    drop(pair.master);

    // #193: unbounded on purpose — the collector stops at its marker and tears
    // the child down, so a bounded queue would only stall the reader.
    let (sender, receiver) = std::sync::mpsc::channel();
    if prompt_responses.is_empty() {
        spawn_local_session_reader(reader, sender);
    } else {
        spawn_jump_session_reader(reader, writer.clone(), prompt_responses, sender);
    }

    if let Some(input) = manual_input {
        write_jump_session_input(&writer, &format!("{input}\n"))
            .expect("fixture external input should write");
    }

    let output = collect_external_command_output(&mut child, &receiver, expected_marker);

    let _ = child.kill();
    let _ = child.wait();
    if let Some(cleanup_dir) = cleanup_dir {
        let _ = fs::remove_dir_all(cleanup_dir);
    }

    output
}

fn read_shell_until(channel: &mut Channel, marker: &str) -> String {
    let mut buffer = [0u8; NATIVE_SESSION_READ_CHUNK_SIZE];
    let mut output = String::new();
    let started_at = Instant::now();

    while started_at.elapsed() < FIXTURE_TIMEOUT {
        match channel.read(&mut buffer) {
            Ok(0) => {
                if channel.eof() {
                    break;
                }
            }
            Ok(count) => {
                output.push_str(&String::from_utf8_lossy(&buffer[..count]));
                if output.contains(marker) {
                    break;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(FIXTURE_POLL_INTERVAL);
            }
            Err(error) => panic!("Failed to read fixture shell output: {error}"),
        }
    }

    output
}

fn assert_native_trust_tooling(fixture: &NativeTransportFixture) {
    let imported_key_metadata = inspect_private_key(&fixture.direct_host.private_key_path)
        .expect("native key inspection should succeed");
    let expected_public_key_path = format!("{}.pub", fixture.direct_host.private_key_path);
    assert_eq!(imported_key_metadata.algorithm, "ED25519");
    assert_eq!(
        imported_key_metadata.public_key_path.as_deref(),
        Some(expected_public_key_path.as_str())
    );
    assert!(!imported_key_metadata.fingerprint.is_empty());

    let generated_key_path = fixture
        ._root
        .join("generated")
        .join("terminal_workspace_fixture_id_ed25519");
    let generated_key_metadata = generate_key_pair(&GenerateKeyRequest {
        comment: "terminal-workspace-generated".to_string(),
        passphrase: "generated-passphrase".to_string(),
        path: generated_key_path.to_string_lossy().into_owned(),
        key_type: "ed25519".to_string(),
    })
    .expect("native key generation should succeed");
    assert_eq!(generated_key_metadata.algorithm, "ED25519");
    assert_eq!(
        generated_key_metadata.comment,
        "terminal-workspace-generated"
    );
    assert_eq!(
        generated_key_metadata.private_key_path,
        generated_key_path.to_string_lossy()
    );
    assert!(generated_key_path.exists());
    assert!(PathBuf::from(format!("{}.pub", generated_key_path.to_string_lossy())).exists());

    let rescanned_key_metadata = inspect_private_key(&generated_key_metadata.private_key_path)
        .expect("generated key should be inspectable");
    assert_eq!(
        rescanned_key_metadata.fingerprint,
        generated_key_metadata.fingerprint
    );

    match scan_known_host(&KnownHostScanRequest {
        hostname: fixture.direct_host.hostname.clone(),
        port: u16::try_from(fixture.direct_host.port).expect("fixture direct host port should fit"),
    }) {
        Ok(scanned_known_hosts) => {
            assert!(
                scanned_known_hosts.entries.iter().any(|entry| {
                    entry.algorithm
                        == fixture
                            .direct_host
                            .known_host_algorithm
                            .clone()
                            .unwrap_or_default()
                        && entry.public_key
                            == fixture
                                .direct_host
                                .known_host_public_key
                                .clone()
                                .unwrap_or_default()
                }),
                "entries: {:?}",
                scanned_known_hosts
                    .entries
                    .iter()
                    .map(|entry| format!("{} {}", entry.algorithm, entry.public_key))
                    .collect::<Vec<_>>()
            );
        }
        Err(error) if error.contains("No host keys returned from ssh-keyscan") => {
            eprintln!("Skipping localhost known-host scan fixture in this sandbox: {error}");
        }
        Err(error) => panic!("native known-host scan should succeed: {error}"),
    }
}

#[cfg(unix)]
#[derive(Debug)]
struct KnownHostsFileState {
    bytes: Vec<u8>,
    device: u64,
    inode: u64,
    links: u64,
    size: u64,
}

#[cfg(unix)]
impl KnownHostsFileState {
    fn read(path: &Path) -> Self {
        let bytes = fs::read(path).expect("known_hosts should be readable");
        let metadata = fs::metadata(path).expect("known_hosts metadata should be readable");
        Self {
            bytes,
            device: metadata.dev(),
            inode: metadata.ino(),
            links: metadata.nlink(),
            size: metadata.len(),
        }
    }
}

#[cfg(unix)]
#[derive(Debug, Eq, PartialEq)]
struct KnownHostsRecord {
    host: String,
    algorithm: String,
    key: String,
}

#[cfg(unix)]
fn parse_known_hosts_records(contents: &[u8]) -> Result<Vec<KnownHostsRecord>, String> {
    let contents = std::str::from_utf8(contents)
        .map_err(|error| format!("known_hosts was not UTF-8: {error}"))?;
    contents
        .lines()
        .enumerate()
        .filter(|(_, line)| {
            let line = line.trim();
            !line.is_empty() && !line.starts_with('#')
        })
        .map(|(index, line)| {
            let mut fields = line.split_whitespace();
            let host = fields.next();
            let algorithm = fields.next();
            let key = fields.next();
            if host.is_none() || algorithm.is_none() || key.is_none() || fields.next().is_some() {
                return Err(format!(
                    "known_hosts line {} was torn or malformed: {line:?}",
                    index + 1
                ));
            }
            Ok(KnownHostsRecord {
                host: host.expect("checked above").to_string(),
                algorithm: algorithm.expect("checked above").to_string(),
                key: key.expect("checked above").to_string(),
            })
        })
        .collect()
}

#[cfg(unix)]
fn trust_fixture_store(fixture: &NativeTransportFixture, label: &str) -> NativeHostKeyStore {
    NativeHostKeyStore::new(&fixture._root.join(label)).expect("fixture trust store should open")
}

#[cfg(unix)]
fn write_trust_fixture_askpass(fixture: &NativeTransportFixture, label: &str) -> PathBuf {
    let path = fixture._root.join(format!("askpass-{label}.sh"));
    write_fixture_executable(&path, "#!/bin/sh\nprintf '%s\\n' 'fixture-passphrase'\n");
    path
}

#[cfg(unix)]
fn run_openssh_accept_new(
    host: &BackendHostConnection,
    known_hosts_path: &Path,
    askpass_path: &Path,
    host_alias: &str,
) -> Result<(), String> {
    let destination = format!("{}@{}", host.username, host.hostname);
    let output = Command::new("/usr/bin/ssh")
        .arg("-F")
        .arg("/dev/null")
        .arg("-o")
        .arg("BatchMode=no")
        .arg("-o")
        .arg("ConnectTimeout=15")
        .arg("-o")
        .arg("GlobalKnownHostsFile=/dev/null")
        .arg("-o")
        .arg(format!(
            "UserKnownHostsFile={}",
            openssh_config_path(known_hosts_path)?
        ))
        .arg("-o")
        .arg("UpdateHostKeys=no")
        .arg("-o")
        .arg("HashKnownHosts=no")
        .arg("-o")
        .arg("StrictHostKeyChecking=accept-new")
        .arg("-o")
        .arg(format!("HostKeyAlias={host_alias}"))
        .arg("-o")
        .arg("IdentitiesOnly=yes")
        .arg("-o")
        .arg("PreferredAuthentications=publickey")
        .arg("-o")
        .arg("RequestTTY=no")
        .arg("-o")
        .arg("LogLevel=ERROR")
        .arg("-o")
        .arg(format!(
            "IdentityFile={}",
            openssh_config_path(Path::new(&host.private_key_path))?
        ))
        .arg("-p")
        .arg(host.port.to_string())
        .arg(destination)
        .arg("true")
        .env("SSH_ASKPASS", askpass_path)
        .env("SSH_ASKPASS_REQUIRE", "force")
        .env("DISPLAY", "terminal-workspace-native-trust-fixture")
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("OpenSSH accept-new fixture failed to start: {error}"))?;

    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "OpenSSH accept-new fixture exited with {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

#[cfg(unix)]
fn assert_openssh_appended(phase: &str, before: &KnownHostsFileState, after: &KnownHostsFileState) {
    let identity_unchanged = before.device == after.device && before.inode == after.inode;
    let prefix_unchanged = after.bytes.starts_with(&before.bytes);
    let size_grew = after.size > before.size;
    let result = if identity_unchanged && prefix_unchanged && size_grew {
        "append"
    } else {
        "replace-or-rewrite"
    };
    eprintln!(
        "[native-trust] {phase}: result={result} st_dev={}->{} st_ino={}->{} nlink={}->{} size={}->{} prefix_equal={prefix_unchanged}",
        before.device,
        after.device,
        before.inode,
        after.inode,
        before.links,
        after.links,
        before.size,
        after.size,
    );

    assert_eq!(
        after.device, before.device,
        "{phase}: OpenSSH moved known_hosts to another device"
    );
    assert_eq!(
        after.inode, before.inode,
        "{phase}: OpenSSH replaced known_hosts instead of appending"
    );
    assert_eq!(before.links, 1, "{phase}: pre-write nlink must be one");
    assert_eq!(after.links, 1, "{phase}: post-write nlink must be one");
    assert!(size_grew, "{phase}: OpenSSH did not add a record");
    assert!(
        prefix_unchanged,
        "{phase}: bytes present before OpenSSH ran did not survive verbatim"
    );
}

#[cfg(target_os = "macos")]
#[test]
fn native_trust_tooling_fixture_key_operations() {
    let fixture = NativeTransportFixture::new();
    assert_native_trust_tooling(&fixture);
}

/// #272 phase 1: distinguish append from path replacement using file identity.
#[cfg(unix)]
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn native_trust_tooling_fixture_openssh_preserves_file_identity() {
    let fixture = NativeTransportFixture::new();
    let store = trust_fixture_store(&fixture, "openssh-identity");
    let host_a = "rust-identity.invalid";
    let host_b = "openssh-identity.invalid";
    let algorithm = fixture
        .direct_host
        .known_host_algorithm
        .as_deref()
        .expect("fixture should expose its host-key algorithm");
    let key = fixture
        .direct_host
        .known_host_public_key
        .as_deref()
        .expect("fixture should expose its host key");
    assert_eq!(
        store
            .verify_or_pin(host_a, algorithm, key)
            .expect("Rust should seed host A"),
        HostKeyVerdict::Pinned
    );
    let before = KnownHostsFileState::read(store.path());
    let askpass = write_trust_fixture_askpass(&fixture, "identity");

    // Anti-vacuity: never pass host B to Rust's writer. Only this real OpenSSH
    // accept-new connection may create B's record in the shared file.
    run_openssh_accept_new(&fixture.direct_host, store.path(), &askpass, host_b)
        .expect("OpenSSH should connect and accept host B");

    let after = KnownHostsFileState::read(store.path());
    assert_openssh_appended("phase-1-file-identity", &before, &after);
    let records = parse_known_hosts_records(&after.bytes).expect("all records should parse");
    assert!(records.iter().any(|record| {
        record.host == host_b && record.algorithm == algorithm && record.key == key
    }));
}

/// #272 phase 2: prove a Rust-authored record survives OpenSSH byte-for-byte.
#[cfg(unix)]
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn native_trust_tooling_fixture_openssh_preserves_rust_pin_verbatim() {
    let fixture = NativeTransportFixture::new();
    let store = trust_fixture_store(&fixture, "openssh-prefix");
    let host_a = "rust-prefix.invalid";
    let host_b = "openssh-prefix.invalid";
    let algorithm = fixture
        .direct_host
        .known_host_algorithm
        .as_deref()
        .expect("fixture should expose its host-key algorithm");
    let key = fixture
        .direct_host
        .known_host_public_key
        .as_deref()
        .expect("fixture should expose its host key");
    assert_eq!(
        store
            .verify_or_pin(host_a, algorithm, key)
            .expect("Rust should seed host A"),
        HostKeyVerdict::Pinned
    );
    let before = KnownHostsFileState::read(store.path());
    assert_eq!(
        before.bytes,
        format!("{host_a} {algorithm} {key}\n").as_bytes()
    );
    let askpass = write_trust_fixture_askpass(&fixture, "prefix");

    // Anti-vacuity: never pass host B to Rust's writer. If OpenSSH does not
    // append it, no other code in this test can make the assertion below pass.
    run_openssh_accept_new(&fixture.direct_host, store.path(), &askpass, host_b)
        .expect("OpenSSH should connect and accept host B");

    let after = KnownHostsFileState::read(store.path());
    assert_openssh_appended("phase-2-verbatim-prefix", &before, &after);
    let records = parse_known_hosts_records(&after.bytes).expect("all records should parse");
    assert_eq!(
        records,
        vec![
            KnownHostsRecord {
                host: host_a.to_string(),
                algorithm: algorithm.to_string(),
                key: key.to_string(),
            },
            KnownHostsRecord {
                host: host_b.to_string(),
                algorithm: algorithm.to_string(),
                key: key.to_string(),
            },
        ]
    );
}

/// #272 phase 3: fixed-count stress of Rust and OpenSSH appenders. Scheduling
/// may change record order, so pass/fail depends only on exact completed counts
/// and parseable complete records, never timing or a claimed overlap window.
#[cfg(unix)]
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn native_trust_tooling_fixture_concurrent_appends_are_complete() {
    let fixture = NativeTransportFixture::new();
    let store_root = fixture._root.join("openssh-concurrent");
    let store = NativeHostKeyStore::new(&store_root).expect("fixture trust store should open");
    fs::write(store.path(), []).expect("known_hosts should be created before observation");
    let before = KnownHostsFileState::read(store.path());
    let askpass = write_trust_fixture_askpass(&fixture, "concurrent");
    let host = fixture.direct_host.clone();
    let expected_algorithm = host
        .known_host_algorithm
        .clone()
        .expect("fixture should expose its host-key algorithm");
    let expected_key = host
        .known_host_public_key
        .clone()
        .expect("fixture should expose its host key");
    let rust_algorithm = expected_algorithm.clone();
    let rust_key = expected_key.clone();
    let known_hosts_path = store.path().to_path_buf();
    let openssh_known_hosts_path = known_hosts_path.clone();
    let barrier = Arc::new(std::sync::Barrier::new(2));

    let rust_barrier = barrier.clone();
    let rust_writer = thread::spawn(move || -> Result<usize, String> {
        rust_barrier.wait();
        let mut writes = 0;
        for index in 0..OPENSSH_CONCURRENT_WRITES {
            let host = format!("rust-concurrent-{index}.invalid");
            match store.verify_or_pin(&host, &rust_algorithm, &rust_key)? {
                HostKeyVerdict::Pinned => writes += 1,
                verdict => return Err(format!("Rust did not pin {host}: {verdict:?}")),
            }
        }
        Ok(writes)
    });

    let openssh_barrier = barrier;
    let openssh_writer = thread::spawn(move || -> Result<usize, String> {
        openssh_barrier.wait();
        let mut writes = 0;
        for index in 0..OPENSSH_CONCURRENT_WRITES {
            let host_alias = format!("openssh-concurrent-{index}.invalid");
            // Anti-vacuity: host aliases in this loop are never passed to
            // NativeHostKeyStore; only OpenSSH can author these records.
            run_openssh_accept_new(&host, &openssh_known_hosts_path, &askpass, &host_alias)?;
            writes += 1;
        }
        Ok(writes)
    });

    let rust_writes = rust_writer
        .join()
        .expect("Rust writer thread should not panic")
        .expect("Rust writer should complete every fixed iteration");
    let openssh_writes = openssh_writer
        .join()
        .expect("OpenSSH writer thread should not panic")
        .expect("OpenSSH writer should complete every fixed iteration");
    let after = KnownHostsFileState::read(&known_hosts_path);
    let records_result = parse_known_hosts_records(&after.bytes);
    eprintln!(
        "[native-trust] phase-3-concurrent: rust_writes={rust_writes} openssh_writes={openssh_writes} parseable={} fixed_iterations={OPENSSH_CONCURRENT_WRITES}",
        records_result.is_ok()
    );
    assert_openssh_appended("phase-3-concurrent-file", &before, &after);
    assert_eq!(rust_writes, OPENSSH_CONCURRENT_WRITES);
    assert_eq!(openssh_writes, OPENSSH_CONCURRENT_WRITES);

    let records = records_result.expect("every concurrent record should be complete and parseable");
    assert_eq!(records.len(), OPENSSH_CONCURRENT_WRITES * 2);
    let hosts = records
        .iter()
        .map(|record| record.host.as_str())
        .collect::<HashSet<_>>();
    assert_eq!(hosts.len(), OPENSSH_CONCURRENT_WRITES * 2);
    assert!(records
        .iter()
        .all(|record| record.algorithm == expected_algorithm && record.key == expected_key));
    for index in 0..OPENSSH_CONCURRENT_WRITES {
        assert!(hosts.contains(format!("rust-concurrent-{index}.invalid").as_str()));
        assert!(hosts.contains(format!("openssh-concurrent-{index}.invalid").as_str()));
    }
}

#[cfg(unix)]
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn localhost_ssh_transport_fixture_flow() {
    let fixture = NativeTransportFixture::new();

    let store = tofu_store("legacy-flow");
    match connect_native_session(&fixture.direct_host, &store) {
        Ok((session, mut channel)) => {
            write_native_session_input(&mut channel, b"printf 'DIRECT_NATIVE_OK\\n'; exit\n")
                .expect("fixture shell command should write");
            let direct_output = read_shell_until(&mut channel, "DIRECT_NATIVE_OK");
            assert!(direct_output.contains("DIRECT_NATIVE_OK"));
            let _ = channel.close();
            let _ = channel.wait_close();
            let _ = session.disconnect(None, "fixture complete", None);
        }
        Err(error) if error.contains("Unable to exchange encryption keys") => {
            eprintln!("Skipping direct native session fixture in this sandbox: {error}");
        }
        Err(error) => panic!("direct native session should connect: {error}"),
    }

    let inspected_key = inspect_private_key(&fixture.direct_host.private_key_path)
        .expect("native private key inspection should succeed");
    assert_eq!(inspected_key.algorithm, "ED25519");
    assert_eq!(
        inspected_key.private_key_path,
        fixture.direct_host.private_key_path
    );
    assert!(inspected_key.public_key_path.is_some());
    assert!(!inspected_key.fingerprint.is_empty());

    let generated_key_root = make_fixture_root("generated-key");
    let generated_key_path = generated_key_root.join("id_fixture_ed25519");
    let generated_key = generate_key_pair(&GenerateKeyRequest {
        comment: "terminal-workspace-generated-fixture".to_string(),
        passphrase: "generated-passphrase".to_string(),
        path: generated_key_path.to_string_lossy().into_owned(),
        key_type: "ed25519".to_string(),
    })
    .expect("native private key generation should succeed");
    assert_eq!(generated_key.algorithm, "ED25519");
    assert_eq!(
        generated_key.private_key_path,
        generated_key_path.to_string_lossy().into_owned()
    );
    assert!(PathBuf::from(&generated_key.private_key_path).exists());
    assert!(generated_key
        .public_key_path
        .as_ref()
        .map(PathBuf::from)
        .is_some_and(|path| path.exists()));

    let expected_public_key = fixture
        .direct_host
        .known_host_public_key
        .clone()
        .expect("fixture direct host should expose a public key");
    let expected_algorithm = fixture
        .direct_host
        .known_host_algorithm
        .clone()
        .expect("fixture direct host should expose an algorithm");
    let expected_fingerprint = compute_public_key_fingerprint(&expected_public_key)
        .expect("fixture direct host fingerprint should compute");
    match scan_known_host(&KnownHostScanRequest {
        hostname: fixture.direct_host.hostname.clone(),
        port: u16::try_from(fixture.direct_host.port).expect("fixture direct host port should fit"),
    }) {
        Ok(scanned_known_hosts) => {
            assert!(
                scanned_known_hosts.entries.iter().any(|entry| {
                    entry.algorithm == expected_algorithm
                        && entry.public_key == expected_public_key
                        && entry.fingerprint == expected_fingerprint
                }),
                "scan entries: {:?}",
                scanned_known_hosts
                    .entries
                    .iter()
                    .map(|entry| {
                        format!(
                            "{} {} {}",
                            entry.hostname, entry.algorithm, entry.fingerprint
                        )
                    })
                    .collect::<Vec<_>>()
            );
        }
        Err(error) if error.contains("No host keys returned from ssh-keyscan") => {
            eprintln!("Skipping localhost known-host scan fixture in this sandbox: {error}");
        }
        Err(error) => panic!("native known-host scan should succeed: {error}"),
    }

    let jump_output = with_native_ssh_control_session(
        &fixture.jump_target_host,
        &next_native_session_id(),
        |context| run_native_ssh_command(context, "printf 'JUMP_NATIVE_OK'"),
    )
    .expect("jump-host native exec should succeed");
    assert!(String::from_utf8_lossy(&jump_output.stdout).contains("JUMP_NATIVE_OK"));

    let listed_directory =
        tauri::async_runtime::block_on(terminal_workspace_sftp_list_directory(SftpPathRequest {
            host: fixture.jump_target_host.clone(),
            path: String::new(),
        }))
        .expect("native sftp list should succeed");
    assert!(
        listed_directory
            .entries
            .iter()
            .any(|entry| entry.name == "README.txt"),
        "entries: {:?}",
        listed_directory
            .entries
            .iter()
            .map(|entry| entry.name.clone())
            .collect::<Vec<_>>()
    );

    // The kind of an entry, and whether it is a link: a link to a directory is
    // a directory, a link to a file is a file, and a link to nothing is a
    // file, because there is no target to read.
    let find_entry = |name: &str| {
        listed_directory
            .entries
            .iter()
            .find(|entry| entry.name == name)
            .map(|entry| (entry.kind.clone(), entry.linked))
    };
    assert_eq!(
        find_entry("README.txt"),
        Some(("file".to_string(), false)),
        "a plain file is a file and not a link"
    );
    assert_eq!(
        find_entry("dir-link"),
        Some(("directory".to_string(), true)),
        "a link to a directory is a directory"
    );
    assert_eq!(
        find_entry("file-link"),
        Some(("file".to_string(), true)),
        "a link to a file is a file"
    );
    assert_eq!(
        find_entry("broken-link"),
        Some(("file".to_string(), true)),
        "a link to nothing is a file"
    );

    let created_directory =
        tauri::async_runtime::block_on(terminal_workspace_sftp_create_directory(SftpPathRequest {
            host: fixture.jump_target_host.clone(),
            path: "nested".to_string(),
        }))
        .expect("native sftp mkdir should succeed");
    assert!(created_directory.ok);

    let renamed_directory =
        tauri::async_runtime::block_on(terminal_workspace_sftp_rename_entry(SftpRenameRequest {
            current_path: "nested".to_string(),
            host: fixture.jump_target_host.clone(),
            next_path: "nested-renamed".to_string(),
        }))
        .expect("native sftp rename should succeed");
    assert!(renamed_directory.path.ends_with("nested-renamed"));

    let uploaded_file =
        tauri::async_runtime::block_on(terminal_workspace_sftp_upload_file(SftpUploadRequest {
            contents_base64: BASE64_STANDARD.encode("fixture-upload"),
            filename: "upload.txt".to_string(),
            host: fixture.jump_target_host.clone(),
            path: "upload.txt".to_string(),
        }))
        .expect("native sftp upload should succeed");
    assert!(uploaded_file.ok);

    let downloaded_file =
        tauri::async_runtime::block_on(terminal_workspace_sftp_download_file(SftpPathRequest {
            host: fixture.jump_target_host.clone(),
            path: "upload.txt".to_string(),
        }))
        .expect("native sftp download should succeed");
    assert_eq!(
        BASE64_STANDARD
            .decode(downloaded_file.base64_body.as_bytes())
            .expect("downloaded file should decode"),
        b"fixture-upload"
    );

    let deleted_file =
        tauri::async_runtime::block_on(terminal_workspace_sftp_delete_entry(SftpDeleteRequest {
            host: fixture.jump_target_host.clone(),
            is_directory: false,
            path: "upload.txt".to_string(),
        }))
        .expect("native sftp file delete should succeed");
    assert!(deleted_file.ok);
    let deleted_directory =
        tauri::async_runtime::block_on(terminal_workspace_sftp_delete_entry(SftpDeleteRequest {
            host: fixture.jump_target_host.clone(),
            is_directory: true,
            path: "nested-renamed".to_string(),
        }))
        .expect("native sftp directory delete should succeed");
    assert!(deleted_directory.ok);
    assert_native_trust_tooling(&fixture);

    let session_registry = NativeSessionRegistry::default();
    let forward_registry = NativeForwardRegistry::default();
    insert_fixture_session(
        &session_registry,
        "fixture-direct",
        fixture.direct_host.clone(),
    );

    let local_forward_port = reserve_port();
    let local_forward = create_native_forward(
        &session_registry,
        &forward_registry,
        CreateForwardPayload {
            direction: "local".to_string(),
            local_host: "127.0.0.1".to_string(),
            local_port: local_forward_port,
            remote_host: "127.0.0.1".to_string(),
            remote_port: fixture.http_server.port,
            session_id: "fixture-direct".to_string(),
        },
    )
    .expect("native local forward should succeed");
    assert_eq!(
        list_session_forwards(&forward_registry, "fixture-direct")
            .forwards
            .len(),
        1
    );
    wait_for("local forward traffic", || {
        read_http_body(local_forward.local_port)
            .map(|body| body.contains("FORWARD_OK"))
            .unwrap_or(false)
    });
    let stopped_local_forward = delete_native_forward(&forward_registry, &local_forward.id);
    assert!(stopped_local_forward.ok);
    wait_for("local forward teardown", || {
        read_http_body(local_forward.local_port).is_err()
    });

    let remote_forward_port = reserve_port();
    let remote_forward = create_native_forward(
        &session_registry,
        &forward_registry,
        CreateForwardPayload {
            direction: "remote".to_string(),
            local_host: "127.0.0.1".to_string(),
            local_port: fixture.http_server.port,
            remote_host: "127.0.0.1".to_string(),
            remote_port: remote_forward_port,
            session_id: "fixture-direct".to_string(),
        },
    )
    .expect("native remote forward should succeed");
    wait_for("remote forward traffic", || {
        read_http_body(remote_forward.remote_port)
            .map(|body| body.contains("FORWARD_OK"))
            .unwrap_or(false)
    });
    let stopped_remote_forward = delete_native_forward(&forward_registry, &remote_forward.id);
    assert!(stopped_remote_forward.ok);
    wait_for("remote forward teardown", || {
        read_http_body(remote_forward.remote_port).is_err()
    });

    let snippet_results = execute_native_snippet_request(SnippetExecutionRequest {
        command: "printf \"$TERMSNIP_FIXTURE\"".to_string(),
        targets: vec![
            SnippetExecutionTarget {
                host: fixture.direct_host.clone(),
                id: "direct".to_string(),
                label: "Direct".to_string(),
            },
            SnippetExecutionTarget {
                host: fixture.jump_target_host.clone(),
                id: "jump".to_string(),
                label: "Jump".to_string(),
            },
        ],
    })
    .expect("native snippet execution should succeed");
    assert_eq!(snippet_results.results.len(), 2);
    assert!(snippet_results
        .results
        .iter()
        .any(|result| result.target_id == "direct" && result.stdout.contains("direct")));
    assert!(snippet_results
        .results
        .iter()
        .any(|result| result.target_id == "jump" && result.stdout.contains("jump-target")));
}

#[test]
fn native_key_tooling_fixture_flow() {
    let root = make_fixture_root("key-tooling");
    let imported_key_path = root.join("fixture_imported_key");
    let generated_key_path = root
        .join("generated")
        .join("terminal_workspace_fixture_id_ed25519");

    generate_keypair(&imported_key_path, "ed25519", Some("fixture-passphrase"));

    let imported_key = inspect_private_key(&imported_key_path.to_string_lossy())
        .expect("native key inspection should succeed");
    assert_eq!(imported_key.algorithm, "ED25519");
    assert_eq!(
        imported_key.public_key_path.as_deref(),
        Some(format!("{}.pub", imported_key_path.to_string_lossy()).as_str())
    );
    assert!(!imported_key.fingerprint.is_empty());

    let generated_key = generate_key_pair(&GenerateKeyRequest {
        comment: "terminal-workspace-generated".to_string(),
        passphrase: "generated-passphrase".to_string(),
        path: generated_key_path.to_string_lossy().into_owned(),
        key_type: "ed25519".to_string(),
    })
    .expect("native key generation should succeed");
    assert_eq!(generated_key.algorithm, "ED25519");
    assert_eq!(generated_key.comment, "terminal-workspace-generated");
    assert_eq!(
        generated_key.private_key_path,
        generated_key_path.to_string_lossy().into_owned()
    );
    assert!(PathBuf::from(&generated_key.private_key_path).exists());
    assert!(generated_key
        .public_key_path
        .as_ref()
        .map(PathBuf::from)
        .is_some_and(|path| path.exists()));

    let rescanned_generated_key = inspect_private_key(&generated_key.private_key_path)
        .expect("generated key should be inspectable");
    assert_eq!(
        rescanned_generated_key.fingerprint,
        generated_key.fingerprint
    );
}

#[cfg(target_os = "macos")]
#[test]
fn native_external_protocol_runtime_fixture_flow() {
    let root = make_fixture_root("external-protocols");
    let bin_dir = root.join("bin");
    fs::create_dir_all(&bin_dir).expect("fixture bin dir should be created");

    let telnet_path = bin_dir.join("telnet-fixture");
    write_fixture_executable(
        &telnet_path,
        "#!/bin/sh\nprintf 'TELNET:%s:%s\\n' \"$1\" \"$2\"\nIFS= read -r line || exit 1\nprintf 'TELNET_INPUT:%s\\n' \"$line\"\n",
    );
    let screen_path = bin_dir.join("screen-fixture");
    write_fixture_executable(
        &screen_path,
        // #152(a): the stub consumes a leading `--` the way real screen does,
        // so the fixture keeps proving the DEVICE arrives intact rather than
        // just echoing whatever lands in $1. Without this it would report the
        // separator as the device and hide a genuine argv regression.
        "#!/bin/sh\nif [ \"$1\" = \"--\" ]; then shift; fi\nprintf 'SERIAL:%s:%s\\n' \"$1\" \"$2\"\nIFS= read -r line || exit 1\nprintf 'SERIAL_INPUT:%s\\n' \"$line\"\n",
    );
    let mosh_path = bin_dir.join("mosh-fixture");
    write_fixture_executable(
        &mosh_path,
        "#!/bin/sh\n[ \"$2\" = \"--\" ] || exit 2\nprintf 'MOSH:%s:%s\\n' \"$3\" \"$1\"\nprintf 'password:'\nIFS= read -r secret || exit 1\nprintf 'MOSH_AUTH:%s\\n' \"$secret\"\n",
    );

    let _telnet_override = ScopedEnvVar::set("TERMSNIP_TELNET_PATH", &telnet_path);
    let _screen_override = ScopedEnvVar::set("TERMSNIP_SCREEN_PATH", &screen_path);
    let _mosh_override = ScopedEnvVar::set("TERMSNIP_MOSH_PATH", &mosh_path);

    let telnet_host = BackendHostConnection {
        agent_forwarding: false,
        auth_method: "none".to_string(),
        environment: None,
        host_key_policy: None,
        hostname: "legacy.internal".to_string(),
        jump_host: None,
        known_host_algorithm: None,
        known_host_public_key: None,
        password: String::new(),
        passphrase: String::new(),
        port: 2323,
        private_key_path: String::new(),
        protocol: "telnet".to_string(),
        sandbox_conversation: None,
        sftp_root: None,
        username: String::new(),
    };
    let serial_host = BackendHostConnection {
        hostname: "/dev/cu.fixture".to_string(),
        port: 115200,
        protocol: "serial".to_string(),
        ..telnet_host.clone()
    };
    let mosh_host = BackendHostConnection {
        auth_method: "password".to_string(),
        hostname: "ops.internal".to_string(),
        password: "fixture-secret".to_string(),
        port: 60022,
        protocol: "mosh".to_string(),
        username: "ops".to_string(),
        ..telnet_host.clone()
    };

    let telnet_status = build_protocol_runtime_status("telnet");
    let serial_status = build_protocol_runtime_status("serial");
    let mosh_status = build_protocol_runtime_status("mosh");
    assert!(telnet_status.available);
    assert_eq!(telnet_status.protocol, "telnet");
    assert_eq!(telnet_status.client.as_deref(), Some("telnet"));
    assert_eq!(telnet_status.install_hint, None);
    assert_eq!(
        telnet_status.message,
        "Telnet client resolved for native session launch."
    );
    assert_eq!(
        telnet_status.resolved_path.as_deref(),
        Some(telnet_path.to_string_lossy().as_ref())
    );
    assert!(Path::new(telnet_status.resolved_path.as_deref().unwrap_or_default()).is_file());
    assert!(serial_status.available);
    assert_eq!(serial_status.protocol, "serial");
    assert_eq!(serial_status.client.as_deref(), Some("screen"));
    assert_eq!(serial_status.install_hint, None);
    assert_eq!(
        serial_status.message,
        "Serial sessions will launch with screen."
    );
    assert_eq!(
        serial_status.resolved_path.as_deref(),
        Some(screen_path.to_string_lossy().as_ref())
    );
    assert!(Path::new(serial_status.resolved_path.as_deref().unwrap_or_default()).is_file());
    assert!(mosh_status.available);
    assert_eq!(mosh_status.protocol, "mosh");
    assert_eq!(mosh_status.client.as_deref(), Some("mosh"));
    assert_eq!(mosh_status.install_hint, None);
    assert_eq!(
        mosh_status.message,
        "Mosh client resolved for native session launch."
    );
    assert_eq!(
        mosh_status.resolved_path.as_deref(),
        Some(mosh_path.to_string_lossy().as_ref())
    );
    assert!(Path::new(mosh_status.resolved_path.as_deref().unwrap_or_default()).is_file());

    let telnet_output =
        run_external_protocol_fixture(&telnet_host, "TELNET_INPUT:status", Some("status"));
    assert!(telnet_output.contains("TELNET:legacy.internal:2323"));
    assert!(telnet_output.contains("TELNET_INPUT:status"));
    // Order, not adjacency: on a busy machine the terminal's echo of the typed
    // "status" can land between the two lines.
    let telnet_normalized = telnet_output.replace("\r\n", "\n");
    let telnet_normalized = telnet_normalized.trim();
    let banner_at = telnet_normalized
        .find("TELNET:legacy.internal:2323")
        .expect("telnet banner");
    assert!(
        telnet_normalized.ends_with("TELNET_INPUT:status")
            && banner_at < telnet_normalized.rfind("TELNET_INPUT:status").unwrap_or(0),
        "{telnet_normalized:?}"
    );

    let serial_output =
        run_external_protocol_fixture(&serial_host, "SERIAL_INPUT:ping", Some("ping"));
    assert!(serial_output.contains("SERIAL:/dev/cu.fixture:115200"));
    assert!(serial_output.contains("SERIAL_INPUT:ping"));
    // Order, not adjacency (see the telnet check above).
    let serial_normalized = serial_output.replace("\r\n", "\n");
    let serial_normalized = serial_normalized.trim();
    let serial_banner_at = serial_normalized
        .find("SERIAL:/dev/cu.fixture:115200")
        .expect("serial banner");
    assert!(
        serial_normalized.ends_with("SERIAL_INPUT:ping")
            && serial_banner_at < serial_normalized.rfind("SERIAL_INPUT:ping").unwrap_or(0),
        "{serial_normalized:?}"
    );

    let mosh_output = run_external_protocol_fixture(&mosh_host, "MOSH_AUTH:fixture-secret", None);
    assert!(mosh_output.contains("MOSH:ops@ops.internal:"));
    assert!(mosh_output.contains("60022"));
    assert!(mosh_output.contains("--ssh="));
    assert!(mosh_output.contains("password:"));
    assert!(mosh_output.contains("MOSH_AUTH:fixture-secret"));
}

#[cfg(unix)]
const FIXTURE_REAPER_HELPER_STATE: &str = "TERMSNIP_FIXTURE_REAPER_HELPER_STATE";
// Libtest runs the two helper-spawning regressions in parallel. They share a
// pid, and macOS can return the same timestamp to both threads, so the counter
// is the part that makes their state channels distinct.
#[cfg(unix)]
static FIXTURE_HELPER_STATE_SEQ: AtomicU64 = AtomicU64::new(0);

#[cfg(unix)]
struct FixtureHelper {
    child: ProcessChild,
    state_path: PathBuf,
    root: PathBuf,
    jump_pid: c_int,
    target_pid: c_int,
}

#[cfg(unix)]
impl FixtureHelper {
    fn spawn(test_filter: &str) -> Self {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be after unix epoch")
            .as_nanos();
        let state_path = fixture_helper_state_path_at(suffix);
        let mut child = Command::new(env::current_exe().expect("test executable should resolve"))
            .arg(test_filter)
            .arg("--ignored")
            .arg("--nocapture")
            .env(FIXTURE_REAPER_HELPER_STATE, &state_path)
            .spawn()
            .expect("fixture helper should spawn");

        let started_at = Instant::now();
        let (root, jump_pid, target_pid) = loop {
            if let Ok(contents) = fs::read_to_string(&state_path) {
                if let Some(state) = parse_fixture_helper_state(&contents) {
                    break state;
                }
            }
            if let Some(status) = child
                .try_wait()
                .expect("fixture helper status should be readable")
            {
                panic!("fixture helper exited before becoming ready: {status}");
            }
            if started_at.elapsed() >= FIXTURE_TIMEOUT {
                let _ = child.kill();
                let _ = child.wait();
                panic!("fixture helper did not become ready");
            }
            thread::sleep(FIXTURE_POLL_INTERVAL);
        };

        let helper = Self {
            child,
            state_path,
            root,
            jump_pid,
            target_pid,
        };
        assert!(helper.root.exists(), "helper fixture root should exist");
        helper.assert_sshd_is_live(helper.jump_pid, "jump-sshd");
        helper.assert_sshd_is_live(helper.target_pid, "target-sshd");
        helper
    }

    fn assert_sshd_is_live(&self, pid: c_int, name: &str) {
        let root = self.root.join(name);
        let identity = SshdIdentity {
            config_path: root.join("sshd_config"),
            log_path: root.join("sshd.log"),
        };
        let process = process_arguments(pid);
        assert!(
            process
                .as_ref()
                .is_some_and(|process| identity.matches(process)),
            "helper {name} argv should match its fixture identity; got {process:?}"
        );
    }

    fn sshd_is_live(&self, pid: c_int, name: &str) -> bool {
        let root = self.root.join(name);
        let identity = SshdIdentity {
            config_path: root.join("sshd_config"),
            log_path: root.join("sshd.log"),
        };
        process_arguments(pid)
            .as_ref()
            .is_some_and(|process| identity.matches(process))
    }

    fn kill_and_wait(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

#[cfg(unix)]
impl Drop for FixtureHelper {
    fn drop(&mut self) {
        self.kill_and_wait();
        let _ = sweep_fixture_roots();
        let _ = fs::remove_file(&self.state_path);
    }
}

#[cfg(unix)]
fn fixture_helper_state_path_at(nanos: u128) -> PathBuf {
    let sequence = FIXTURE_HELPER_STATE_SEQ.fetch_add(1, Ordering::Relaxed);
    env::temp_dir().join(format!(
        "terminal-workspace-fixture-reaper-helper-{}-{nanos}-{sequence}",
        process::id()
    ))
}

#[cfg(unix)]
fn parse_fixture_helper_state(contents: &str) -> Option<(PathBuf, c_int, c_int)> {
    let mut lines = contents.lines();
    let root = PathBuf::from(lines.next()?);
    let jump_pid = lines.next()?.parse().ok()?;
    let target_pid = lines.next()?.parse().ok()?;
    Some((root, jump_pid, target_pid))
}

#[cfg(unix)]
#[test]
fn fixture_helper_state_paths_are_unique_when_clock_does_not_advance() {
    let fixed_nanos = 1_234_567_890;
    assert_ne!(
        fixture_helper_state_path_at(fixed_nanos),
        fixture_helper_state_path_at(fixed_nanos),
        "helper state paths must remain unique when macOS returns the same timestamp"
    );
}

#[cfg(unix)]
fn run_fixture_reaper_helper_if_requested() -> bool {
    let Some(state_path) = env::var_os(FIXTURE_REAPER_HELPER_STATE) else {
        return false;
    };
    let fixture = NativeTransportFixture::new();
    fs::write(
        state_path,
        format!(
            "{}\n{}\n{}\n",
            fixture._root.to_string_lossy(),
            fixture._jump_sshd.child.id(),
            fixture._target_sshd.child.id()
        ),
    )
    .expect("fixture helper state should be written");

    loop {
        thread::sleep(Duration::from_secs(60));
    }
}

#[cfg(unix)]
fn make_unlocked_orphan_sentinel() -> PathBuf {
    let _active_roots = fixture_roots()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let _reaper_lock = lock_fixture_reaper().expect("fixture reaper lock should be acquired");
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time should be after unix epoch")
        .as_nanos();
    let root = env::temp_dir().join(format!(
        "{TRANSPORT_FIXTURE_PREFIX}sentinel-{}-{suffix}",
        process::id()
    ));
    fs::create_dir_all(&root).expect("orphan sentinel root should be created");
    fs::write(root.join(FIXTURE_OWNER_LOCK), []).expect("orphan owner lock should be created");
    root
}

/// #292 negative control: without the startup sweep, SIGKILL leaves the root
/// and both sshd identities alive, so all three post-sweep assertions fail.
#[cfg(unix)]
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn localhost_ssh_transport_fixture_reaps_orphaned_sshd_after_sigkill() {
    if run_fixture_reaper_helper_if_requested() {
        return;
    }
    let mut helper =
        FixtureHelper::spawn("localhost_ssh_transport_fixture_reaps_orphaned_sshd_after_sigkill");
    helper.kill_and_wait();

    sweep_fixture_roots().expect("orphaned fixture should be swept");

    assert!(!helper.sshd_is_live(helper.jump_pid, "jump-sshd"));
    assert!(!helper.sshd_is_live(helper.target_pid, "target-sshd"));
    assert!(
        !helper.root.exists(),
        "orphaned fixture root should be removed"
    );
}

/// #292 negative control: without the startup sweep in make_fixture_root the
/// sentinel remains. The live-root assertions also prevent a pid-only
/// implementation from killing a sibling.
#[cfg(unix)]
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn localhost_ssh_transport_fixture_startup_reaps_orphan_and_spares_live_fixture() {
    if run_fixture_reaper_helper_if_requested() {
        return;
    }
    let helper = FixtureHelper::spawn(
        "localhost_ssh_transport_fixture_startup_reaps_orphan_and_spares_live_fixture",
    );
    let sentinel = make_unlocked_orphan_sentinel();

    let _startup_fixture = NativeTransportFixture::new();

    assert!(
        !sentinel.exists(),
        "fixture startup should remove an unlocked orphan"
    );
    assert!(helper.root.exists(), "live fixture root should be spared");
    assert!(helper.sshd_is_live(helper.jump_pid, "jump-sshd"));
    assert!(helper.sshd_is_live(helper.target_pid, "target-sshd"));
}

/// #151: a throwaway durable TOFU store rooted outside the session temp dirs,
/// so each test starts with nothing pinned and the file it writes can be read
/// back to prove the pin actually persisted.
#[cfg(unix)]
fn tofu_store(label: &str) -> NativeHostKeyStore {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time should be after unix epoch")
        .as_nanos();
    let root = env::temp_dir().join(format!("tw-tofu-{label}-{}-{nanos}", process::id()));
    fs::create_dir_all(&root).expect("tofu store root should be created");
    NativeHostKeyStore::new(&root).expect("tofu store")
}

/// #151: `allowUnknown` with nothing pinned must record the key it first sees,
/// and that record must survive the store being dropped and rebuilt.
///
/// Negative control: the credentials here are VALID, so with the verifier
/// removed the connection simply succeeds and nothing is written — the disk
/// assertion below fails. The test cannot pass just because auth failed.
#[cfg(unix)]
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn test_allow_unknown_tofu_pins_first_key() {
    let fixture = NativeTransportFixture::new();
    let mut host = fixture.direct_host.clone();
    host.host_key_policy = Some("allowUnknown".to_string());
    host.known_host_public_key = None;
    host.known_host_algorithm = None;

    let store = tofu_store("pins-first");
    let (session, mut channel) =
        connect_native_session(&host, &store).expect("first allowUnknown connect should succeed");
    let _ = channel.close();
    let _ = session.disconnect(None, "tofu pin test", None);

    let pattern = known_hosts_host_pattern(&host);
    let recorded = fs::read_to_string(store.path()).expect("the store must exist on disk");
    assert!(
        recorded.contains(&pattern),
        "first connect must PIN the key, not merely allow it; store held: {recorded}"
    );

    // Rebuild from the same path: a pin that does not survive is not TOFU.
    let reopened = NativeHostKeyStore::new(store.root()).expect("reopen");
    let (session, mut channel) = connect_native_session(&host, &reopened)
        .expect("second connect against the persisted pin should succeed");
    let _ = channel.close();
    let _ = session.disconnect(None, "tofu pin test", None);
}

/// #151: once pinned, a DIFFERENT host key must be refused before any
/// credential is sent.
///
/// Negative control: same valid credentials. Without the verifier this connect
/// succeeds, so the assertion on the error is what fails.
#[cfg(unix)]
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn test_allow_unknown_tofu_rejects_changed_key() {
    let fixture = NativeTransportFixture::new();
    let mut host = fixture.direct_host.clone();
    host.host_key_policy = Some("allowUnknown".to_string());
    host.known_host_public_key = None;
    host.known_host_algorithm = None;

    let store = tofu_store("rejects-changed");
    let (session, mut channel) = connect_native_session(&host, &store).expect("first connect pins");
    let _ = channel.close();
    let _ = session.disconnect(None, "tofu change test", None);

    // Simulate the server presenting a different key by rewriting the pin. That
    // is equivalent to the host key changing underneath us and avoids tearing
    // down and re-keying sshd mid-test.
    let pattern = known_hosts_host_pattern(&host);
    fs::write(
        store.path(),
        format!("{pattern} ssh-ed25519 AAAADIFFERENTKEYTHANPRESENTED\n"),
    )
    .expect("rewrite pin");

    let error = connect_native_session(&host, &store)
        .err()
        .expect("a changed host key must be refused, not connected");
    assert!(
        error.contains("Host key verification failed"),
        "unexpected error: {error}"
    );
    assert!(
        error.contains("Credentials were not sent"),
        "the message must make clear no credential was exposed: {error}"
    );
}

/// #151: requireTrusted must keep failing on a mismatch — TOFU must not become
/// a fallback that quietly repairs a bad explicit pin.
#[cfg(unix)]
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn test_require_trusted_still_rejects_mismatch() {
    let fixture = NativeTransportFixture::new();
    let mut host = fixture.direct_host.clone();
    host.host_key_policy = Some("requireTrusted".to_string());
    host.known_host_public_key = Some("AAAAWRONGPINNEDKEY".to_string());

    let store = tofu_store("require-trusted");
    let error = connect_native_session(&host, &store)
        .err()
        .expect("an explicit pin mismatch must be refused");
    assert!(
        error.contains("Trusted host key mismatch"),
        "unexpected error: {error}"
    );
    // TOFU must not have written anything for a requireTrusted host.
    assert!(
        !store.path().exists(),
        "requireTrusted must never fall through to the TOFU store"
    );
}

/// #483: the jump-host PTY session loop, end to end, through a real jump sshd
/// to a real target. The unit tests in `pty_session_loop_tests` cover its
/// failure and teardown paths against closed ports; this one covers the paths
/// that need a live login: the passphrase prompt the loop answers itself, the
/// remote environment command, input, resize and a clean exit.
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn jump_host_session_loop_runs_a_live_session_through_the_jump_sshd() {
    let fixture = NativeTransportFixture::new();
    let run = crate::pty_session_loop_tests::start_jump(fixture.jump_target_host.clone(), None);

    run.send(NativeSessionCommand::Resize {
        cols: 113,
        rows: 41,
    });
    run.send(NativeSessionCommand::Input(
        "printf 'env:%s:size:%s:end\\n' \"$TERMSNIP_FIXTURE\" \"$(stty size)\"; exit\n".to_string(),
    ));
    run.sink.wait_for_output("env:jump-target:size:41 113:end");
    run.finish();

    assert!(run.sink.errors().is_empty(), "{:?}", run.sink.errors());
    assert_eq!(
        run.sink.statuses(),
        vec!["connected".to_string(), "disconnected".to_string()]
    );
    crate::pty_session_loop_tests::assert_torn_down(&run);
}

/// MAINT-5 (2026-10-29 review): the stderrSemantics conformance entries were
/// only re-read, never exercised. This runs a native snippet that writes to
/// both streams, directly and through the jump host, and checks what the
/// corpus claims for the native side: remote stderr arrives in `stderr`
/// (possibly alongside ssh's own diagnostics), never in `stdout`, and the
/// exit code is carried through.
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn native_snippet_keeps_remote_stderr_out_of_stdout() {
    let fixture = NativeTransportFixture::new();
    let results = execute_native_snippet_request(SnippetExecutionRequest {
        command: "printf 'to-stdout'; printf 'to-stderr' >&2; exit 4".to_string(),
        targets: vec![
            SnippetExecutionTarget {
                host: fixture.direct_host.clone(),
                id: "direct".to_string(),
                label: "Direct".to_string(),
            },
            SnippetExecutionTarget {
                host: fixture.jump_target_host.clone(),
                id: "jump".to_string(),
                label: "Jump".to_string(),
            },
        ],
    })
    .expect("native snippet execution should succeed");

    assert_eq!(results.results.len(), 2);
    for result in &results.results {
        let id = &result.target_id;
        // `ends_with`, not equality: the snippet runs in a login shell, and a
        // login script on the test machine may print before it.
        assert!(
            result.stdout.ends_with("to-stdout") && !result.stdout.contains("to-stderr"),
            "{id}: stdout must hold the command's stdout and no stderr: {:?}",
            result.stdout
        );
        assert!(
            result.stderr.contains("to-stderr"),
            "{id}: remote stderr must reach stderr: {:?}",
            result.stderr
        );
        assert_eq!(result.exit_code, Some(4), "{id}");
        assert!(!result.ok, "{id}: a non-zero exit is not ok");
    }
}

/// Found in a bug hunt on 2026-11-14: interactive sftp reports a failed
/// command by printing a line and showing its prompt again, and the native
/// file browser took the prompt as success. A failed mkdir or rename must now
/// come back as an error, while the successful ones still succeed.
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn native_sftp_reports_a_failed_command_as_an_error() {
    let fixture = NativeTransportFixture::new();
    let host = fixture.direct_host.clone();
    let mkdir = |path: &str| {
        tauri::async_runtime::block_on(terminal_workspace_sftp_create_directory(SftpPathRequest {
            host: host.clone(),
            path: path.to_string(),
        }))
    };

    assert!(mkdir("made-once").is_ok(), "a first mkdir succeeds");
    assert!(
        mkdir("made-once").is_err(),
        "a second mkdir of the same folder must fail"
    );

    let rename =
        tauri::async_runtime::block_on(terminal_workspace_sftp_rename_entry(SftpRenameRequest {
            current_path: "does-not-exist".to_string(),
            host: host.clone(),
            next_path: "still-does-not-exist".to_string(),
        }));
    let Err(message) = rename else {
        panic!("renaming a missing entry must fail");
    };
    assert!(
        message.contains("No such file") || message.contains("not found"),
        "the error names the reason: {message}"
    );
}

#[cfg(unix)]
const SPACED_PATHS_CHILD: &str = "TERMSNIP_SPACED_PATHS_CHILD";

/// The app data folder and a key's folder can both contain spaces. Runs the
/// control session (transfers, snippets, tunnels) and a jump connection with
/// real OpenSSH and checks that both use exactly those files.
///
/// The app publishes the durable store's path once per process, and another
/// test needs it unpublished, so the body runs in a child test process.
#[cfg(unix)]
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn openssh_sessions_use_files_in_folders_with_spaces() {
    if env::var_os(SPACED_PATHS_CHILD).is_none() {
        let output = Command::new(env::current_exe().expect("test executable should resolve"))
            .arg("openssh_sessions_use_files_in_folders_with_spaces")
            .args(["--ignored", "--nocapture"])
            .env(SPACED_PATHS_CHILD, "1")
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

    let fixture = NativeTransportFixture::new();
    let store = SharedNativeHostKeyStore::new(
        NativeHostKeyStore::new(&fixture._root.join("Application Support"))
            .expect("store should be created"),
    );
    crate::native_host_keys::publish_durable_host_keys(store.clone());

    let key_dir = fixture._root.join("Key Files");
    fs::create_dir_all(&key_dir).expect("key folder should be created");
    let key_path = key_dir.join("100% \"mine\"");
    generate_keypair(&key_path, "ed25519", None);
    let public_key =
        fs::read(key_dir.join("100% \"mine\".pub")).expect("public key should be readable");
    for server in ["jump-sshd", "target-sshd"] {
        fs::write(
            fixture._root.join(server).join("authorized_keys"),
            &public_key,
        )
        .expect("authorized_keys should be written");
    }

    let unpinned = |host: &BackendHostConnection| BackendHostConnection {
        host_key_policy: Some("allowUnknown".to_string()),
        known_host_algorithm: None,
        known_host_public_key: None,
        passphrase: String::new(),
        private_key_path: key_path.to_string_lossy().into_owned(),
        ..host.clone()
    };
    let direct = unpinned(&fixture.direct_host);
    let jump = unpinned(
        fixture
            .jump_target_host
            .jump_host
            .as_deref()
            .expect("fixture should have a jump host"),
    );
    let mut through_jump = unpinned(&fixture.jump_target_host);
    through_jump.jump_host = Some(Box::new(jump.clone()));

    for host in [&direct, &through_jump] {
        let output = with_native_ssh_control_session(host, &next_native_session_id(), |context| {
            run_native_ssh_command(context, "printf SPACED_PATHS_OK")
        })
        .expect("a session using files in folders with spaces should connect");
        assert!(String::from_utf8_lossy(&output.stdout).contains("SPACED_PATHS_OK"));
    }

    // The app's own reader finds what OpenSSH recorded, for both servers.
    for (host, server) in [(&direct, "target-sshd"), (&jump, "jump-sshd")] {
        let (algorithm, key) =
            parse_public_key(&fixture._root.join(server).join("ssh_host_ed25519_key.pub"));
        assert_eq!(
            store.verify_or_pin(&known_hosts_host_pattern(host), &algorithm, &key),
            Ok(HostKeyVerdict::Matches),
            "{server} should already be recorded in the app's known_hosts file"
        );
    }
    assert!(!fixture._root.join("Application").exists());

    // A server whose key has changed since is refused, at either position.
    for (changed, server) in [(&direct, "jump-sshd"), (&jump, "target-sshd")] {
        let (algorithm, key) =
            parse_public_key(&fixture._root.join(server).join("ssh_host_ed25519_key.pub"));
        fs::write(
            store.path(),
            format!("{} {algorithm} {key}\n", known_hosts_host_pattern(changed)),
        )
        .expect("the recorded key should be replaced");
        assert!(
            answering_port(&through_jump).is_err(),
            "a different key recorded for {} should stop the connection",
            known_hosts_host_pattern(changed)
        );
    }
}

/// Runs a command through the shared connection and returns the port of the
/// server that ran it.
#[cfg(unix)]
fn answering_port(host: &BackendHostConnection) -> Result<String, String> {
    let output = with_native_ssh_control_session(host, &next_native_session_id(), |context| {
        run_native_ssh_command(context, "printf 'port=%s;' \"${SSH_CONNECTION##* }\"")
    })?;
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    stdout
        .split_once("port=")
        .and_then(|(_, rest)| rest.split_once(';'))
        .map(|(port, _)| port.to_string())
        .ok_or_else(|| format!("no server answered: {stdout}"))
}

#[cfg(unix)]
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn commands_through_a_jump_host_run_on_the_final_host() {
    let fixture = NativeTransportFixture::new();
    let host = &fixture.jump_target_host;
    let jump = host
        .jump_host
        .as_deref()
        .expect("fixture should have a jump host");

    for _ in 0..3 {
        assert_eq!(answering_port(host), Ok(host.port.to_string()));
    }

    let mut other_target_key = host.clone();
    other_target_key.known_host_public_key = jump.known_host_public_key.clone();
    assert!(answering_port(&other_target_key).is_err());

    let mut other_jump_key = host.clone();
    other_jump_key.jump_host = Some(Box::new(BackendHostConnection {
        known_host_public_key: host.known_host_public_key.clone(),
        ..jump.clone()
    }));
    assert!(answering_port(&other_jump_key).is_err());
}

#[cfg(unix)]
const HOST_CERTIFICATE_CHILD: &str = "TERMSNIP_HOST_CERTIFICATE_CHILD";

/// A server that offers a host certificate, besides its key or alone, is known
/// by its key, so the terminal and OpenSSH agree whichever of them connects
/// first. In a child process for the same reason as the test above.
#[cfg(unix)]
#[test]
#[ignore = "requires an unsandboxed localhost sshd runtime"]
fn a_server_with_a_host_certificate_connects_both_ways() {
    if env::var_os(HOST_CERTIFICATE_CHILD).is_none() {
        let output = Command::new(env::current_exe().expect("test executable should resolve"))
            .arg("a_server_with_a_host_certificate_connects_both_ways")
            .args(["--ignored", "--nocapture"])
            .env(HOST_CERTIFICATE_CHILD, "1")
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

    let fixture = NativeTransportFixture::new();
    let store = SharedNativeHostKeyStore::new(
        NativeHostKeyStore::new(&fixture._root.join("app-data")).expect("store"),
    );
    crate::native_host_keys::publish_durable_host_keys(store.clone());
    let authority = fixture._root.join("authority");
    generate_keypair(&authority, "ed25519", None);

    // The kind of key with a certificate, the only name offered if any, and the
    // server's other keys, which have none.
    let servers: [(&str, Option<&str>, &[&str]); 7] = [
        ("ed25519", None, &[]),
        ("rsa", None, &[]),
        ("ed25519", Some("ssh-ed25519-cert-v01@openssh.com"), &[]),
        ("rsa", Some("rsa-sha2-512-cert-v01@openssh.com"), &[]),
        (
            "ecdsa",
            Some("ecdsa-sha2-nistp256-cert-v01@openssh.com"),
            &[],
        ),
        ("rsa", None, &["ed25519", "ecdsa"]),
        ("ecdsa", None, &["ed25519", "rsa"]),
    ];
    for (index, (key_type, only, other_types)) in servers.into_iter().enumerate() {
        let server = fixture._root.join(format!("certificate-{index}"));
        fs::create_dir(&server).expect("server folder");
        let host_key = server.join("host_key");
        generate_keypair(&host_key, key_type, None);
        let signed = Command::new("/usr/bin/ssh-keygen")
            .args(["-q", "-h", "-I", "fixture", "-n", "127.0.0.1", "-s"])
            .arg(&authority)
            .arg(server.join("host_key.pub"))
            .output()
            .expect("ssh-keygen should run");
        assert!(signed.status.success(), "{signed:?}");
        let certificate = server.join("host_key-cert.pub");
        let mut extra_config = format!("HostCertificate {}\n", certificate.to_string_lossy());
        if let Some(algorithm) = only {
            extra_config.push_str(&format!("HostKeyAlgorithms {algorithm}\n"));
        }
        let mut other_keys = Vec::new();
        for other_type in other_types {
            let path = server.join(format!("other_{other_type}"));
            generate_keypair(&path, other_type, None);
            extra_config.push_str(&format!("HostKey {}\n", path.to_string_lossy()));
            other_keys.push(parse_public_key(&path.with_extension("pub")));
        }
        let port = reserve_port();
        extra_config.push_str(&format!("ListenAddress [::1]:{port}\n"));
        let _sshd = spawn_sshd_with(
            &server,
            port,
            &fixture.direct_host.username,
            &fixture._root.join("target-sshd/authorized_keys"),
            &host_key,
            &extra_config,
        );

        let (algorithm, key) = parse_public_key(&server.join("host_key.pub"));
        let unapproved = BackendHostConnection {
            host_key_policy: Some("allowUnknown".to_string()),
            known_host_algorithm: None,
            known_host_public_key: None,
            port: u32::from(port),
            ..fixture.direct_host.clone()
        };
        let approved = BackendHostConnection {
            known_host_algorithm: Some(algorithm.clone()),
            known_host_public_key: Some(key.clone()),
            ..unapproved.clone()
        };
        let terminal = |host: &BackendHostConnection| {
            connect_native_session(host, &store)
                .map(|_| ())
                .map_err(|error| error.message)
        };
        let openssh = |host: &BackendHostConnection| {
            with_native_ssh_control_session(host, &next_native_session_id(), |context| {
                run_native_ssh_command(context, "true").map(|_| ())
            })
        };

        for terminal_first in [true, false] {
            fs::write(store.path(), "").expect("empty list");
            if terminal_first {
                terminal(&unapproved).expect("terminal first");
                openssh(&unapproved).expect("then OpenSSH");
            } else {
                openssh(&unapproved).expect("OpenSSH first");
                terminal(&unapproved).expect("then the terminal");
            }
            assert_eq!(
                fs::read_to_string(store.path()).expect("list"),
                format!(
                    "{} {algorithm} {key}\n",
                    known_hosts_host_pattern(&unapproved)
                )
            );
        }

        // The server's other keys, recorded or approved.
        for (algorithm, key) in &other_keys {
            let pattern = known_hosts_host_pattern(&unapproved);
            fs::write(store.path(), format!("{pattern} {algorithm} {key}\n")).expect("list");
            let approved = BackendHostConnection {
                known_host_algorithm: Some(algorithm.clone()),
                known_host_public_key: Some(key.clone()),
                ..unapproved.clone()
            };
            for host in [&unapproved, &approved] {
                terminal(host).expect(algorithm);
                openssh(host).expect(algorithm);
            }
        }

        // An IPv6 address in a spelling that OpenSSH would shorten.
        let compressed = |host: &BackendHostConnection| BackendHostConnection {
            hostname: "::1".to_string(),
            ..host.clone()
        };
        let ipv6 = |host: &BackendHostConnection| BackendHostConnection {
            hostname: "0:0:0:0:0:0:0:1".to_string(),
            ..host.clone()
        };
        openssh(&ipv6(&approved)).expect("an approved IPv6 address");
        // The app's spelling and OpenSSH's: one key, whoever records it first.
        let record = |name: &str| format!("[{name}]:{port} {algorithm} {key}\n");
        let (app, own) = (record("0:0:0:0:0:0:0:1"), record("::1"));
        fs::write(store.path(), "").expect("list");
        openssh(&ipv6(&unapproved)).expect("OpenSSH by IPv6");
        terminal(&ipv6(&unapproved)).expect("then the terminal");
        assert_eq!(fs::read_to_string(store.path()).expect("list"), own);
        fs::write(store.path(), "").expect("list");
        terminal(&ipv6(&unapproved)).expect("the terminal by IPv6");
        openssh(&ipv6(&unapproved)).expect("then OpenSSH");
        assert_eq!(
            fs::read_to_string(store.path()).expect("list"),
            app.clone() + &own
        );
        // From one spelling to the other, with the key as recorded or another one.
        let (_, wrong_key) = parse_public_key(&authority.with_extension("pub"));
        let wrong = |list: &str| {
            list.replace(&algorithm, "ssh-ed25519")
                .replace(&key, &wrong_key)
        };
        for (list, host) in [(&app, compressed(&unapproved)), (&own, ipv6(&unapproved))] {
            for connect in [&terminal as &dyn Fn(&BackendHostConnection) -> _, &openssh] {
                fs::write(store.path(), list).expect("list");
                connect(&host).expect("the recorded key in another spelling");
                fs::write(store.path(), wrong(list)).expect("list");
                connect(&host).expect_err("a changed key in another spelling");
            }
        }

        // Recorded by certificate in an earlier version.
        let pattern = known_hosts_host_pattern(&unapproved);
        let (_, blob) = parse_public_key(&certificate);
        fs::write(store.path(), format!("{pattern} unknown {blob}\n")).expect("old list");
        terminal(&unapproved).expect("the terminal reads the old record");
        openssh(&unapproved).expect("and so does OpenSSH");

        // Another key than the one recorded or approved. Most of these servers
        // have no key of that kind at all.
        let (other_algorithm, other_key) = parse_public_key(&PathBuf::from(format!(
            "{}.pub",
            authority.to_string_lossy()
        )));
        fs::write(
            store.path(),
            format!("{pattern} {other_algorithm} {other_key}\n"),
        )
        .expect("changed list");
        let changed = BackendHostConnection {
            known_host_algorithm: Some(other_algorithm),
            known_host_public_key: Some(other_key),
            ..unapproved.clone()
        };
        for host in [&unapproved, &changed] {
            let error = terminal(host).expect_err("a changed key is refused");
            assert!(
                error.contains("Host key verification failed")
                    || error.contains("Trusted host key mismatch"),
                "{error}"
            );
            openssh(host).expect_err("a changed key is refused by OpenSSH");
        }
        terminal(&approved).expect("an approved key connects in the terminal");
        openssh(&approved).expect("an approved key connects with OpenSSH");

        // Installing a key makes the same decision. This one cannot sign in, so
        // it gets no further than that. Last, as sshd soon turns away an address
        // that fails to sign in.
        let install = |host: &BackendHostConnection| {
            let private_key_path = authority.to_string_lossy().into_owned();
            let request = CopyKeyToHostRequest {
                private_key_path: private_key_path.clone(),
                host: BackendHostConnection {
                    private_key_path,
                    ..host.clone()
                },
            };
            match copy_key_to_host_blocking(&request, &store).failure {
                Some(CopyKeyToHostFailure::RemoteCommandFailed {
                    command: RemoteCommandFailure::SshFailed { stage },
                    ..
                }) => stage,
                _ => panic!("the key should not be installed"),
            }
        };
        assert_eq!(install(&unapproved), SshFailureStage::HostKeyVerification);
        for (algorithm, key) in &other_keys {
            fs::write(store.path(), format!("{pattern} {algorithm} {key}\n")).expect("list");
            assert_eq!(install(&unapproved), SshFailureStage::Authentication);
        }
    }
}
