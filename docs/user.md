# User Guide

## Runtime Modes

- Demo mode keeps sessions, transfers, snippets, keys, and trust scans inside deterministic mock
  flows.
- Native mode uses the Tauri bridge for real SSH sessions, SFTP, forwarding, snippets, key
  inspection, key generation, and known-host scans.

## Terminal Sessions

The Mac app starts at a shell prompt on your Mac, or with the tabs you had open. ⌘T opens another
shell. To start on the host list instead, turn off **Open a terminal when the app starts** in
Settings.

Open a saved host from **Hosts** or the command palette (⌘K). A host you star on **Hosts** also
stays in the sidebar, under **Pinned**. **Show session details**, the last button beside the tabs,
opens a panel with **Quick connect**, port forwards and the session's state. A tab that is not
connected says so beside its name; if it reports an error, read the full message before retrying.
Use **Add pane** to open another view in the current tab, or Quick connect to open another host.
Broadcast is off by default: enable it only when you intend input to reach every participating
session.

```mermaid
flowchart TD
  A["Open Sessions"] --> B["Choose a host from Quick connect or Hosts"]
  B --> C{"Connection result"}
  C -->|"Connected"| D["Work in the terminal"]
  C -->|"Needs secrets"| E["Provide the requested credentials"]
  C -->|"Error"| F["Read the full error before retrying"]
  D --> G{"Need another view?"}
  G -->|"Same host"| H["Add a pane"]
  G -->|"Different host"| I["Search and open another host"]
  H --> J{"Send input to every live pane?"}
  J -->|"Yes, intentionally"| K["Enable Broadcast"]
  J -->|"No"| L["Leave Broadcast off"]
```

Terminals in the Mac app are drawn with the graphics chip, and switch to ordinary page text by
themselves if it is not available. If text looks wrong, turn off **Draw terminals with the graphics
chip** in Settings; open terminals follow at once.

## Host Groups

A group is the text in a host's **Group** field. To move a host, choose **Edit** on **Hosts**, open
the advanced settings and pick or type another group. To rename or remove a group, show it with the
group filter; **Rename group** and **Remove group** then appear beside the filter. Removing a group
keeps its hosts, but they no longer get the settings the group shared with them. While other groups
exist, **No group** in the filter lists the hosts without one.

## Command Marks

When your shell reports where each command starts and ends, Terminal uses it: ⌘↑ and ⌘↓ (also in
the terminal's right-click menu) jump between commands, and a command that failed is marked with
✗ in the margin. Nothing is installed on any machine; add one of these snippets to your own shell
profile if you want it. They are a minimal starting point, not a full shell integration.

zsh (`~/.zshrc`):

```sh
precmd() { print -Pn "\e]133;D;%?\a\e]133;A\a" }
preexec() { print -Pn "\e]133;B\a\e]133;C\a" }
```

bash (`~/.bashrc`, bash 4.4 or newer for `PS0`):

```sh
PS1='\[\e]133;A\a\]'"$PS1"
PS0='\[\e]133;B\a\e]133;C\a\]'
PROMPT_COMMAND='printf "\e]133;D;%s\a" "$?"'"${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
```

`PS0` is printed once per command line, after Enter and before the command runs, so it is the right place for both the command start and the output start; a `DEBUG` trap would fire again for every simple command in the line.

A shell that sends no marks behaves exactly as before.

## Key And Trust Workflow

1. Open `Keys`
2. Import an existing private key or generate a new one locally
3. Scan a host key before enabling strict trust on a host
4. Trust the scanned host key
5. Assign the key to a host if you want it available as the default identity

## Export Behavior

- Hosts, key references, reusable identities, snippets, trusted host keys, and vault snapshot metadata are exportable; private key files are not
- Runtime passwords and passphrases are not exportable
- Vault imports adopt the incoming `vaultId` but keep the local device identity, which is the base
  for future sync and conflict handling.
