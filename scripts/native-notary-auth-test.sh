#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT_PATH="$ROOT_DIR/scripts/native-notarize.sh"

# Nothing here may reach Apple or a keychain: `xcrun` is a stub that accepts only
# the one call that storing Apple ID credentials makes.
STUB_DIR="$(mktemp -d "${TMPDIR:-/tmp}/terminal-workspace-notary-test.XXXXXX")"
trap 'rm -rf -- "$STUB_DIR"' EXIT
cat >"$STUB_DIR/xcrun" <<'STUB'
#!/bin/sh
echo "$*" >>"$XCRUN_CALLS"
[ "$1 $2" = "notarytool store-credentials" ] && [ "$(cat)" = "app-specific-password" ]
STUB
chmod +x "$STUB_DIR/xcrun"
export XCRUN_CALLS="$STUB_DIR/calls"
: >"$XCRUN_CALLS"

run_mode() {
  env "$@" PATH="$STUB_DIR:$PATH" MACOS_NOTARY_DRY_RUN=1 bash "$SCRIPT_PATH"
}

PROFILE_OUTPUT="$(run_mode MACOS_NOTARY_PROFILE=FixtureProfile)"
API_KEY_OUTPUT="$(run_mode MACOS_NOTARY_KEY_ID=ABC123DEF4 MACOS_NOTARY_ISSUER=00000000-0000-0000-0000-000000000000 MACOS_NOTARY_KEY_BASE64=ZmFrZS1rZXk=)"
APPLE_ID_OUTPUT="$(run_mode MACOS_NOTARY_APPLE_ID=ci@example.com MACOS_NOTARY_APP_PASSWORD=app-specific-password MACOS_NOTARY_TEAM_ID=TEAMID1234)"

grep -q '^mode=keychain-profile$' <<<"$PROFILE_OUTPUT"
grep -q '^profile=FixtureProfile$' <<<"$PROFILE_OUTPUT"

grep -q '^mode=app-store-connect-key$' <<<"$API_KEY_OUTPUT"
grep -q '^key_id=ABC123DEF4$' <<<"$API_KEY_OUTPUT"
grep -q '^issuer=00000000-0000-0000-0000-000000000000$' <<<"$API_KEY_OUTPUT"
grep -q '^key_source=base64$' <<<"$API_KEY_OUTPUT"

grep -q '^mode=apple-id$' <<<"$APPLE_ID_OUTPUT"
grep -q '^apple_id=ci@example.com$' <<<"$APPLE_ID_OUTPUT"
grep -q '^team_id=TEAMID1234$' <<<"$APPLE_ID_OUTPUT"

# Only the Apple ID mode stores credentials, and the password is not an argument.
[[ "$(wc -l <"$XCRUN_CALLS")" -eq 1 ]]
grep -q -- '--apple-id ci@example.com --team-id TEAMID1234' "$XCRUN_CALLS"
if grep -q 'app-specific-password' "$XCRUN_CALLS"; then
  echo "The app password was passed as an argument." >&2
  exit 1
fi

echo "Portable notarization auth modes resolved correctly."
