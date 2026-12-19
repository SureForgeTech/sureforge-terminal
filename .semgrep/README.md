# Pinned semgrep ruleset (#284)

The validation gate pins both its Semgrep image and the upstream rules. The
generated `rules.tsv` records the upstream commit and the registry IDs mapped
to YAML files. It carries only IDs and paths: upstream rules are licensed
separately and are never committed to this repository.

The validator fetches the pinned Git tree without blobs, then requests just the
YAML objects listed in the manifest. It mounts those temporary files read-only
at the same container paths used by the previous setup. Upstream test fixtures
never enter a Terminal checkout or the scan's rule directory.

| Field | Value |
|---|---|
| Source of rule ids | `https://semgrep.dev/c/auto` |
| Snapshot date | 2026-12-08 |
| Pinned commit | `8eb1ac1eaf0926a8b0434a68552f74edcda40db4` (2026-12-05) |
| Rules in manifest | 1056 (registry ids with no upstream file: 18) |
| Image the pin was verified with | `semgrep/semgrep:1.172.0@sha256:65dcd4408adda7c183a6b4550cb1e9b19f7f627a6fbb7e0559bd466bedc44d7b` |
| Owner | release (whoever bumps the semgrep image bumps this too) |
| Cadence | with every image bump, and at least every 90 days; `scripts/validate.sh` warns past 90 days and **fails** past 120 |

## Initial parity on 2026-10-25 (whole-repo scan, same image)

| Config | Rules run | Findings |
|---|---|---|
| `--config=auto` (old, remote) | 272 | 0 |
| pinned manifest (new) | 272 | 0 |

Before #386 both configs reported the same three findings on `pnpm-workspace.yaml`
(`package_managers.pnpm.{pnpm-block-exotic-sub-dependencies,pnpm-minimum-release-age,pnpm-trust-policy}`),
latent since the initial import because the gate scans changed files only. #386
set those pnpm guards, so the whole-repo scan is clean under both configs. Rule
count and findings are identical either way: the pin changes nothing about
what the gate catches, only where the rules come from.

The 18 registry ids without an upstream file are all `trailofbits.*` (AGPL-3.0)
Go/Python rules that live in a different repository. They did not execute in the
initial parity scan. The manifest excludes their separately licensed rules.

## Rule ids

Loading a rule from `.semgrep/rules/<path>/<file>.yaml` makes semgrep report it as
`semgrep.rules.<path>.<file>` (directory components, dot-joined; a repeated last
component is collapsed). `--config=auto` reported bare registry ids. `# nosemgrep:`
comments in this repo list both forms so they work under either.

## Refresh procedure

The refresh needs Ruby (standard-library YAML) and Python 3. The parity scan
uses the pinned Docker image.

```bash
bash scripts/semgrep-refresh-rules.sh             # upstream default-branch head
bash scripts/semgrep-refresh-rules.sh <commit>     # a specific upstream commit
git add .semgrep/rules.tsv .semgrep/README.md
npm run validate
```

The refresh reads the registry's current `c/auto` IDs, fetches matching YAML from
the chosen commit, and reports added, removed, and unresolved IDs. Because the
manifest changes, validation runs the pinned scanner against the whole repo.
Record its rule count and findings in the refresh PR.

A difference in what the gate catches is the thing to look at, not something to
normalise away.

## What the gate enforces about the pin

`scripts/validate.sh` refuses to run a scan that only looks pinned:

- the manifest header must contain an exact upstream commit, and Git resolves
  every selected regular YAML blob from that commit;
- the snapshot date must not be in the future; older than 90 days warns, older
  than 120 fails;
- every row's file must be the file its registry id denotes (an id is the rule
  file's path with dots for slashes, plus the rule's own id), must exist in the
  pinned tree, and must declare that id; ids are unique; a file holding several
  rules is passed to semgrep once;
- at least 900 rules and 850 distinct files must resolve, so a shrunken manifest
  fails rather than quietly running less;
- any change under `.semgrep/` or to `.gitmodules` — including a deletion —
  scans the whole repository instead of just the changed files, so a pin bump
  shows what the new pin catches.

## Fresh clones and CI

No rules submodule is declared. The validation gate needs Python 3 and GitHub
access to the pinned upstream tree, and fails if retrieval or YAML validation
fails. Old worktrees can still contain an earlier submodule checkout. After
checking ownership, remove those worktrees through the usual cleanup process.
