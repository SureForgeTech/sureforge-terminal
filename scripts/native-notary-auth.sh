# Shared notarytool authentication for the app archive and disk image.
NOTARY_PROFILE="${MACOS_NOTARY_PROFILE:-${NOTARY_PROFILE:-}}"
NOTARY_KEY_ID="${MACOS_NOTARY_KEY_ID:-${NOTARY_KEY_ID:-}}"
NOTARY_ISSUER="${MACOS_NOTARY_ISSUER:-${NOTARY_ISSUER:-}}"
NOTARY_KEY_PATH="${MACOS_NOTARY_KEY_PATH:-${NOTARY_KEY_PATH:-}}"
NOTARY_KEY_CONTENT="${MACOS_NOTARY_KEY_CONTENT:-${NOTARY_KEY_CONTENT:-}}"
NOTARY_KEY_BASE64="${MACOS_NOTARY_KEY_BASE64:-${MACOS_NOTARY_KEY_B64:-${NOTARY_KEY_BASE64:-}}}"
NOTARY_APPLE_ID="${MACOS_NOTARY_APPLE_ID:-${APPLE_ID:-}}"
NOTARY_APP_PASSWORD="${MACOS_NOTARY_APP_PASSWORD:-${APPLE_APP_PASSWORD:-}}"
NOTARY_TEAM_ID="${MACOS_NOTARY_TEAM_ID:-${APPLE_TEAM_ID:-${TEAM_ID:-}}}"
NOTARY_AUTH_MODE=""
NOTARY_KEY_SOURCE=""
TEMP_KEY_DIR=""

cleanup_notary_key() {
  if [[ -n "$TEMP_KEY_DIR" && -d "$TEMP_KEY_DIR" ]]; then
    rm -f "$TEMP_KEY_DIR/AuthKey.p8"
    rmdir "$TEMP_KEY_DIR"
  fi
}

decode_base64_to_file() {
  local encoded_value="$1"
  local destination_path="$2"

  ENCODED_VALUE="$encoded_value" DESTINATION_PATH="$destination_path" python3 <<'PY'
import base64
import os
from pathlib import Path

destination = Path(os.environ["DESTINATION_PATH"])
destination.write_bytes(base64.b64decode(os.environ["ENCODED_VALUE"]))
PY
}

# Sets NOTARY_AUTH_ARGS in the calling script. (A name reference would need a
# newer bash than the 3.2 that macOS ships.)
build_notary_auth_args() {
  local keychain_args=()
  if [[ -n "${MACOS_NOTARY_KEYCHAIN_PATH:-}" ]]; then
    keychain_args=(--keychain "$MACOS_NOTARY_KEYCHAIN_PATH")
  fi

  if [[ -z "$NOTARY_KEY_PATH" && ( -n "$NOTARY_KEY_CONTENT" || -n "$NOTARY_KEY_BASE64" ) ]]; then
    TEMP_KEY_DIR="$(mktemp -d "${TMPDIR:-/tmp}/terminal-workspace-notary.XXXXXX")" || return 1
    NOTARY_KEY_PATH="$TEMP_KEY_DIR/AuthKey.p8"
    if [[ -n "$NOTARY_KEY_CONTENT" ]]; then
      printf '%s\n' "$NOTARY_KEY_CONTENT" >"$NOTARY_KEY_PATH" || return 1
      NOTARY_KEY_SOURCE="content"
    else
      decode_base64_to_file "$NOTARY_KEY_BASE64" "$NOTARY_KEY_PATH" || return 1
      NOTARY_KEY_SOURCE="base64"
    fi
  fi

  if [[ -n "$NOTARY_KEY_PATH" && -n "$NOTARY_KEY_ID" && -n "$NOTARY_ISSUER" ]]; then
    NOTARY_AUTH_MODE="app-store-connect-key"
    if [[ -z "$NOTARY_KEY_SOURCE" ]]; then
      NOTARY_KEY_SOURCE="path"
    fi
    NOTARY_AUTH_ARGS=(--key "$NOTARY_KEY_PATH" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER")
    return
  fi

  if [[ -n "$NOTARY_APPLE_ID" && -n "$NOTARY_APP_PASSWORD" && -n "$NOTARY_TEAM_ID" ]]; then
    # #378: notarytool's own --password puts the app-specific password on argv,
    # where every local process can read it. `store-credentials` reads the
    # password from stdin when --password is omitted, so stage the credential
    # in a keychain profile and authenticate through the profile.
    NOTARY_AUTH_MODE="apple-id"
    # Hosted builds pass the temporary signing keychain, which is deleted at
    # the end of the job. Local builds use the operator's login keychain.
    NOTARY_PROFILE="${NOTARY_PROFILE:-terminal-workspace-notary}"
    if ! printf '%s\n' "$NOTARY_APP_PASSWORD" | xcrun notarytool store-credentials "$NOTARY_PROFILE" \
        --apple-id "$NOTARY_APPLE_ID" --team-id "$NOTARY_TEAM_ID" ${keychain_args[@]+"${keychain_args[@]}"} >/dev/null; then
      echo "Could not store Apple ID notarization credentials in keychain profile '$NOTARY_PROFILE'." >&2
      return 1
    fi
    echo "Apple ID notarization credentials stored in keychain profile '$NOTARY_PROFILE' (reuse it with MACOS_NOTARY_PROFILE=$NOTARY_PROFILE, e.g. for native:dmg)."
    NOTARY_AUTH_ARGS=(--keychain-profile "$NOTARY_PROFILE" ${keychain_args[@]+"${keychain_args[@]}"})
    return
  fi

  if [[ -n "$NOTARY_PROFILE" ]]; then
    NOTARY_AUTH_MODE="keychain-profile"
    NOTARY_AUTH_ARGS=(--keychain-profile "$NOTARY_PROFILE" ${keychain_args[@]+"${keychain_args[@]}"})
    return
  fi

  return 3
}
