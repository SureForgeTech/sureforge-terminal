# SureForge Terminal

A local-first SSH client for the Mac: saved hosts, terminal tabs, file transfers
(SFTP), keys, snippets and port forwarding. The installed app is called
**Terminal Workspace**.

## What you need

- A Mac with Apple silicon (M1 or later). There is no Intel, Windows or Linux build.
- macOS 13 Ventura or later.

## Install

With [Homebrew](https://brew.sh):

```sh
brew tap sureforgetech/tap
brew trust --tap sureforgetech/tap
brew install --cask sureforgetech/tap/sureforge-terminal
```

Or download the `.dmg` from the
[latest release](https://github.com/SureForgeTech/sureforge-terminal/releases/latest),
open it, and drag **Terminal Workspace** into **Applications**. Releases are
signed and notarized by Apple.

The app looks for updates when it starts and installs one only when you choose
to. You can also check in **Settings**.

## Your first connection

1. Open **Terminal Workspace** and choose **Add a host manually**. To bring in
   hosts you already use, choose **Import ~/.ssh/config** instead.
2. Fill in a label, the hostname and your username. Leave the port at 22 unless
   your server uses another one.
3. Under **Auth method**, choose **Password** and enter it, or choose **Private
   key path** and give the key file, for example `~/.ssh/id_ed25519`. The key
   file must be inside your home folder.
4. Choose **Create host**. By default the app asks you to confirm the server's key
   first. That setting is **Host key trust**, under **Show advanced settings**.
5. Choose **Open** next to the host. The first time, the app shows the server's
   fingerprint. Compare it with one from whoever runs the server, then choose
   **Trust this key**.
6. The terminal opens in a tab. **Transfers**, **Snippets** and **Tunnels** in the
   sidebar use the same saved host.

If a connection fails, read the full error in the app before you retry. The
[user guide](docs/user.md) covers panes, broadcast, keys and exports.

## Limits

- Everything stays on this Mac. There is no cloud sync, team sharing or phone app.
- A host can go through one jump host, not a longer chain.
- Mosh and Telnet connections need their command-line tools installed separately.
- Passwords and key passphrases are kept in the macOS Keychain. They and your
  private key files are not included when you export your hosts.

## Use SureForge Sandbox in Terminal

If SureForge Sandbox is installed for your macOS account, open **Local terminal**
and start Sandbox using your installed `oss-lane` launcher. If a workspace is
stopped, start it through Sandbox before reconnecting.

**Agent sessions**, described next, is not in version 0.5.4. It comes with the
next release.

With Sandbox installed, **Agent sessions** in the sidebar lists the OpenCode
conversations inside it, with the repository, branch and folder each one
reports. Open one to work in that exact conversation. After Terminal restarts,
choose **Resume** in its tab. Sandbox checks the conversation and its folder
again first, and says why if it cannot open it. This needs a Sandbox version
that can reopen a conversation.

While an agent runs in a Sandbox tab, or the list is open, Terminal asks the
Sandbox about once a minute whether a conversation waits for your permission or
an answer. The notice at the top of the window goes straight to it, or opens
the list when several are waiting. The Dock badge counts them if you turned
that on. You answer inside the conversation itself.

Existing dedicated Sandbox tabs are still listed under **Sessions**. Terminal
restores their layout without restarting Sandbox actions. Those panes are
excluded from saved command history and keystroke broadcast.

## Run it from source

You need Node.js 22 (22.12 or later), 24, or 26 or later. This starts a browser
preview with sample hosts, so it needs no server or SSH key:

1. `npm run setup`
2. `npm run dev`
3. Open [http://127.0.0.1:5173/?demo=1](http://127.0.0.1:5173/?demo=1)

Building the Mac app, validation commands and release steps are in
[docs/development.md](docs/development.md), [docs/testing.md](docs/testing.md) and
[docs/release.md](docs/release.md). How the parts fit together is in
[docs/architecture.md](docs/architecture.md).

## Contributing

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for setup, the
local validation gate, and pull-request guidelines. Pull requests need a
DCO sign-off (`git commit -s`). Please report security
issues privately via [SECURITY.md](SECURITY.md) rather than a public issue.

## License

Licensed under the [Apache License 2.0](LICENSE). Copyright 2026 SureForgeTech and contributors.
See [NOTICE](NOTICE) for attribution.
