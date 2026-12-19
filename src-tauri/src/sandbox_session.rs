//! Fixed native PTY entry points to the locally installed Sandbox launcher.
use portable_pty::CommandBuilder;
use std::{fs, os::unix::fs::PermissionsExt, path::Path};

pub(crate) enum SandboxSession {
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

    pub(crate) fn label(&self) -> &'static str {
        match self {
            Self::OpenCode => "Sandbox OpenCode",
            Self::Cursor => "Sandbox Cursor",
            Self::CursorSignIn => "Sandbox Cursor sign-in",
            Self::Check => "Sandbox health check",
        }
    }

    fn subcommand(&self) -> &'static str {
        match self {
            Self::OpenCode => "open",
            Self::Cursor => "cursor",
            Self::CursorSignIn => "cursor-login",
            Self::Check => "check",
        }
    }

    pub(crate) fn command(&self, home: &Path) -> Result<CommandBuilder, String> {
        let unavailable =
            "Install SureForge Sandbox on this Mac, then reconnect. Its oss-lane launcher is missing or unavailable.";
        if !home.is_absolute() {
            return Err(unavailable.to_string());
        }
        let launcher = home
            .join(".local/bin/oss-lane")
            .canonicalize()
            .map_err(|_| unavailable.to_string())?;
        let file = fs::metadata(&launcher).map_err(|_| unavailable.to_string())?;
        let mode = file.permissions().mode();
        if !file.is_file() || mode & 0o100 == 0 || mode & 0o022 != 0 {
            return Err(unavailable.to_string());
        }

        // No login shell, arbitrary arguments, host credentials, or environment
        // overrides. The installed launcher owns the VM boundary and diagnostics.
        let mut command = CommandBuilder::new(launcher);
        command.env_clear();
        command.env("HOME", home);
        command.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
        command.env("TERM", "xterm-256color");
        command.cwd("/");
        command.arg(self.subcommand());
        Ok(command)
    }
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
}
