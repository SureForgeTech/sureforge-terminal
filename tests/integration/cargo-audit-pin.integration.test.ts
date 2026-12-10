// The Rust advisory scan runs `cargo-audit`, and CI pins the tool version in
// .github/cargo-audit-version: `rust-validate` reads that file, keys its
// binary cache on it, and installs only on a cache miss, while
// .github/workflows/cargo-audit-cache.yml warms the same key from `main`.
//
// Two things can silently break that, and both are cheap to catch here:
//
//   - the pin file itself. Both workflows reject anything that is not a single
//     semver line ending in a newline, and a rejected pin fails the required
//     `rust-validate` check on every pull request. Editing the file in an
//     editor that strips the trailing newline, or with a stray second line,
//     should fail locally first.
//   - the local install path. scripts/native-audit.sh is what a developer runs
//     with TERMSNIP_RUN_RUST_AUDIT=1, and its "not installed" hint used to
//     suggest an unpinned install, so a local audit could use a different
//     version than the gate and report a different result.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const PIN = ".github/cargo-audit-version";
// The same shape both workflows enforce: one semver line, newline-terminated.
const PIN_SHAPE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\n$/;

it("pins the cargo-audit version CI installs to one valid semver line", () => {
  const version = readFileSync(PIN, "utf8");
  expect(version).toMatch(PIN_SHAPE);
});

it("tells a developer to install the pinned cargo-audit, not the latest", () => {
  const root = mkdtempSync(join(tmpdir(), "tw-audit-missing-"));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "src-tauri"));
  writeFileSync(join(root, "scripts/native-audit.sh"), readFileSync("scripts/native-audit.sh"));
  try {
    // No cargo and no cargo-audit on PATH: the state a developer is in before
    // installing the tool. The script must fail closed and name the pin.
    const result = spawnSync("/bin/bash", [join(root, "scripts/native-audit.sh")], {
      env: { PATH: "/usr/bin:/bin" },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cargo-audit is not installed");
    // The command has to read the pin, from the repository root. A hard-coded
    // version goes stale the moment the pin is bumped, and a path relative to
    // src-tauri does not resolve where the reader is: this script runs from
    // src-tauri, but both documented entry points leave the developer at the
    // repository root. Asserting the whole command keeps both mistakes out.
    expect(result.stderr).toContain("from the repository root");
    expect(result.stderr).toContain(
      'cargo install cargo-audit --version "$(cat .github/cargo-audit-version)" --locked',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
