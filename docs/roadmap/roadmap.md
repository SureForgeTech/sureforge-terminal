# Roadmap

## Current Focus

Build durable session history, searchable command logs, and structured runbooks on top of the
native multi-protocol macOS client.

The first slice is now live: app-dispatched commands persist across relaunch, Sessions exposes a
searchable history rail, and saved commands can be replayed back into their host sessions.
The second slice is now live: app-dispatched command entries also retain bounded output previews,
and Sessions search can match against that saved output context.

## Active Phases

- macOS session history and structured runbooks
- Success criteria:
  - session history persists across relaunch and is searchable by host, protocol, and command text
  - structured runbooks can collect parameters, preview targets, execute safely, and retain results
  - native multi-protocol sessions emit reusable history and execution evidence
  - the repo test suite, desktop build, Rust tests, and runtime validator all pass

## Risks And Opportunities

- Risk: the GitHub-hosted release workflow has now been exercised live on GitHub Actions, but it is
  blocked because the required signing and notarization secrets are not configured there.
- Risk: the local workstation exposes the Developer ID identity, but it does not currently expose
  exportable certificate/password or notarization credential material, so automated GitHub secret
  provisioning cannot complete from the repo alone.
- Opportunity: the repo now has a clear product roadmap and validation contract. Active AI task
  state lives in GitHub Issues through `ai-pipeline`, not in roadmap markdown or local state files.
- Opportunity: the exported local vault snapshot now carries stable vault and device identifiers,
  the UI previews, merges, deletes, and governs same-vault records before apply, and remote
  envelopes now carry encrypted lineage metadata plus persisted trusted-key governance with an
  operator management/import/export surface, which gives the future sync architecture a concrete
  contract instead of a flat config dump.
- Opportunity: native local shell plus executable telnet, serial, and mosh inventory now has live
  PTY-backed validation coverage, which gives session history, runbooks, and broader multi-protocol
  parity work a stable native execution base instead of an inventory-only model.
- Opportunity: the first session-history slice is now user-facing, so output capture, replay,
  runbook evidence, and safer history semantics can iterate on a real persisted Sessions surface
  instead of a speculative data model.
- Risk: persisted output previews improve search and replay evidence, but they can still retain
  sensitive command results until explicit redaction and sensitivity controls exist.
  **Mostly closed, rechecked 2026-12-13 — but previews already written are never re-redacted, and
  the redactor only masks what its name and token shapes match.**
  Redaction runs before a preview is stored: `apps/desktop/src/store/sessions-store.ts` feeds each
  command's output through `OutputRedactor`, so a secret that straddles two pieces is still caught:
  `apps/desktop/src/lib/redact-secrets.streaming.test.ts` holds the streaming path to the whole-text
  redaction's result at every split it tries — every position for the short fixtures, forty places
  for the long key-block one — including a credential whose name run is longer than the 64-character
  bound the name pattern allows (#664). The two paths still differ in a handful of shapes. The one
  that matters here is a name followed by whitespace before its separator (`password =x`): the
  whole-text pattern masks it and the streaming path, which is the path a preview takes, does not.
  In the others the streaming path is the stronger of the two — `x=password=hunter2` is masked by
  the streaming path and left by the whole-text one, whose first match swallows it.
  It is on by default (`redactCommandOutput`, `apps/desktop/src/store/app-store.ts`), and both
  explicit controls exist — Settings › Preferences toggles it
  (`apps/desktop/src/routes/SettingsPreferencesSection.tsx`), and each pane's **Save previews**
  checkbox (`apps/desktop/src/components/terminal/TerminalPane.tsx`) decides whether its preview
  is written to disk — the output still appears in the live history for the session
  (`apps/desktop/src/routes/SessionsPage.tsx`). What remains are the previews already
  on disk unredacted: those written before `04d39a2`, **and** those written while redaction was
  off — `partialize` (`apps/desktop/src/store/app-store.ts`) persists the setting itself, so an
  off state survives a restart, and a test asserts an output run in that state keeps its secret
  (`apps/desktop/src/store/sessions-store.redaction.test.ts`). Nothing rewrites either, so they
  keep what they held until the history is cleared, from the **Clear** button on the Sessions page
  (`aria-label="Clear saved command history"`) — or, for a pane still open, until **Save previews**
  is unticked on it, which drops that pane's persisted previews from disk at once. Older entries
  also age out on their own: the history is capped at 200
  (`SESSION_HISTORY_LIMIT`, `apps/desktop/src/store/sessions-store.ts`). Clear reaches
  the current store only: the forward-migration from the pre-rename `termsnip-*` namespace
  deliberately leaves its key in place for rollback (`apps/desktop/src/lib/persistence.ts`), so an
  install upgraded from before the rename keeps its older copy until site data is cleared.
  Two things beyond those previews are not covered at all. The redactor is a name-and-shape
  heuristic, so a preview written today with redaction on can still hold a secret it does not
  recognise — a bare `hunter2`, a `pwd=hunter2`, an `Authorization: Bearer …` header — and the
  persisted `command` field is never redacted and is not covered by **Save previews**: **Clear**
  removes it, and so does the 200-entry cap ageing the entry out.
- Opportunity: the hosted release workflow now has a branch-safe preview path, explicit secret
  preflight, branch-SHA release targeting, and shared Node-based secret validation, so once secret
  material is supplied it can be rerun without additional workflow design work.
- Opportunity: the workflows now use the current major releases of `actions/checkout`,
  `actions/setup-node`, `actions/upload-artifact`, and `pnpm/action-setup`, and the hosted release
  run no longer emits the Node 20 deprecation annotation.
