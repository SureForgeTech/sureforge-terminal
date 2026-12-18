#!/usr/bin/env bash
set -euo pipefail

fixtures="$(cd "$(dirname "$0")" && pwd)"
bundle_root=$1
app=$(find "$(cd "$bundle_root" && pwd -P)" -maxdepth 1 -name '*.app' -type d -print)
test -d "$app"
executable=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")
test -x "$app/Contents/MacOS/$executable"
TERMINAL_FIXTURE=$(mktemp -d "$RUNNER_TEMP/terminal-cli.XXXXXXXX")
export TERMINAL_FIXTURE
export ZDOTDIR="$TERMINAL_FIXTURE"
export OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_DEFAULT_PLUGINS=1
export AGENT_CLI_CREDENTIAL_STORE=file CURSOR_NO_AUTO_UPDATE=1 NO_OPEN_BROWSER=1
mkdir -p "$TERMINAL_FIXTURE/bin" "$TERMINAL_FIXTURE/project"

npm install --prefix "$TERMINAL_FIXTURE/opencode" --no-audit --no-fund @opencode/cli@2.5.1
mkdir "$TERMINAL_FIXTURE/cursor-dist"
cursor_archive="$TERMINAL_FIXTURE/cursor.tar.gz"
curl -fsSL --retry 2 https://downloads.cursor.com/lab/2026.12.15-99da7c2/darwin/arm64/agent-cli-package.tar.gz \
  -o "$cursor_archive"
printf '%s  %s\n' d2b3a158776ff32817672cce28e516bf9a0d0e589c7ee37e93ff5c7cf6f1a9dd "$cursor_archive" | shasum -a 256 -c
tar -xzf "$cursor_archive" --strip-components=1 -C "$TERMINAL_FIXTURE/cursor-dist"
export PATH="$TERMINAL_FIXTURE/bin:$TERMINAL_FIXTURE/opencode/node_modules/.bin:$PATH"
export TERMINAL_CURSOR="$TERMINAL_FIXTURE/cursor-dist/cursor-agent"
opencode --version
HOME="$TERMINAL_FIXTURE" "$TERMINAL_CURSOR" --version

model_pid=
cleanup() {
  if [[ -s "$TERMINAL_FIXTURE/app.pid" ]]; then
    kill "$(cat "$TERMINAL_FIXTURE/app.pid")" 2>/dev/null || true
  fi
  if [[ -n "$model_pid" ]]; then kill "$model_pid" 2>/dev/null || true; wait "$model_pid" || true; fi
}
trap cleanup EXIT

python3 -u "$fixtures/model-fixture.py" "$TERMINAL_FIXTURE/model.json" &
model_pid=$!
for _ in {1..30}; do
  [[ -s "$TERMINAL_FIXTURE/model.json" ]] && break
  sleep 1
done
test -s "$TERMINAL_FIXTURE/model.json"

cat > "$TERMINAL_FIXTURE/bin/terminalopencode" <<'COMMAND'
#!/bin/bash
set -euo pipefail
cd "$TERMINAL_FIXTURE/project"
export OPENCODE_CONFIG="$TERMINAL_FIXTURE/model.json" TERMINAL_FIXTURE_API_KEY=synthetic
/usr/bin/script -qF "$TERMINAL_FIXTURE/opencode.log" opencode --standalone
touch "$TERMINAL_FIXTURE/opencode-returned"
COMMAND
cat > "$TERMINAL_FIXTURE/bin/terminalcursor" <<'COMMAND'
#!/bin/bash
set -euo pipefail
cd "$TERMINAL_FIXTURE/project"
run_name=${1:-cursor}
cursor_home=$(mktemp -d "$TERMINAL_FIXTURE/cursor-home.XXXXXXXX")
log="$TERMINAL_FIXTURE/$run_name.log"
stty size > "$TERMINAL_FIXTURE/$run_name-size"
touch "$TERMINAL_FIXTURE/$run_name-started"
case "$TERMINAL_CURSOR_ENVIRONMENT" in
  ordinary)
    /usr/bin/script -qF "$log" "$TERMINAL_CURSOR"
    ;;
  redirected|private-tmp)
    export HOME="$cursor_home"
    export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share"
    export XDG_STATE_HOME="$HOME/.local/state" XDG_CACHE_HOME="$HOME/.cache"
    if [[ "$TERMINAL_CURSOR_ENVIRONMENT" == private-tmp ]]; then export TMPDIR="$HOME"; fi
    /usr/bin/script -qF "$log" "$TERMINAL_CURSOR"
    ;;
  isolated)
    /usr/bin/env -i HOME="$cursor_home" TMPDIR="$cursor_home" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  SHELL=/bin/zsh LANG=en_US.UTF-8 TERM="${TERM:-xterm-256color}" COLORTERM="${COLORTERM:-truecolor}" \
  AGENT_CLI_CREDENTIAL_STORE=file CURSOR_NO_AUTO_UPDATE=1 NO_OPEN_BROWSER=1 \
  /usr/bin/script -qF "$log" "$TERMINAL_CURSOR"
    ;;
  *) echo "Unknown Cursor test mode" >&2; exit 1 ;;
esac
touch "$TERMINAL_FIXTURE/$run_name-returned"
COMMAND
cat > "$TERMINAL_FIXTURE/bin/terminalkeys" <<'COMMAND'
#!/bin/bash
set -euo pipefail
[[ "$TERM" = xterm-256color && "$COLORTERM" = truecolor ]]
exec python3 -c 'import os, pathlib, termios, tty
root = pathlib.Path(os.environ["TERMINAL_FIXTURE"])
fd = os.open("/dev/tty", os.O_RDWR)
settings = termios.tcgetattr(fd)
try:
    tty.setraw(fd)
    (root / "key-ready").touch()
    if os.read(fd, 1) != bytes([6]):
        raise SystemExit("expected the Control-F byte")
    (root / "key-passed").touch()
finally:
    termios.tcsetattr(fd, termios.TCSANOW, settings)
    os.close(fd)'
COMMAND
chmod +x "$TERMINAL_FIXTURE/bin/"*
xcrun swiftc -target arm64-apple-macosx15.0 "$fixtures/driver.swift" -o "$TERMINAL_FIXTURE/driver"
if ! "$TERMINAL_FIXTURE/driver" "$app" "$TERMINAL_FIXTURE"; then
  python3 - "$TERMINAL_FIXTURE" <<'PYLOG'
from pathlib import Path
import re
import sys

root = Path(sys.argv[1])
for log in sorted(root.glob("cursor*.log")):
    size = (root / f"{log.stem}-size").read_text().strip()
    visible = re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", b"", log.read_bytes())
    print(f"{log.name}, rows and columns: {size}. Last visible output:", repr(visible[-1800:].decode("utf-8", "replace")))
PYLOG
  exit 1
fi
