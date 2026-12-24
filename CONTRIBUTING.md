# Contributing to Terminal Workspace

## How to contribute

Issues and pull requests are both welcome.

- **Bugs, questions and ideas:** open an issue. For how to write a good one, see the
  [SureForgeTech contributing guide](https://github.com/SureForgeTech/.github/blob/main/CONTRIBUTING.md).
- **Code:** open or comment on an issue first for anything larger than a small fix, so we agree
  on the approach, and link that issue in your pull request.
- **Sign off every commit** with `git commit -s`. This adds a `Signed-off-by:` line certifying the
  [Developer Certificate of Origin](https://developercertificate.org/): you wrote the change or have
  the right to submit it under this project's licence (Apache-2.0). A check confirms the sign-off on
  pull requests from outside contributors.
- Every pull request gets an independent review and must pass the required checks before a
  maintainer merges it.
- For **security vulnerabilities**, do **not** open a public issue — follow
  [SECURITY.md](SECURITY.md) instead.

## Getting started

1. `npm run setup` — installs workspace dependencies through the pinned `pnpm`
   toolchain (no global `pnpm` required).
2. `npm run dev` — starts the browser review surface at
   [http://127.0.0.1:5173/](http://127.0.0.1:5173/). Open
   [http://127.0.0.1:5173/?demo=1](http://127.0.0.1:5173/?demo=1) for the demo
   with sample hosts, which needs no SSH keys or reachable hosts.

For native (Tauri) development and the macOS release pipeline, see
[docs/development.md](docs/development.md) and [docs/release.md](docs/release.md).

## Before opening a pull request

Run the local gate that mirrors CI as closely as practical:

- `npm run validate` — fast local gate: lint, unit/integration tests, desktop
  build, and changed-file Semgrep (required — without Docker the gate fails rather than skips).
- `npm run validate:ci` — the CI-equivalent gate (adds browser e2e).
- `npm run test` — unit + integration coverage (Vitest).

If you touched the Rust crate, also run:

- `npm run native:check` — `cargo check` for `src-tauri`.
- `cargo test --manifest-path src-tauri/Cargo.toml` — Rust unit + fixture tests.

CI runs the same checks, and the required checks on `main` are `validate`,
`rust-validate`, `CodeQL`, `native-ssh-fixtures` and `sign-off` (read the live
set with `gh api repos/SureForgeTech/sureforge-terminal/rulesets`). A pull
request should be green before review.

## Pull request guidelines

- Keep changes scoped to a single concern; avoid drive-by formatting, import
  reordering, or unrelated renames.
- Match the style of the file you're editing.
- Add or update tests for behavior changes.
- Write a clear description of **what** changed and **why**.
- Don't commit generated artifacts, scratch scripts, or editor/IDE dotfiles.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/) prefixes
(`feat:`, `fix:`, `chore:`, `ci:`, `docs:`, …). Keep the subject imperative and
under ~72 characters; put detail in the body.

## License

By contributing, you agree that your contributions will be licensed under the
[Apache License 2.0](LICENSE) that covers this project.
