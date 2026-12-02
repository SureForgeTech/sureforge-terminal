// #490: the environment the backend reads, for tests that start the real
// backend process.
//
// The backend reads each of its settings under a current `TERM_WORKSPACE_*`
// name and a legacy `TERMSNIP_*` one, and the current name wins when both are
// set. A developer who has migrated their shell profile to the current names
// would otherwise have that environment leak into a test that spreads
// `...process.env`, and the test would then be asserting against the
// developer's own backend settings — a different port, a different token, or
// the developer's real state directory.
//
// So the tests that spawn the backend scrub both spellings before spreading
// the environment. `backendEnv` is the one to use: it returns a copy of
// `process.env` with every name the backend reads removed, so the test's own
// values are the only ones in play.

/**
 * The environment variables the backend reads, under both spellings. A test
 * that starts the real backend must not inherit a developer's values for any
 * of them.
 */
export const BACKEND_ENV_NAMES = Object.freeze([
  "TERM_WORKSPACE_BACKEND_PORT",
  "TERMSNIP_BACKEND_PORT",
  "TERM_WORKSPACE_BACKEND_TOKEN",
  "TERMSNIP_BACKEND_TOKEN",
  "TERM_WORKSPACE_ALLOWED_ORIGINS",
  "TERMSNIP_ALLOWED_ORIGINS",
  "TERM_WORKSPACE_STATE_DIR",
  "TERMSNIP_STATE_DIR",
  "TERM_WORKSPACE_ALLOW_AGENT_FORWARDING",
  "TERMSNIP_ALLOW_AGENT_FORWARDING",
]);

/**
 * A copy of `process.env` with every name the backend reads removed.
 *
 * The test's own settings are then layered on top, so a value the test
 * declares is the value the backend sees, whatever the developer's shell
 * happens to export.
 */
export function backendEnv(overrides = {}) {
  const env = { ...process.env };
  for (const name of BACKEND_ENV_NAMES) {
    delete env[name];
  }
  return { ...env, ...overrides };
}
