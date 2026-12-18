#!/usr/bin/env bash
set -euo pipefail

previous_version=$1
bundle_root=$2
cli_smoke_dir=$3
fixtures="$(cd "$(dirname "$0")" && pwd)"
project_id=com.abdenterprises.terminalworkspace
profile="$HOME/Library/Application Support/$project_id"
current_db="$profile/terminalworkspace.db"
case "$previous_version" in
  0.1.0)
    previous_db="$profile/termsnip.db"
    published_image=terminal-workspace-macos-v0.1.0.dmg
    checksum=ebce7199b799890bcfeb1bfe4d975387681275edbfbc7b2bf97de9daf45de98d
    ;;
  0.4.1)
    previous_db="$current_db"
    published_image=terminal-workspace-macos-v0.4.1.app.dmg
    checksum=9fca7f0a4a78c620b245c4f7c3647c7a921ac919da631015fc92c9dac58dd473
    ;;
  *) echo "Unexpected upgrade baseline" >&2; exit 1 ;;
esac
test ! -e "$previous_db"
test ! -e "$current_db"
root=$(mktemp -d "$RUNNER_TEMP/terminal-upgrade.XXXXXXXX")
mount="$root/mount"
installed="$root/Installed/Terminal Workspace.app"
mkdir -p "$mount" "$root/Installed" "$root/preview"
app_pid=
cleanup() {
  if [[ -n "$app_pid" ]]; then
    kill "$app_pid" 2>/dev/null || true
    wait "$app_pid" 2>/dev/null || true
  fi
  hdiutil detach "$mount" >/dev/null 2>&1 || true
}
trap cleanup EXIT

install_from_image() {
  local image=$1
  local version=$2
  hdiutil verify "$image" >/dev/null
  hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$mount" "$image" >/dev/null
  if [[ "$version" != 0.1.0 ]]; then
    [[ "$(readlink "$mount/Applications")" == /Applications ]]
  fi
  local bundle
  bundle=$(find "$mount" -maxdepth 1 -type d -name '*.app' -print)
  test -d "$bundle"
  ditto "$bundle" "$installed"
  hdiutil detach "$mount" >/dev/null
  [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$installed/Contents/Info.plist")" == "$project_id" ]]
  [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$installed/Contents/Info.plist")" == "$version" ]]
}

published="$root/$published_image"
curl -fsSL --retry 2 "https://github.com/SureForgeTech/sureforge-terminal/releases/download/v$previous_version/$published_image" -o "$published"
printf '%s  %s\n' "$checksum" "$published" | shasum -a 256 -c
install_from_image "$published" "$previous_version"
codesign --verify --deep --strict "$installed"
if [[ "$previous_version" == 0.4.1 ]]; then
  codesign --verify --strict "$published"
  xcrun stapler validate "$published"
  xcrun stapler validate "$installed"
fi

xcrun swiftc "$fixtures/window.swift" -o "$root/check-window"
executable=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$installed/Contents/Info.plist")
"$installed/Contents/MacOS/$executable" >"$root/baseline.log" 2>&1 &
app_pid=$!
for _ in {1..70}; do
  if ! kill -0 "$app_pid" 2>/dev/null; then
    tail -30 "$root/baseline.log" >&2
    exit 1
  fi
  if [[ -f "$previous_db" ]] && "$root/check-window" "$app_pid"; then
    break
  fi
  sleep 1
done
test -f "$previous_db"
"$root/check-window" "$app_pid"
kill "$app_pid"
wait "$app_pid" 2>/dev/null || true
app_pid=
echo "Published v$previous_version launched and created its workspace database."

sqlite3 -bail "$previous_db" <<'SQL'
INSERT INTO hosts_store (id, payload, updated_at)
VALUES ('terminal-workspace-hosts',
        '{"state":{"hosts":[{"id":"upgrade-host","label":"Upgrade Host Fixture","protocol":"ssh","hostname":"upgrade-fixture.test","port":22,"username":"fixture","authMethod":"none","privateKeyPath":"","group":"Fixture","note":"","tags":[],"favorite":false,"keyLabel":"","hostKeyPolicy":"allowUnknown","agentForwarding":false,"environment":{},"sftpRoot":"/","snippetCount":0,"forwardingCount":0,"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"}]},"version":2}',
        '2026-01-01T00:00:00.000Z')
ON CONFLICT(id) DO UPDATE SET payload=excluded.payload;
INSERT INTO snippets_store (id, payload, updated_at)
VALUES ('terminal-workspace-snippets',
        '{"state":{"snippets":[{"id":"upgrade-snippet","title":"Upgrade Snippet Fixture","command":"printf upgrade-fixture","description":"","tags":[],"targetHostIds":[],"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"}]},"version":0}',
        '2026-01-01T00:00:00.000Z')
ON CONFLICT(id) DO UPDATE SET payload=excluded.payload;
PRAGMA wal_checkpoint(TRUNCATE);
SQL
read_fixtures() {
  sqlite3 -bail "$1" <<'SQL'
SELECT json_extract(host.value, '$.id'), json_extract(host.value, '$.label'), json_extract(host.value, '$.hostname')
FROM hosts_store, json_each(hosts_store.payload, '$.state.hosts') AS host
WHERE hosts_store.id='terminal-workspace-hosts' AND json_extract(host.value, '$.id')='upgrade-host';
SELECT json_extract(snippet.value, '$.id'), json_extract(snippet.value, '$.title'), json_extract(snippet.value, '$.command')
FROM snippets_store, json_each(snippets_store.payload, '$.state.snippets') AS snippet
WHERE snippets_store.id='terminal-workspace-snippets' AND json_extract(snippet.value, '$.id')='upgrade-snippet';
SQL
}
expected=$'upgrade-host|Upgrade Host Fixture|upgrade-fixture.test\nupgrade-snippet|Upgrade Snippet Fixture|printf upgrade-fixture'
[[ "$(read_fixtures "$previous_db")" == "$expected" ]]

candidate=$(find "$bundle_root" -maxdepth 1 -type d -name '*.app' -print)
test -d "$candidate"
ditto "$candidate" "$root/preview/Terminal Workspace.app"
ln -s /Applications "$root/preview/Applications"
hdiutil create -quiet -srcfolder "$root/preview" -format UDZO -volname 'Terminal Workspace Preview' "$root/preview.dmg"
mv "$installed" "$root/previous.app"
install_from_image "$root/preview.dmg" 0.4.2

bash "$cli_smoke_dir/run.sh" "$root/Installed"

[[ "$(read_fixtures "$current_db")" == "$expected" ]]
[[ "$(sqlite3 -bail "$current_db" 'PRAGMA integrity_check;')" == ok ]]
if [[ "$previous_version" == 0.1.0 ]]; then
  [[ "$(read_fixtures "$previous_db")" == "$expected" ]]
fi
echo "v$previous_version -> v0.4.2 preview preserved both workspace records and passed the two-tab CLI workflow."
