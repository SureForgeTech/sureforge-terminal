import errno
import fcntl
import os
import pathlib
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time


def probe(executable, recorder):
    with tempfile.TemporaryDirectory(prefix="cursor-pty-") as folder:
        root = pathlib.Path(folder)
        env = dict(
            HOME=folder,
            TMPDIR=folder,
            PATH="/usr/bin:/bin:/usr/sbin:/sbin",
            SHELL="/bin/zsh",
            LANG="en_US.UTF-8",
            TERM="xterm-256color",
            COLORTERM="truecolor",
            AGENT_CLI_CREDENTIAL_STORE="file",
            CURSOR_NO_AUTO_UPDATE="1",
            NO_OPEN_BROWSER="1",
        )
        try:
            result = subprocess.run([executable, "status"], env=env, cwd=root,
                                    capture_output=True, text=True, timeout=20)
            print("Cursor status:", result.returncode, result.stdout.strip(), result.stderr.strip())
        except subprocess.TimeoutExpired:
            print("Cursor status timed out.")
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(root)
            command = ["/usr/bin/script", "-qF", str(root / "transcript"), executable] if recorder else [executable]
            os.execve(command[0], command, env)
        transcript = bytearray()
        child_exit = None
        try:
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
            deadline = time.monotonic() + 45
            while time.monotonic() < deadline:
                if not select.select([fd], [], [], 1)[0]:
                    continue
                try:
                    data = os.read(fd, 65536)
                except OSError as error:
                    if error.errno == errno.EIO:
                        break
                    raise
                if not data:
                    break
                transcript.extend(data)
                if b"Press any key to log in" in transcript:
                    time.sleep(1.5)
                    os.write(fd, b"\x03")
                    break
            deadline = time.monotonic() + 4
            while time.monotonic() < deadline:
                waited, child_exit = os.waitpid(pid, os.WNOHANG)
                if waited:
                    break
                child_exit = None
                if select.select([fd], [], [], 0.1)[0]:
                    try:
                        transcript.extend(os.read(fd, 65536))
                    except OSError as error:
                        if error.errno != errno.EIO:
                            raise
        finally:
            # Close the PTY before reaping a child that can be flushing tty output.
            os.close(fd)
            if child_exit is None:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                for _ in range(20):
                    if os.waitpid(pid, os.WNOHANG)[0]:
                        break
                    time.sleep(0.1)
        visible = re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", transcript)
        print(f"Cursor screen with BSD script={recorder}:", repr(visible[-900:]))
        exit_code = None if child_exit is None else os.waitstatus_to_exitcode(child_exit)
        print(f"Cursor exit after Ctrl+C (BSD script={recorder}): {exit_code}")
        return b"Press any key to log in" in visible


bare = probe(sys.argv[1], False)
wrapped = probe(sys.argv[1], True)
print(f"Bare PTY login screen={bare}; BSD script PTY login screen={wrapped}")
raise SystemExit(0 if bare and wrapped else 1)
