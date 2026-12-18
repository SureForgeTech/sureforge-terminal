#!/usr/bin/env bash
set -euo pipefail

fixtures="$(cd "$(dirname "$0")" && pwd)"
bundle_root=$1
app=$(find "$bundle_root" -maxdepth 1 -name '*.app' -type d -print)
test -d "$app"
executable=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")
test -x "$app/Contents/MacOS/$executable"
TERMINAL_FIXTURE=$(mktemp -d "$RUNNER_TEMP/terminal-cli.XXXXXXXX")
export TERMINAL_FIXTURE
export ZDOTDIR="$TERMINAL_FIXTURE"
export OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_DEFAULT_PLUGINS=1
export AGENT_CLI_CREDENTIAL_STORE=file CURSOR_NO_AUTO_UPDATE=1 NO_OPEN_BROWSER=1
mkdir -p "$TERMINAL_FIXTURE/bin" "$TERMINAL_FIXTURE/cursor-home" "$TERMINAL_FIXTURE/project"

npm install --prefix "$TERMINAL_FIXTURE/opencode" --no-audit --no-fund @opencode/cli@2.5.1
curl -fsSL --retry 2 https://cursor.com/install -o "$TERMINAL_FIXTURE/cursor-install.sh"
HOME="$TERMINAL_FIXTURE/cursor-home" bash "$TERMINAL_FIXTURE/cursor-install.sh"
cursor_bin="$TERMINAL_FIXTURE/cursor-home/.local/bin"
export PATH="$TERMINAL_FIXTURE/bin:$TERMINAL_FIXTURE/opencode/node_modules/.bin:$cursor_bin:$PATH"
opencode --version
if command -v cursor-agent >/dev/null; then
  TERMINAL_CURSOR="$(command -v cursor-agent)"
else
  TERMINAL_CURSOR="$(command -v agent)"
fi
export TERMINAL_CURSOR
"$TERMINAL_CURSOR" --version

app_pid=
model_pid=
cleanup() {
  if [[ -n "$app_pid" ]]; then kill "$app_pid" 2>/dev/null || true; wait "$app_pid" || true; fi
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
export HOME="$TERMINAL_FIXTURE/cursor-home"
/usr/bin/script -qF "$TERMINAL_FIXTURE/cursor.log" "$TERMINAL_CURSOR"
touch "$TERMINAL_FIXTURE/cursor-returned"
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
"$app/Contents/MacOS/$executable" >"$TERMINAL_FIXTURE/app.log" 2>&1 &
app_pid=$!
if ! "$TERMINAL_FIXTURE/driver" "$app_pid" "$TERMINAL_FIXTURE"; then
  tail -25 "$TERMINAL_FIXTURE/app.log"
  exit 1
fi
