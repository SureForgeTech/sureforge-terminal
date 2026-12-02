// #490: the environment variables the app shipped under.
//
// The `TERMSNIP_*` names are the ones the app has always read, so a script, a
// shell profile or a CI job that sets them keeps working. The current
// `TERM_WORKSPACE_*` names are added alongside them rather than replacing
// them, because these names are a public surface: a user configures the
// backend port or the auth token through them, and renaming one silently
// ignores what the user set.
//
// The current name wins when both are set, so a user who migrates their
// environment to the current names does not silently keep the old value.
//
// These names are compatibility identities, not a naming convention to
// follow: see the "do not rename — compatibility identity" block in
// `src-tauri/src/main.rs` for why the legacy spellings stay.

/**
 * Read an environment variable that has a current name and a legacy one.
 * The current name wins when both are set.
 */
export function envWithLegacyAlias(env, currentName, legacyName) {
  const current = env?.[currentName];
  if (typeof current === "string" && current.length > 0) {
    return current;
  }
  const legacy = env?.[legacyName];
  return typeof legacy === "string" && legacy.length > 0 ? legacy : undefined;
}
