#!/usr/bin/env bash
# Install the previous release on this Mac, save a host in it, replace it with
# the new disk image, and check that the new app is signed, starts and keeps the
# host. It replaces the app in /Applications and the app's saved data, so it only
# runs on a disposable GitHub-hosted runner.
#
# Usage: native-upgrade-check.sh <previous.dmg> <new.dmg> <new version> <evidence dir>
# EXPECT_SHELL=0 is for versions before 0.6.0, which start without a shell. It
# also skips two checks that need one or a newer app: that the new app read and
# saved the host list again, and that it is registered for terminal-workspace:// links.
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != "true" || "${RUNNER_ENVIRONMENT:-}" != "github-hosted" ]]; then
  echo "ERROR: this check replaces the installed app and its data; it runs only on a GitHub-hosted runner." >&2
  exit 1
fi
if (( $# != 4 )); then
  echo "Usage: native-upgrade-check.sh <previous.dmg> <new.dmg> <new version> <evidence dir>" >&2
  exit 1
fi

previous_dmg="$1"
new_dmg="$2"
new_version="$3"
evidence="$4"
app="/Applications/Terminal Workspace.app"
binary_dir="$app/Contents/MacOS/"
database="$HOME/Library/Application Support/com.abdenterprises.terminalworkspace/terminalworkspace.db"
reports="$HOME/Library/Logs/DiagnosticReports"
marker="Upgrade check host"
mkdir -p "$evidence"

app_pid() { pgrep -f "^$binary_dir" | head -n 1 || true; }

install_from() {
  local mount
  mount="$(mktemp -d)"
  hdiutil attach "$1" -nobrowse -mountpoint "$mount" -readonly > /dev/null
  rm -rf -- "/Applications/Terminal Workspace.app"
  ditto "$mount/Terminal Workspace.app" "$app"
  # Spotlight can hold a fresh volume for a moment.
  local tries
  for (( tries = 0; tries < 5; tries++ )); do
    if hdiutil detach "$mount" > /dev/null; then return 0; fi
    sleep 2
  done
  hdiutil detach "$mount" -force > /dev/null
}

start_app() {
  # Right after the previous copy ended, macOS can still refuse for a moment.
  open -a "$app" || { sleep 3; open -a "$app"; }
  local waited
  for (( waited = 0; waited < 60; waited++ )); do
    if [[ -n "$(app_pid)" ]]; then return 0; fi
    sleep 0.5
  done
  echo "ERROR: the app did not start." >&2
  return 1
}

stop_app() {
  local pid waited
  pid="$(app_pid)"
  if [[ -z "$pid" ]]; then
    echo "ERROR: the app was no longer running." >&2
    return 1
  fi
  kill "$pid"
  for (( waited = 0; waited < 20; waited++ )); do
    if ! kill -0 "$pid" 2> /dev/null; then return 0; fi
    sleep 0.5
  done
  kill -9 "$pid"
}

signing_team() { codesign --display --verbose=2 "$1" 2>&1 | sed -n 's/^TeamIdentifier=//p'; }

saved_hosts() { sqlite3 -readonly "$database" "SELECT payload FROM hosts_store WHERE id = 'state';"; }

save_test_host() {
  sqlite3 "$database" "INSERT OR REPLACE INTO hosts_store (id, payload, updated_at) VALUES ('state', json_object(
    'version', 2,
    'state', json_object('pendingSecretCleanupIds', json('[]'), 'hosts', json_array(json_object(
      'id', 'upgrade-check-host', 'label', '$marker', 'protocol', 'ssh',
      'hostname', 'server.example.com', 'username', 'user', 'port', 22,
      'authMethod', 'none', 'privateKeyPath', '', 'group', '', 'tags', json('[]'),
      'note', '', 'favorite', json('false'), 'keyLabel', '', 'hostKeyPolicy', 'requireTrusted',
      'agentForwarding', json('false'), 'environment', json('{}'), 'sftpRoot', '',
      'snippetCount', 0, 'forwardingCount', 0,
      'createdAt', '2026-01-01T00:00:00.000Z', 'updatedAt', '2026-01-01T00:00:00.000Z')))),
    '2026-01-01T00:00:00.000Z');"
}

echo "== Previous release"
install_from "$previous_dmg"
/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$app/Contents/Info.plist"
previous_team="$(signing_team "$app")"
start_app
for (( waited = 0; waited < 60; waited++ )); do
  if [[ -f "$database" ]] && sqlite3 -readonly "$database" "SELECT count(*) FROM hosts_store;" > /dev/null 2>&1; then break; fi
  sleep 0.5
done
sleep 5
stop_app

echo "== Save a host in it"
save_test_host
start_app
sleep 8
stop_app
saved_hosts | grep -qF "$marker"
# From 0.6.0 the app adds its own local shell to the list. Start the new release
# from a list without it, because the last check looks for the new app adding it.
save_test_host

echo "== New release"
install_from "$new_dmg"
installed="$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$app/Contents/Info.plist")"
if [[ "$installed" != "$new_version" ]]; then
  echo "ERROR: the disk image holds version $installed, not $new_version." >&2
  exit 1
fi
codesign --verify --deep --strict --verbose=2 "$app"
codesign --display --verbose=2 "$app" 2>&1 | grep -E "^(Identifier|Authority|TeamIdentifier|Timestamp)="
if [[ -z "$previous_team" || "$(signing_team "$app")" != "$previous_team" ]]; then
  echo "ERROR: the new app is not signed by the same team as the previous release." >&2
  exit 1
fi
spctl --assess --type execute --verbose=2 "$app"
xcrun stapler validate "$app"
spctl --assess --type open --context context:primary-signature --verbose=2 "$new_dmg"
xcrun stapler validate "$new_dmg"

touch "$evidence/started"
start_app
pid="$(app_pid)"
if [[ "${EXPECT_SHELL:-1}" == "1" ]]; then
  shell_pid=""
  for (( waited = 0; waited < 60; waited++ )); do
    shell_pid="$(pgrep -P "$pid" | head -n 1 || true)"
    if [[ -n "$shell_pid" ]]; then break; fi
    sleep 0.5
  done
  if [[ -z "$shell_pid" ]]; then
    screencapture -x "$evidence/new-release.png" || true
    echo "ERROR: the app started no shell." >&2
    exit 1
  fi
  echo "The app started: $(ps -o command= -p "$shell_pid")"
  # macOS refuses to open a link that no installed app is registered for. It can
  # take a moment to read the replaced app again. This does not show what the app
  # does with the link: the setting for it is off by default.
  /usr/libexec/PlistBuddy -c "Print :CFBundleURLTypes:0:CFBundleURLSchemes" "$app/Contents/Info.plist"
  link="terminal-workspace://v1/focus?tab=upgrade-check"
  open "$link" || { sleep 5; open "$link"; }
fi
sleep 15
screencapture -x "$evidence/new-release.png" || echo "No screen picture on this runner."
if [[ "$(app_pid)" != "$pid" ]]; then
  echo "ERROR: the app stopped by itself." >&2
  exit 1
fi
if [[ "${EXPECT_SHELL:-1}" == "1" ]] && ! kill -0 "$shell_pid" 2> /dev/null; then
  echo "ERROR: the shell stopped by itself." >&2
  exit 1
fi
ps -o rss=,%cpu=,etime= -p "$pid"
stop_app

if ! saved_hosts | grep -qF "$marker"; then
  echo "ERROR: the saved host is gone after the upgrade." >&2
  exit 1
fi
# The new app adds its local shell to the list it read and saves the whole list,
# so both entries together show that it could read the old data and write it.
if [[ "${EXPECT_SHELL:-1}" == "1" ]] && ! saved_hosts | grep -qF '"local-shell"'; then
  echo "ERROR: the new app did not save the host list it read." >&2
  exit 1
fi
if [[ "$(sqlite3 -readonly "$database" "PRAGMA integrity_check;")" != "ok" ]]; then
  echo "ERROR: the saved data is damaged after the upgrade." >&2
  exit 1
fi
crashes="$(find "$reports" -newer "$evidence/started" \( -name '*erminal*.ips' -o -name '*erminal*.crash' \) 2> /dev/null || true)"
if [[ -n "$crashes" ]]; then
  echo "ERROR: macOS recorded a crash: $crashes" >&2
  exit 1
fi
rm -f -- "$evidence/started"
echo "Upgrade check passed: $new_version is signed, starts, stays running and kept the saved host."
