# Changelog

This file is the operator-facing release ledger. Every pull request adds one
line as a `changelog.d/` fragment (or the `changelog-skip` label for a
no-impact change), which `scripts/roll-changelog.mjs` rolls into
a dated version section at release time.

## Unreleased

### [BREAKING]

- None.

### [FEATURE]

- None.

### [FIX]

- None.

### [INTERNAL]

- None.

### [SECURITY]

- None.

## 0.6.3 — 2027-01-02

A patch release on top of 0.6.2. Nothing has to be reinstalled and no setting
has to be migrated, but two things behave differently now.

- In the browser backend, a local port forward whose bind host was left empty
  used to be published on every network interface of the machine. It now binds
  127.0.0.1, so it stays on this computer. If the forwarded service has to be
  reached from another machine, type the bind host explicitly (0.0.0.0 for
  every interface); the port forward panel warns while such a bind is being
  typed and marks the forward "Exposed to the network".
- Importing settings no longer deletes a newer local record. When an import
  cannot decide between the local copy, the imported copy and a deletion, it
  stops and reports a conflict instead of deleting the local record, and the
  import dialog asks whether to keep the local copy or take the imported one.

Everything else in this release is a fix that needs nothing from the person
using it: a key failure now names its reason instead of "Internal server
error", a forward whose session ended is released, an upload no longer
destroys the file it replaces, and terminal output no longer turns a
character split across two packets into replacement characters.

### [FIX]

- The browser backend's key routes now answer with the reason a key operation failed — a key that already exists, a path that is not there — instead of "Internal server error." (#797)
- The browser backend's key routes now name an unsupported key type instead of answering "Internal server error." (#797)
- A single network drop now fires one disconnect notification instead of one per auto-reconnect attempt (#793)
- A port forward whose session ended while it was starting is refused, so no local port stays bound for a dead session (#794)
- In the browser backend, a local port forward bound to a bracketed IPv6 address such as [::1] now binds that address instead of failing with "Internal server error." (#797)
- A local port forward bound to an older spelling of a loopback address, such as 127.1 or 2130706433, is no longer reported as published to the network (#797)
- Merge config imports now honor local tombstones, so a record deleted on this device is no longer resurrected by a bundle exported before the deletion (#793)
- Importing settings no longer deletes a newer local record: a merge import keeps the local copy when it is newer than both the tombstone and the imported copy, and a tie or a missing timestamp is surfaced as a conflict instead of a silent deletion (#793)
- Closing a tab while its background pane is still connecting now closes the in-flight backend session instead of leaking it on the remote host (#793)
- The SFTP browser drops the previous host's listing, selection and open questions when the remote host changes, so a path is never run against another host (#794)
- An upload that fails no longer destroys the remote file it was replacing: it is written to a temporary name and put in place only when every byte has arrived (#794)
- Terminal output is decoded per stream, so a UTF-8 character that straddles two SSH packets is no longer turned into replacement characters (#794)
- A toast with an Undo action is no longer pushed off the stack by other toasts while its undo window is open (#794)
- The transfer queue's Clear done button now removes failed transfers as well as completed ones (#794)
- In the browser backend, the Tunnels page now marks a port forward that is published beyond this machine, the way the port forward panel does (#797)
- An upload is written under the file name the user chose, spaces included, instead of a trimmed one (#794)
- Tombstone compaction drops entries dated beyond a 24-hour clock-skew tolerance instead of retaining them indefinitely (#793)
- Vault-sync trust evaluates key-boundary timestamps as instants rather than lexicographically, so mixed-precision ISO forms compare correctly (#793)
- Trusted sync key timestamps are normalized on save so a trust policy the app exported always re-imports cleanly (#793)

### [INTERNAL]

- The remote-command output decoder is covered by a test, so a character split across two packets is no longer left unguarded (#794)
- The SFTP browser's host-switch reset is covered by a test, so a listing, a selection or an open question from the previous host cannot come back (#794)
- The terminal output flush is covered by a test, so a character the close cut short is no longer dropped without a word (#794)

### [SECURITY]

- The browser backend's session record no longer keeps the plaintext SSH password and passphrase (#797)
- In the browser backend, a local port forward with an empty bind host now binds to 127.0.0.1, so it stays on this computer, instead of every network interface; a bind that reaches further is still honoured and is now named in the port forward panel (#797)
- The Rust dependency audit passes again: zvariant moves to its patched 5.15.2 and the tokio 1.55.0 update is kept (#792)
- The Rust dependency audit passes again: zbus moves to its patched 5.19.3, which fixes RUSTSEC-2026-0752; zbus is used only on Linux and is not in the shipped macOS app (#795)

### Known issues

- The desktop app's file browser can still act on the wrong file when a remote
  file name contains a line break. The listing parser splits the name at the
  line break, so the browser shows only the part before it and a delete, a
  rename or a download works on that truncated path instead of on the file.
  This is known, and it is not fixed in 0.6.3.
- An upload that is interrupted by the browser backend being killed can leave
  its temporary file (".<name>.<id>.upload-tmp") in the remote directory.
  Every failure the backend can observe removes it; a kill leaves it, and it
  can be deleted by hand.

## 0.6.2 — 2026-12-27

### [FIX]

- Closing the command palette without choosing anything gives the keyboard back to the terminal that had it, so the next keys typed reach the shell (#726)
- Requests from other apps are not asked again after a reload, and the prompt says exactly what opening a target will do (#783)
- A dropped session in a background tab stops after five automatic tries, like one in the tab in front (#784)

### [INTERNAL]

- Cover one OpenCode conversation opened through Agent sessions in the browser: the terminal and its stream survive another page, output sent while away appears, a resize carries the new size, and arrows, control keys and paste arrive byte for byte (#726)

### [SECURITY]

- The dependency check accepts one advisory about zbus, a Linux-only part that the Mac app does not contain, and fails if zbus ever enters a Mac build (#789)

## 0.6.1 — 2026-12-25

### [FEATURE]

- The left bar holds open sessions, the tools and the hosts you pinned; Local Vault, Recent and Groups are gone from it (#785)
- Hosts has a search box at every window size, and can rename and remove groups; a renamed group keeps its shared settings (#785)

### [INTERNAL]

- Check a packaged release and an upgrade to it on a disposable Mac before it is drafted (#781)

## 0.6.0 — 2026-12-25

### [FEATURE]

- Let other apps ask Terminal to open, focus or badge a tab through `terminal-workspace://` links, with an off-by-default setting and a confirmation for every request (#765)
- Mark where each shell command starts and ends, jump between commands, and flag a failed one (#756)
- Add an Offline mode setting that stops update checks and downloads (#753)
- Step through a runbook while keeping terminal output in view. (#719)
- See which Sandbox agent session is waiting for your permission or answer, and go straight to it. (#723)
- Open one exact Sandbox conversation from Agent sessions, resume it after a restart, and see the repository, branch and folder it reports. (#721)
- Prepare, review, and copy a short handoff from a Sandbox agent tab. (#725)
- Start the Mac app at a shell prompt, open another shell with ⌘T, and put the keyboard in a terminal as soon as it opens or comes to the front (#778)
- Draw terminals with the graphics chip in the Mac app, with a setting to turn it off and an automatic fallback (#778)
- Give the terminal more room: tabs and session actions share one slim row, the details panel starts closed, and open sessions come first in the sidebar (#778)
- Improve accessible terminal tabs and Quick Connect (#684)
- Add a tunnel directly from Tunnels using a connected SSH session. (#717)

### [FIX]

- Keep the welcome tip off host editor controls, focus the first field, and delay validation errors until interaction (#689)
- Label terminal appearance, workspace backups, saved output masking, and the demo workspace more clearly in Settings. (#690)
- Route Transfers Open terminal and Sessions Quick connect through the shared trust and sign-in check (#747)
- Stop a failed launch-host selection from repeating the trust prompt on every tab change, and honor Quick connect New while a launch is pending (#747)
- Open the documentation in your browser from the Help menu, which did nothing in the Mac app. (#684)
- Check each host on the way through a jump host against its own saved key (#776)
- Find a saved host key when an IP address can be written in more than one way, and ask a server with several keys for the saved kind (#776)
- In the browser, keep the host keys that earlier versions recorded, and say what to do when the host-key list revokes a key (#776)
- Keep saved hosts intact when a Quick Connect draft targets an existing host (#749)
- Validate Quick Connect input, avoid duplicate saved hosts, and stop showing mock success without demo mode (#686, #687)
- Remove the four Sandbox shortcuts from the sidebar and keep existing tabs accessible. (#750)
- Handle spaces and special characters in SSH key and known-hosts file paths, and keep the host keys that earlier versions recorded (#773)
- Improve snippets, file transfers and tunnels through a jump host (#773)
- Treat host names as case-insensitive, and say what to change when an address, a saved host key or the host-key list is not usable (#773)
- Know a server that uses a host certificate by the key inside it, so the terminal and file transfers, snippets and tunnels agree (#773)
- Ask before opening a link clicked in terminal output, then open it in your browser. Clicking one did nothing in the Mac app. (#684)
- Keep a tab working after a large paste into a program that is busy printing, which could freeze it for good (#779)
- Show each typed character at once instead of after a built-in wait of about 25 ms, and let idle local tabs sleep (#777)
- Label the remote host, show the remote path and download destination once, and group Transfers navigation apart from file actions (#722)
- Stop a release script when it cannot read the release manifest (#774)
- Register the `terminal-workspace://` link type in the packaged Mac app, so requests from other apps reach it (#782)

### [INTERNAL]

- Rewrite the README around requirements, installing and a first connection, and remove leftover working files (#775)
- Let `npm run validate` and the release scripts run with the bash that macOS ships (#774)

### [SECURITY]

- Ask before a paste with control characters, an unprotected line break, or a broadcast reaches a terminal session (#755)

## 0.5.4 — 2026-12-19

### [FIX]

- Offer the install button after Settings checks for updates, and check for updates on launch in new Mac installs (#224)

## 0.5.3 — 2026-12-19

### [FIX]

- Restore moving the Mac window by dragging its title bar. (#739)

## 0.5.2 — 2026-12-19

### [FEATURE]

- Open Sandbox OpenCode, Cursor, sign-in, and health checks from Terminal. (#716)

### [FIX]

- Move Automation history into Runbooks and let users save a recorded command as a reusable snippet. (#711)
- Use the Dock badge only for tabs that need sign-in, with an in-app link to the waiting session. (#715)
- Show only eligible hosts for SSH key actions and explain what each key action changes. (#720)
- Match search, shared dialogs, keyboard help, and terminal menus to the app appearance. (#734)
- Show where snippets will run and review targets before broadcasting to multiple hosts. (#718)
- Fetch only the pinned Semgrep YAML rules during validation so Terminal worktrees and build checkouts stay free of upstream scanner test fixtures. (#712)
- Keep section shortcuts from interrupting terminal input and return keyboard focus to the running shell when reopening Sessions. (#709)

### [SECURITY]

- Update vite to 8.4.2 to remediate GHSA-p4f5-76q4-ffq7. (#697)

## 0.5.1 — 2026-12-19

### [FIX]

- Start live workspaces empty and isolate browser demo data (#685)
- Give Terminal a new app icon for macOS and the browser. (#706)
- Make both workspace panels resizable, put hide controls inside them, and add a terminal focus view. (#707)

## 0.5.0 — 2026-12-19

### [FEATURE]

- Collapse the left sidebar and right session details independently (#701)

### [FIX]

- Advertise local terminal capabilities to interactive tools and keep Control-F available to macOS shells. (#696)
- Preserve terminal output and in-progress input when switching session tabs. (#698)
- Keep running terminals and their screen contents intact when switching workspace modules. (#702)

## 0.4.1 — 2026-12-18

### [FIX]

- Send real keystrokes to native shells and retain browser WebSocket framing. (#684)
- Keep host inventory rows and session tabs steady, with readable group names and more terminal space at the minimum window size. (#688)
- Keep the initial native shell status and prompt when they arrive before the terminal starts listening. (#684)

## 0.4.0 — 2026-12-18

### [FEATURE]

- Streamline the workspace and dialogs, make Graphite the default, and keep group actions in place on hover (#690)

## 0.3.0 — 2026-12-08

### [BREAKING]

- The updater signing key was rotated: installed copies still trust the old key, so each one needs a manual reinstall before it can update (#622)

### [FEATURE]

- Runbooks: ordered command-step runbooks with persistence, create-from-saved-command, and run one step into the active session (#454)
- A connection failure that can only be fixed on the host now offers an "Open host" action beside the message, taking the user straight to the host's editor. (#623)
- Input can be broadcast to every open session at once, so the same command can be run on several hosts from one terminal. (#623)
- A group can carry the settings its hosts share — the user name, the bastion, the SFTP root and the environment — and a host keeps its own value wherever it has one. (#623)
- The session history masks the secrets in the output it keeps — a password, a token, an API key — before the preview is saved, with a setting to turn it off. (#623)
- Deleting a host can be undone within a short window, which restores the host, its key assignments and its snippet targets, and keeps its saved credentials until that window closes (#640)
- Settings can now pick the terminal's font family and size, and the change applies live to terminals that are already open. (#623)
- Phase 1 responsiveness pass: minimum window size (960x600), icon-rail sidebar collapse below 1100px via container query, reduced-motion support, viewport-safe dialogs (dvh), and pixel-floor minimums for split panes
- Phase 2 UX pass: dialogs and banners now follow the shell light/dark tokens, ConfirmDialog gains a destructive/primary tone, ⌘W closes the window when no tabs remain, and the first-run tour is replayable from Settings (#582)
- Harden edge cases across the shell: scoped per-route and per-pane error boundaries recover in place instead of white-screening; SnippetEditor, KeyEditor and IdentityEditor validate on submit with aria-invalid marking and focus moved to the first offending field (HostEditor gains focus-first-invalid); host Connect/Open buttons show a Connecting state backed by the launch mutex; closing tabs or the window with active file transfers now asks first via a close guard (new native close interception with a renderer-held one-shot token) (#583)
- Replace confirm-then-delete with delete-then-undo for snippets, keys, and identities: deletion is immediate, a toast offers a 5-second Undo window, and the destructive side effects (vault sync tombstones, native Keychain passphrase GC) defer to window expiry; host delete keeps its confirmation dialog because its cascade touches live sessions and stored host secrets (#584)

### [FIX]

- Write the current terminal-workspace identifiers into exported config and trust-policy files and keep the legacy term-snip values importable (#451)
- Roll changelog: refuse a roll that would discard non-label content under the Unreleased heading, require --date to be YYYY-MM-DD, pin the placeholder filter on the heal block-creation path, and scope the heal comment to below the Unreleased heading (#453)
- Align the shortcut glyph surfaces (cheatsheet rows, first-run tour kbd) and the header shortcut pill with the shared formatter and wording (#460)
- Show a count of set values on the collapsed advanced-settings disclosure in the host editor (#464)
- The SSH config import report now names imported hosts that have no username, and the collapsed advanced-settings label names what is set instead of giving a count (#464)
- Restrict Developer ID signing certificate file permissions to 0600 in macOS release workflow (#541)
- A terminal session no longer drops the end of a short command's output, or reports a failed command as a clean exit, when the machine is busy (#483)
- Show the real reason for a failed action instead of "[object Object]", a generic line, or raw JSON (#485)
- Apply SSH config Include glob matches in OpenSSH's byte order, and keep the files OpenSSH would apply first when more than 256 match; configs mixing upper- and lowercase names may now resolve differently, matching `ssh` (#486)
- Display on-screen error banner with role="alert" when snippet broadcast fails (#533)
- Preserve and surface restore error reason in tab tooltip, subtitle, and banner on failed reconnect (#501)
- Probe backend status on startup in browser mode and surface unreachable banner (#544)
- Explain why Run next step is disabled when no active pane is open (#537)
- Move initial focus into dialogs, trap Tab navigation, and restore trigger focus on close (#505)
- Add dialog role, aria-modal, and accessible name to command palette (#532)
- Right-clicking the terminal now opens a Copy, Paste and Clear menu instead of pasting the clipboard straight into the shell, and refused or unavailable clipboard access is shown instead of failing silently (#507)
- Add role="alert" to error banners across desktop views for screen-reader announcement (#531)
- Screen reader support: a Settings switch turns on terminal output for screen readers, connection changes in the active pane are announced, errors carry their real reason, and the host key prompt announces itself (#510)
- Move default initial focus to Cancel on destructive confirm dialogs (#512)
- Add a Dismiss button to the pane's connection-failed notice; the notice comes back on the next failure (#515)
- Pin the Node SSH-config `Include` glob matcher to the Rust one: the Node regex now uses the `u` and `s` flags, so `?` consumes one Unicode code point and `*` matches a newline instead of one UTF-16 code unit and never. A new `globMatches` group in the shared cross-backend corpus is asserted by both harnesses, so the two matchers cannot drift apart again (#519)
- Surface connect failures in the app shell instead of logging them to the console, so a host that is down or unreachable says why (#520)
- Show a demo-mode indicator in the native app so simulated connections are never mistaken for real ones (#520)
- Remove the internal engineering notes from the Settings page and describe the host-delete dialog accurately (#521)
- Validate the host form fields and explain why the create button is disabled instead of failing silently (#521)
- `.env` now overrides `.env.shared` as the documentation describes: the loader reads `.env` after `.env.shared` and lets it replace the shared value, an exported shell variable still wins over both files, and a blank value in either file is a placeholder rather than an override (#522)
- Correct `FEATURE_PARITY.md`: the SSH connect row no longer claims the native Tauri/Rust backend is pending, the document states what the table is and how it was verified, and it cross-references `docs/architecture.md` (#522)
- Drop duplicate description paragraph from confirm dialogs (#526)
- Browser e2e suite stands in for a healthy preview backend on the startup status probe, which otherwise gets a 502 from the Vite proxy when no backend runs (#544)
- Unwrap typed `IpcError` object rejections in the update banner so the live-sessions refusal marker is detected and failure text is readable (#580)
- Browser mode: a host that presents a key other than the one approved for it is now refused with the reason — that the host may have been rebuilt, or that this may be a machine-in-the-middle attack — instead of "Internal server error.", and the refusal is still never retried automatically.
- Restore the bundle identifier installed releases run under, so upgrades keep app data and logs in place (#435)
- In browser mode, a connection that fails before its shell opens no longer stays in the backend's memory until the backend restarts (#597)
- In browser mode, two remote port forwards on the same session now both work; before, each blocked the other's connections
- Browser mode: input typed before the shell opens is no longer dropped, a session whose shell never opens fails with a reason instead of waiting for ever, a shell stream error fails the session instead of being an uncaught exception, and a failed jump host no longer leaves an authenticated connection and the host's credentials behind.
- Browser mode: a failed SSH connection reports what went wrong and its category instead of "Internal server error.", so a refused sign-in is still recognised as one and is still not retried.
- Browser mode: the terminal size the pane sends while the shell is still opening is applied when it opens, instead of the session running at the default size until the window changed again.
- Report the updater triplet as a gate in the release dry run, so a missing update feed is visible from the safe form (#644)
- Browser mode: a refused host key and a refused sign-in method now carry their category beside the message, so a host whose key was refused is not dialled again and again, and a sign-in the backend was told not to use is not retried.
- Browser mode: a shell that opens after its session already failed no longer brings the session back or runs the commands that were typed in the meantime, and a refused shell or a broken connection is reported in fixed words rather than the host's own.
- Browser mode: a private key that cannot be read says so instead of "Internal server error.", and input that had to be dropped before the shell opened is now reported rather than lost quietly.
- Stop browser local forwards with active connections and show stop errors in Tunnels. (#603)
- Support automatic listener ports in both runtimes and reject invalid destination ports. (#603)
- Keep file actions from reloading a folder after navigating away. (#603)
- Preserve consecutive and boundary spaces in native SFTP file names. (#603)
- The SSH config import summary now takes keyboard focus, closes on Escape and returns focus when closed, like every other dialog
- The native link probe waits five seconds instead of a minute, so a listing cannot hang on a host that stops answering (#637)
- In the native app, a port forward started while its session was closing is now closed instead of running unlisted until the app quits
- The native file browser lists a link to a directory as a directory, like the browser runtime does (#632)
- In the native app, a failed file-browser action (new folder, rename, delete, upload, download, listing) is now reported as an error instead of looking like it worked
- In the native app, file-browser uploads and downloads are no longer cut off after 15 seconds, which left a partial file on the server
- Failed connections in the native app now show the right reason and hint (name did not resolve, timed out, network unreachable, password refused, host key changed) instead of an unknown error (#595)
- Honor the project-pinned pnpm version even when a different global version is installed. (#565)
- Restore the product name installed releases run under, so a build installs Terminal Workspace.app at the same path v0.1.0 used, replacing the existing app instead of installing beside it (#444)
- A pane that cannot reconnect now gives up after five attempts and shows the last error with a Retry button, instead of retrying forever (#513)
- Browser mode: a file operation the server refuses now says what was refused — permission denied, a path that does not exist, an operation the server does not support — instead of "Internal server error.", and a forward request with a mistyped port says which port is wrong.
- Merge a changelog roll into the release section the ledger already holds for that version — keeping its heading and date — instead of inserting a second heading for the same release, and have --dry-run preview the merged section (#447)
- Roll tooling: have `--dry-run` read and search the ledger exactly as the write does (a missing CHANGELOG.md now fails both the same way), heal a ledger that already holds two headings for one release by folding every duplicate into the first — keeping a whole release section that sits between them and never matching a prerelease heading for another version — keep a non-label `### ` subheading and interior blank lines in their own place instead of re-parenting them under a label, filter `- None.` placeholders out of every incoming path, match a label heading written with trailing whitespace as that label, and derive the pinned ledger heading in the roll tests instead of hardcoding its date (#452)
- A terminal session that stops sending output without exiting now says so instead of closing silently, and a session killed by a signal reads clearly
- New terminal sessions connect through the host's configured jump host instead of straight to the target (#560)
- When the native app cannot open a file browser or control connection, the error now keeps ssh's own reason instead of only "exited with status 255" on a busy machine
- A skipped Include in an imported SSH config names the real read or glob error instead of "undefined"
- The file browser lists a link to a directory as a directory, instead of offering to download it. (#625)
- The Tunnels page now lists port forwards opened from every pane of a split tab, not only the focused one
- Restore the Terminal Workspace name in the window title, native menu, About box, help item and remaining UI copy (#445)
- Stop defaulting new and quick-connected hosts to the `root` user (quick connect now blocks with an inline hint until a username is typed), terminate the mock terminal's typed command line so response output no longer runs onto the prompt, dismiss the first-run tour on the first real route change, confirm host saves in place, and move advanced host-editor fields behind a disclosure so the form fits a laptop viewport (#463)
- Replace the remaining legacy names users see: default key comments, exported config and trust-policy filenames, the demo-mode key comment and the Help-menu README link (#450)
- A host key refused for being too weak now says so, instead of reading as a changed key. (#625)
- Make Terminal Workspace sidebar and Settings legible in macOS light mode (#683)
- Preserve a quoted message's closing quote when its embedded credential is masked.

### [INTERNAL]

- Bound the retry of the Linux native-dependency apt install in the validate workflow (#455)
- Bump tokio 1.53.3 → 1.54.1 in src-tauri/Cargo.lock: 1.54.0 raises the MSRV to 1.85 (the pinned toolchain is newer) and 1.54.1 reverts "remove the runtime handle from timers" (tokio-rs/tokio#8692), so the bump carries no source change and no new advisory (#458)
- Bound the CI apt dependency step with a three-attempt retry loop around the update-and-install pair, so transient mirror, index and dpkg-lock failures no longer fail the native fixtures job on the first hit (#465)
- Add the 2026-10-29 critical review: 50 security, maintainability, and usability findings, each written as a paste-ready issue body (#469)
- Add tests that run both PTY session loops end to end, the groundwork for merging them into one (#483)
- Assert stderrSemantics conformance group across native and browser test suites (#484)
- Migrated network and host commands (`terminal_workspace_scan_known_host`, `terminal_workspace_create_forward`, `terminal_workspace_execute_snippet_on_hosts`) to return typed `IpcError` across the IPC boundary (#485).
- Migrated persistence commands (`terminal_workspace_persistence_read_store`, `terminal_workspace_persistence_write_store`, `terminal_workspace_persistence_remove_store`, `terminal_workspace_persistence_read_deletions`, `terminal_workspace_persistence_replace_deletions`, `terminal_workspace_persistence_clear_deletions`) to return typed `IpcError` across the IPC boundary (#485).
- Migrated the 9 keychain secrets commands (`load/store/clear_host_secrets`, `*_key_passphrase`, `*_identity_passphrase`) to return typed `IpcError` across the IPC boundary (#485).
- Migrated system and maintenance commands (`terminal_workspace_backend_status`, `terminal_workspace_copy_key_to_host`, `terminal_workspace_set_dock_badge`, `terminal_workspace_check_for_updates`, `terminal_workspace_install_update_and_restart`) to return typed `IpcError` across the IPC boundary (#485).
- Documented `main.rs` production vs test breakdown and transport session lifecycle refactoring targets in `docs/architecture.md` (#487).
- Extracted SSH session management and SFTP operations into `backend-ssh-session.mjs` and `backend-sftp-ops.mjs`, and replaced the 321-line if-chain router with a `Map<"METHOD /path", handler>` table (#488).
- Document how approved host keys and pinned host keys relate, and pin the rule with tests on both transports (#489)
- Demote file-local type exports to internal declarations and remove unreferenced IdentityUsage interface (#491)
- Remove unreferenced exports hostSupportsRemoteSnippets and __sampleMigrationInput (#539)
- Add module map table to docs/architecture.md (#540)
- Split the AppShell tests by topic so the new shell-rendering test is covered by the typecheck gate (#520)
- Pin the host form's gating behaviour in the test suite, so an invalid port can no longer save the host with the message showing but the rule unenforced (#521)
- Make the env loader's guarantees exact: unset every helper it defines, export a key whose only definition is blank as empty rather than leaving it unset, and pin the first-occurrence and blank-placeholder rules in the test (#522)
- CI falls back to GitHub-hosted runners when the runner variable is empty, so pull requests from forks can run checks (#530)
- Test that the browser backend and the native app use the same app-data folder, so they share one trust store
- Use the accurate term for the advisory bumps in the v0.2.1 release notes (#437)
- The browser-backend transport fixture checks that a snippet keeps remote stderr separate from stdout and carries the exit code
- CodeQL cancels superseded pull request runs; main-branch runs are never cancelled (#534)
- Contributing guide: pull requests welcome with a DCO sign-off; a check verifies sign-off on outside contributions. (#611)
- `NOTICE` and the README now name "SureForgeTech and contributors" as the copyright holder; the Apache 2.0 licence text is unchanged.
- DCO check skips merge commits and uses the same wording and runner as the other public repositories.
- npm run dev forwards trailing host/port args to Vite so external preview harnesses can assign a conflict-free port instead of Vite always starting on the hardcoded 127.0.0.1:5173 (#585)
- Use the .app.dmg name the tooling produces in the v0.2.0 notes and the updater-artifacts fixture, and restore the published v0.1.0 DMG name in release.md (#433)
- Pin the roll-changelog heading anchor, symlink invocation and fileURLToPath ROOT in its integration test (#432)
- Apply the three wording nits from the #428 reviews to validate.yml comments (#434)
- Freeze the Keychain, database and environment identifiers that existing installs depend on behind a "do not rename — compatibility identity" block, and add the current `TERM_WORKSPACE_*` environment names alongside the legacy `TERMSNIP_*` ones so both keep working (#641)
- Maintenance paydown: the host-key short-write test tolerates the SIGXFSZ death that made it flaky, the shell test stops opening a socket to happy-dom's default origin, the unused vendored SQLx 0.9 driver is removed, the Node floor is declared, and the root VERSION file is checked again (#646)
- The native SSH fixture proves how a link is listed (#635)
- Test that a native snippet keeps remote stderr out of stdout and carries the exit code, through a real sshd and a jump host
- Clarify ordinary agent delivery and optional SureForge supervision while retaining independent review and required checks (#535).
- Roll tooling: guard roll-changelog against an empty changelog.d, restore the `## Unreleased` heading and anchor the roll on it, complete the ledger intro sentence, and drop the stale 0.2.0 removal promises in host.ts (#427)
- The publish dry run reports the gates a publish would apply (#633)
- Document that a publish needs a commit main already holds (#634)
- README Contributing section mentions the DCO sign-off for pull requests.
- Document the updater-key reinstall requirement and the protected release-signing path (#628)
- Add docs/releases/v0.2.1.md mirroring the v0.2.0 release-notes pattern, sourced from the rolled 0.2.1 ledger section (#429)
- Document the release-signing runner and signing-secret prerequisites for the CI release path (#449)
- Releases now start by dispatch and sign behind the protected release-signing environment (#621)
- Record that the session-history output-preview redaction risk is mostly closed: previews are redacted before they are stored and redaction is on by default, but previews already on disk are never re-redacted (#643)
- Attach the self-hosted runner facts in validate.yml comments to the conditional cases they explain, matching the current runner variables (#428)
- Refresh the pinned Semgrep ruleset to snapshot 2026-10-25 (submodule 16b9e6d); whole-repo parity holds at 272 rules / 0 findings on both configs (#431)
- Gate the Tauri event names against one-sided drift between the native shell and the renderer (#631)
- State in the v0.2.0 release notes that the tag was never published, so the notes no longer read as release notes for a live download (#440)
- Make the v0.2.1 release notes release-ready: add a pending-publication status banner, fix the stale pre-rename app name in the install steps, and add the missing bundle-identifier fix to What changed (#442)
- Warm the cargo-audit cache when validation changes and follow the repository's default branch. (#657)
- Stage the signed macOS installer and updater on GitHub-hosted runners for owner verification (#682)

### [SECURITY]

- Stop a web page driving the browser-mode backend: POST routes require a JSON content type and preflight requests are always refused (#470)
- The app window now reaches its saved data only through fixed native commands; it can no longer open other database files or run its own SQL (#472)
- The browser-mode backend signs in only with the method a host names, refuses any other method, and forwards the SSH agent only for requests that present the backend token (#559)
- Generate the browser-mode backend's token fresh on every launch and keep its file in a private app data directory, so another process can no longer choose it or redirect it (#474)
- Refuse DSA (ssh-dss) host keys in both the native app and the browser backend, even if previously pinned or approved, and stop offering them for approval (#475)
- Require native approval before returning saved SSH passwords or passphrases to the app, and keep background restoration from prompting for them (#476).
- Pin public pull-request validation and CodeQL to disposable hosted runners so runner-label variables cannot redirect untrusted builds onto persistent hosts (#477).
- Send release setup passwords through a private input pipe instead of process arguments, refuse stale certificate files, and remove the certificate immediately after import (#478).
- Require JSON request bodies, explicitly refuse CORS preflights, and require operator opt-in as well as a backend token before forwarding the SSH agent. (#565)
- Verify SSH host keys in the browser backend instead of accepting whatever answers the socket: a host with no explicitly trusted key is now pinned on first sight in a durable `known_hosts` store, and a host whose key later changes is refused before any credential is sent (#525)
- Refuse a hostname that could forge a record in the shared host-key store, and re-check the store through the open descriptor rather than the path (#525)
- Keep the host-key store's absolute path off the wire: the refusal says what went wrong without relaying the raw filesystem error (#525)
- Refuse a host-key record that could only be written in part, instead of accepting a truncated key as a pin (#525)
- Update tauri-plugin-updater to 2.14.1, which moves its Windows-only `zip` dependency from 4.6.1 to 9.2.0 and closes the three Dependabot alerts against `src-tauri/Cargo.lock`; the matching accepted-advisory entries are removed from `audit.toml` and `scripts/native-audit.sh` (#528)
- Override the dev-scope lint dependency minimatch to 11.0.3 (pnpm override with a version-scoped release-age exemption), fixing GHSA-g3hv-75wg-m249; eslint and typescript-eslint still declare minimatch ^10, so no parent release could pull the fix (#529)
- Fail the Rust audit if either excepted vulnerable package enters the app's dependency graph, and correct the stale RSA exception rationale (#226).
- Replace three withdrawn (yanked) Rust dependency versions, including the SSH library, with their fixed releases (#577)
- Take cookie 0.18.3 for RUSTSEC-2026-0594, private cookie nonces that can repeat in a process that forks, and drop the advisory exception it makes unnecessary (#639)
- Discard cached credential approvals and cancel pending connection attempts when importing inventory or clearing credentials (#574)
- Bump `libz-sys` to 1.1.31 so the `ssh2` dependency chain no longer carries RUSTSEC-2026-0418 (build script leaks environment variables into the build directory) (#463)
- Update libz-sys to 1.1.33 for RUSTSEC-2026-0544.
- Prevent saved connection settings from configuring local helper processes and separate Mosh destinations from launch options (#573)
- Update bundled SQLite to 3.54.1 through manifest-only SQLx driver backports, fixing RUSTSEC-2026-0459. (#565)
- Refuse to publish a release whose build commit is not contained in main (#629)
- Update anyhow, event-listener, and rustix to patched releases that remove three memory-safety advisories from the Rust dependency audit (#226).
- Take serde_json 1.0.154 → 1.0.157 for RUSTSEC-2026-0649 (a RawValue deserialized from a Map skips JSON validation), RUSTSEC-2026-0650 (a crafted "$serde_json::private::RawValue" payload exceeds the stack past the 128-level nesting limit) and RUSTSEC-2026-0659 (a boolean map key that starts with a non-ASCII byte produces a non-UTF-8 error message) (#647)
- Reject control characters in file-transfer paths before they can inject commands into the local interactive SFTP client (#575)
- Take url 2.5.9 for RUSTSEC-2026-0592, a stack overflow in `Url::origin()` on nested `blob:` URLs (#636)
- Replace the unmaintained Chrono dependency in the native timestamp code.
- Label the vault-sync envelope's unkeyed SHA-256 as the corruption check it is, and keep the envelope's wire format unchanged (#642)
- in a streamed output preview, mask a credential assignment before a private-key marker and avoid swallowing a later real key block after a non-key marker (#666)
- do not let a secret assignment swallow a nested secret assignment in whole-text redaction (#671)
- mask a credential whose name run is longer than 64 characters, or that begins after a dash or a dot, in a streamed output preview (#664)
- do not let a secret bare value swallow a nested secret assignment in a streamed output preview (#670)
- Reject malformed Vault sync envelope count summaries.
- Require ISO-8601 UTC timestamps in Vault sync trust policies.
- Reject malformed Vault sync trust policy timestamps and empty key IDs.

## 0.2.1 — 2026-10-24

### [FIX]

- Restore the `.semgrep/rules` submodule pin to `40b8c63`. It had been moved to `0a44eab`, a commit that does not exist upstream, which failed the `validate` gate on every PR and every Dependabot update job.

### [INTERNAL]

- The semgrep gate now runs against a pinned ruleset: a git submodule of semgrep/semgrep-rules at one commit plus a generated manifest (.semgrep/rules.tsv) of the c/auto rule ids resolved to files, with metrics off and no registry fallback, so nothing is fetched at scan time. The rules are never copied into this public repo (Semgrep Rules License v1.0 forbids redistribution). Owner, 90/120-day cadence (enforced by validate.sh), parity numbers and the refresh script are recorded in .semgrep/README.md. (#284)
- Split terminal pane lifecycle concerns into focused modules with behavior tests. (#375)
- Retire the last ORC leftovers (#394): Dependabot PRs no longer get the `chore:trivial` run-presence waiver label, the PR template no longer describes the removed ORC auto-merge gate, and the empty `.github/auto-merge-allowed-authors` allowlist is deleted.
- AGENTS.md now carries the fleet core and this repository's rules (validation, merge, changelog, release and signing, live data); CLAUDE.md only imports it. (#412)
- Audit the pending changelog fragments against the tree before the next release roll: correct the stale self-hosted-runner and glib claims, and merge the two overlapping rustls entries into one line stating the final version. (#418)
- CI jobs now select their runners through variables rather than fixed labels — `LINUX_RUNNER_LABELS` for Validate's Linux jobs and CodeQL, `MACOS_RUNNER_LABELS` for the Rust build/test job, and `RELEASE_MACOS_RUNNER_LABELS` for the signing release job (whose fallback matches no runner on purpose) — so re-pointing CI is a variable change, not a workflow edit. Every checkout starts from fresh Git metadata and no longer persists the token.
- Explicitly disable setup-node's package-manager cache in both validate jobs (#424)
- CodeQL runs the `security-extended` suite again. Removing `orc-codeql.yml` in #400 had silently dropped coverage to the default suite.
- Bump the cargo group in src-tauri: tauri 2.11.5 → 2.12.5 (the native stack follows: wry 0.57, tao 0.37, minisign-verify 0.3.0), tauri-plugin-sql 2.4.1 → 2.6.0, tauri-plugin-updater 2.11.0 → 2.14.0, plus tauri-plugin-single-instance, tauri-plugin-log, tauri-build, tokio, serde_json and sha2; the regenerated ACL manifest picks up tauri 2.12's newly declared core:app exit and core:window set_fullscreen_on_monitor permissions without changing what the app grants (#414)
- Recover the three ignored keychain round-trip tests by running them against a throwaway keychain in an isolated HOME, and widen the self-hosted keychain test skip to match. (#419)
- Remove the unused Gemini Code Assist GitHub App configuration.
- The `npm run validate` bullets in README, development, testing and contributing docs now say the changed-file Semgrep gate is required and fails rather than skips without Docker, matching `scripts/validate.sh` and AGENTS.md. (#423)
- `npm run validate:full` now also runs the real backend transport fixture (macOS only, where the gate already runs it), so the strongest local gate covers the auth gate, session lifecycle, exec, SFTP and websocket paths CI already exercises. (#420)

### [SECURITY]

- Apple-ID notarization no longer passes the app-specific password on argv: `native:notarize` stores it into a keychain profile over stdin and authenticates through the profile (which `native:dmg` can reuse). The last entry on the secret-argv allowlist is gone. (#378)
- The Node backend now imports a private key with an exclusive create (`O_EXCL`), so a key that appears between the existence check and the write is refused instead of overwritten. It also reads `~/.ssh` Include matches through one file handle, so the size and type checks apply to the bytes actually read (CodeQL `js/file-system-race`).
- Bump transitive packages in pnpm-lock.yaml: shell-quote 1.10.0 → 1.12.0 (Dependabot alert 49, critical) and source-map-js 1.2.1 → 1.2.2 (alert 48, high) via `pnpm.overrides`. The Rust `glib` advisory (alert 6) is dismissed as a tolerable risk: tao target-gates gtk to Linux/BSD, so the shipped macOS app never links glib, and the 0.20 fix is unreachable while gtk stays at 0.18.
- Bump transitive dev-tooling packages in pnpm-lock.yaml: browserslist 4.28.1 → 4.29.1 (GHSA-73wf-gq98-2v4g), baseline-browser-mapping 2.10.12 → 2.11.26 (GHSA-w5vr-8v7q-w6rv) and brace-expansion 5.0.9 → 5.0.12 (GHSA-q2hr-2g5m-vwhr and two earlier advisories). `pnpm audit` is now clean. (#402)
- Clear the dev-dependency advisory backlog: vite 8.2.2 → 8.3.5 (launch-editor command injection, `server.fs.allow` leaks), happy-dom 20.14.0 → 21.0.4 (GHSA-834v-8h66-3h79, incomplete fix for CVE-2026-33943), vitest 5.0.0 → 5.0.5 (`@vitest/mocker` injection + traversal) and transitive zod 4.4.3 → 4.6.7 (GHSA-mrhx-c7xc-m3w5); `pnpm audit` is now clean in prod and dev. vite 8.3.5 and happy-dom 21.0.4 join `minimumReleaseAgeExclude` as version-scoped cooldown exceptions (#416)
- pnpm-workspace.yaml now sets trustPolicy: no-downgrade, blockExoticSubdeps: true and minimumReleaseAge: 10080 (7 days), the guards that the semgrep package_managers.pnpm rules check for. No installed version changes. (#386)
- Bump `rustls` 0.23.40 → 0.23.46, `rustls-webpki` and `webpki-root-certs` to patched versions, clearing seven RustSec advisories — including RUSTSEC-2026-0285 (TLS 1.3 handshake messages accepted across encryption level boundaries), which had blocked every PR since 2026-09-14 (#384, #413). The three `zip` advisories are recorded as accepted: `zip` is compiled only for Windows targets and the app ships macOS-only.
- The macOS release workflow no longer restores or saves a pnpm store cache and sets `package-manager-cache: false` on `setup-node`, so the job that signs, notarizes and publishes the app cannot consume a poisoned cache (zizmor cache-poisoning).

## 0.2.0 — 2026-09-13

### [FEATURE]

- Add packaged-app diagnostics logging with rotating Tauri log files. (#145)
- Typed IPC errors, slice 1: the six backend-session commands reject with `{ code, message }` (`IpcError`), classified at the TCP/handshake/auth/host-key boundary; the renderer branches on the code before falling back to prose matching. (#203)

### [FIX]

- Rename the native SQLite database to `terminalworkspace.db` with a one-time legacy copy migration. (#129)
- Enforce a single running app instance: launching the app again focuses the existing window instead of starting a second process that could race the database migration or the keychain reaper. (#362)
- A host-key mismatch on connect no longer triggers automatic reconnect attempts; the pane stays disconnected with the re-scan hint until the host is explicitly re-trusted. (#373)

### [INTERNAL]

- Replace API endpoint dispatch with a Backend interface. (#156)
- Split AppShell.tsx (1095 lines): command-palette state/rows into useCommandPaletteRows and the palette dialog into CommandPaletteDialog; shell is now under 600 lines with no behaviour change. (#159 slice, #367)
- Split SettingsPage.tsx (1163 lines) into SettingsPreferencesSection and SettingsTrustPolicySection; page is now under 600 lines with no behaviour change. (#159 slice, #366)
- Split TerminalPane lifecycle and viewport safeguards into sibling modules. (#159)
- Split terminal pane session behavior into focused hooks for lifecycle, runtime status, queued commands, and search. (#159)
- Split IPC DTOs into `ipc_types.rs` and the SFTP command family into `sftp.rs`; `main.rs` shrinks by ~700 lines with no invoke() name or payload change. (#355)
- Run ignored native sshd fixtures in a neutral Ubuntu CI job against fixture-owned sshds. (#356)
- Release gates: the updater .sig is verified against the pubkey compiled into the app and latest.json must describe the exact tarball (promote and publish, dry-run included); the five version sources must agree (validate + release check); publish refuses a tag that differs from the promoted version and runs every content gate before the GitHub release is created. (#379)

### [SECURITY]

- Key generation no longer passes the new passphrase to ssh-keygen on argv (it is handed over via SSH_ASKPASS from a 0600 file that is scrubbed on every path, like the rekey path). `scripts/secret-argv-check.mjs` now scans the shell, Node and Rust command lines under scripts/, apps/desktop/server and src-tauri/src for known secret-bearing options carrying a runtime value — same-line, next-statement and glued `option=value` shapes — so the next instance fails validation instead of shipping; the one remaining instance (notarytool Apple-ID `--password`) is on a reviewed, expiring allowlist tracked by #378. (#319)

