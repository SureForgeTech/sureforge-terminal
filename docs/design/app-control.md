# App-to-app control of Terminal tabs

Status: **Decided** (2026-12-22)
Tracking issue: #754
Related: #721 (conversation locator), #723 (attention routing), #752 (roadmap)

This record decides how another app on the same Mac may ask Terminal to open or
focus a tab, and what it may never do. It is the single design that #721 and
#723 build on, so there is one mechanism rather than three.

## Summary of the decision

- **Carrier:** a custom URL scheme, `terminal-workspace://`, delivered by
  macOS LaunchServices. The deep-link path is Tauri's deep-link handling (an
  `open-url` Apple Event while running, and the launch event when cold), and
  the already-installed single-instance plugin keeps one instance. No
  background socket or daemon in the first version.
- **Caller identity:** a URL open carries no trustworthy caller identity, so
  the first version does not pretend to have one. Every request is untrusted
  and is shown to the person verbatim before anything happens.
- **Allowed in the first version:** request that a tab be opened for a named
  local target, that an existing tab be focused, or that a short notice be
  shown on a tab.
- **Never allowed:** sending keystrokes or text into a session, reading session
  output or history, reading saved passwords, keys, host details or any other
  vault data, and acting without the person's confirmation.
- **Off switch:** a Settings toggle, **off by default**, plus a per-request
  refusal. A channel that cannot identify its caller should not accept
  prompts on a fresh install before the person knows the setting exists.
  Turning it off makes Terminal ignore every request.

## Who may connect

The scheme has no network transport: LaunchServices resolves it locally, so
only a process on the same Mac can hand it to Terminal. That does not mean a
person on the same Mac is the only possible instigator: a web page, mail link
or document opened in a local browser can try to invoke the scheme (the browser
shows its own external-protocol prompt first). The design therefore treats
every request as untrusted, possibly remote-influenced, and relies on the
confirmation gate and the rate limit - not on the claim that remote parties
cannot reach it.

The first version makes no allowlist of applications. Any local program can
ask, and the person is the gate: nothing happens until they approve the exact
request. This is deliberate. A URL scheme cannot prove which application sent
it, and an allowlist keyed on something the caller controls would be security
theatre.

## How the caller is identified

It is not, in the first version, and the design says so rather than implying
otherwise:

- A URL handed to LaunchServices carries no sender identity the receiving app
  can trust. macOS does not attest the opener of a URL.
- What Terminal shows is the request itself - the exact URL, decoded into
  "Open a tab for host X", "Focus tab Y", "Show notice N on tab Y" - so the
  person judges the request, not a claimed origin.
- Requests are rate limited: one confirmation at a time, no queue (a request
  that arrives while one is pending is dropped), at most one new dialog per
  10 seconds, and a pending dialog closes as Cancel after 2 minutes so an
  ignored prompt never blocks the channel. The request shown never changes
  while the dialog is open - a request that replaces what the person is
  reading could get Allow for something else. A separate, non-interactive
  counter may report how many newer requests were dropped; it carries no
  request details and cannot change the decision under review.

If a later version needs silent actions for first-party apps, the upgrade is a
local Unix socket in the app's support directory whose peer is identified by
the kernel (uid/gid via `getpeereid`; the audit token via `LOCAL_PEERTOKEN`,
which avoids a pid-reuse race), then checked by code signature against a
designated requirement (team id and signing id), not a bundle allowlist. That
is real identity, and it is only worth its complexity when a request may act
without a prompt. Every action in this design is user-visible, so the prompt
stays the authority.

## How the person sees, approves and turns it off

- A request opens a confirmation dialog in Terminal (the existing Modal
  pattern) that names the request in plain words, shows the raw request, and
  offers **Allow** and **Cancel**. Closing it counts as Cancel.
- A request is used up when Terminal receives it. One that was allowed,
  cancelled or ignored, or was still on screen when the window reloaded, is not
  shown again after the reload; the other app can send it again.
- Allow performs exactly the named action once. There is no "remember this
  caller" in the first version, because there is no verified caller to
  remember.
- Settings has **Let other apps ask Terminal to open or focus a tab**, off by
  default, with a short description of what may be asked and what never may.
  With it off, Terminal ignores every request without showing a dialog, and a
  confirmation that is already open is cancelled. The
  launch itself cannot be prevented - LaunchServices starts the app for a URL
  because it is registered for the scheme - but no request is processed while
  the setting is off, including one that arrives at a cold launch with
  restored tabs.
- The confirmation and the notice are keyboard operable and screen-reader
  labelled.

## Requests allowed in the first version

1. **Open a tab for a named target.** The target is a host id or one of the
   fixed Sandbox targets, resolved against the local inventory. An unknown
   target is reported as unknown and opens nothing. The confirmation shows the
   resolved identity (label, `user@host:port`, protocol) - never just an opaque
   id - and says when opening will start a connection, because opening a
   new session tab does connect. Tabs can close or disconnect while the dialog
   is open, so its fixed text covers both cases: switching to an open tab, and
   opening a new one.
2. **Focus an existing tab.** Only a tab id that exists in the current
   workspace; the confirmation names the tab's title and its host identity
   (label, `user@host:port`), never just an id. If it is gone, the request
   does nothing and says so.
3. **Show a notice on a tab.** A short plain-text reason (capped, rendered as
   text, never HTML) shown as a badge or banner on that tab. The confirmation
   names the tab's title and host identity, like `focus`. It is prefixed
   "Requested by another app" and styled as untrusted content: it can never
   imitate Terminal's own security or credential UI. The notice is
   informational; it cannot run anything. The same framing applies inside the
   confirmation dialog: Terminal's own sentences are fixed text, and every
   caller-supplied value is rendered in a clearly delimited monospace block,
   escaped as above, never as part of Terminal's message.

Request grammar (validated before anything is shown):

```
terminal-workspace://v1/open?target=<id>
terminal-workspace://v1/focus?tab=<id>
terminal-workspace://v1/notice?tab=<id>&text=<short reason>
```

The version segment must be exactly `v1`; any other version is rejected as
unsupported rather than interpreted with v1 semantics. The parser accepts
only these verbs and parameter names, requires each required parameter
exactly once (a duplicate or missing one rejects the whole request), caps every value
(ids 128 characters, notice text 200), rejects unknown parameters, and never
treats a parameter as a command, path or shell word. Ids are restricted to
`[A-Za-z0-9._:-]`. The notice text is NFC-normalised and rejects control
characters and Unicode format characters (bidi overrides, zero-width joiners
and the like). Because printable non-ASCII text can still be reordered by the
bidi algorithm or disguised by homoglyphs, every character outside printable
ASCII is shown escaped (`\u{XXXX}`) in both the decoded request and the raw
URL, and a literal backslash is doubled (`\\`), so the display is injective:
no two different requests read the same. The notice banner uses the same
escaping.

## What is never allowed

- Sending keystrokes, text or commands into a session.
- Reading session output, scrollback, command history or clipboard.
- Reading or exporting saved passwords, passphrases, private keys, host
  details, trust entries or any other vault content.
- Creating, editing or deleting hosts, keys, snippets or settings.
- Acting without the person's confirmation. Terminal never retries a
  refused request; a caller can send it again, which the rate limit bounds,
  and the person can keep refusing or turn the channel off.

These are absent from the API surface, not merely filtered: the app-control
channel exposes exactly three functions (`openTab`, `focusTab`, `showNotice`),
and each runs the confirmation gate itself before touching any store action -
there is no lower-level path a caller (in-app code included) can use to open,
focus or badge through this channel without a confirmed request. A later
change that wants to send input has to add a new capability on purpose.

## Carriers compared

| | Custom URL scheme | Local Unix socket |
|---|---|---|
| Reaches Terminal when it is not running | Yes - LaunchServices launches it | No - Terminal must be running with the listener |
| Caller identity | None trustworthy | Kernel peer uid/pid, then code signature |
| Implementation on macOS/Tauri | `tauri-plugin-deep-link` plus the existing single-instance plugin; small | New Rust listener, lifecycle, permissions, peer-credential and signature checks; large |
| Attack surface | The URL parser and the confirmation gate | The socket server, peer checks and the confirmation gate |
| Silent actions possible | No (by design) | Yes, once a caller is verified |
| Cross-app discoverability | Any app can open a URL | The caller must know the socket path and protocol |

**Choice: the URL scheme for the first version.** Every action here is
user-visible and confirmed, so verified caller identity buys little; the
socket's real advantage (silent actions for a verified first-party caller) is
exactly what this design refuses to allow yet. If a future feature needs
silent focus or notices, this record is amended with the socket design and
its peer-verification test plan - not extended ad hoc.

## Relation to #721 and #723

One mechanism, three layers:

- **This record** owns the request channel, the approval gate and the never
  list.
- **#723** (attention routing) decides *which* tab needs the person, from typed
  guest events. Its in-app notice and Dock badge follow #715's rule and are
  guest integration, not app-control requests. When a request comes from
  another app, it goes through this confirmation gate: an external caller
  never gets to focus a tab silently. A person clicking a notice inside
  Terminal is acting directly, which is not an app-control request.
- **#721** (conversation locator) adds an optional `conversation=<locator>`
  parameter to `open` once the guest can report a locator. The locator is
  guest-reported and therefore untrusted: it gets the same length cap, id
  charset, normalisation, format-character rejection and escaped display as
  every other value, and the same confirmation and never list apply.

No app-control request carries credentials, and the guest boundary stays where
it is: guest events are Sandbox integration, the tab request is local.

## Test plan for the implementation ticket

- **Parser unit tests:** each verb; unknown verb; unsupported version;
  unknown parameter; duplicate parameter (rejected); oversized id and notice; percent-encoding tricks; embedded
  newlines, control characters, bidi overrides, zero-width characters, HTML and
  quotes in the notice; a request that tries to smuggle a command
  (`target=; rm -rf ~`); empty values.
- **Target resolution:** known host, known Sandbox target, unknown id,
  deleted host.
- **Approval gate:** a request from an unapproved caller (i.e. any caller,
  before Allow) performs nothing - asserted by observing no session, tab or
  notice change; Cancel performs nothing; Allow performs exactly the named
  action once; a second identical request asks again.
- **Off switch:** with the setting off, no dialog and no action.
- **Capability test:** the app-control module exports only the three
  functions, and no session-input or vault-read API is reachable from it
  (source-level assertion, in the spirit of the existing capability tests).
- **Notice rendering:** the notice is text, capped, and keyboard/screen-reader
  labelled.
- **Delivery:** a running app receives the URL as the deep-link event (unit
  test with a fake event source) and a cold launch receives it at startup; one
  manual macOS check opens the URL from `open` and from a second app. The
  single-instance plugin keeps one window.
- **Rate limit and timeout:** a second request while one is pending is dropped
  and counted; the dialog times out to Cancel; the dialog content does not
  change under the person; turning the setting off cancels a pending dialog.
- **Cold launch:** a URL that arrives before the persisted setting is read is
  not processed when the setting is off.
- **Missing parameter:** a request without a required parameter is rejected.
- **No bypass:** calling `openTab`, `focusTab` or `showNotice` directly without
  a confirmed request performs nothing (the gate is inside them).

## Non-goals

- The other app's side of the request.
- Control from another machine.
- Scripting or automation of sessions.
- Any change to what the Sandbox guest may do.
