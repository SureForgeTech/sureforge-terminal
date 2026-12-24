import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const scripts = fileURLToPath(new URL("../../scripts/", import.meta.url));
const fixtures: string[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    rmSync(fixture, { recursive: true, force: true });
  }
});

function runEffortGuard(validationWorkflows: number) {
  const root = mkdtempSync(join(tmpdir(), "effort-guard-test-"));
  fixtures.push(root);
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  cpSync(join(scripts, "effort-guard.sh"), join(root, "scripts/effort-guard.sh"));
  for (let index = 0; index < validationWorkflows; index += 1) {
    writeFileSync(join(root, `.github/workflows/${index}.yml`), "on:\n  pull_request:\nrun: npm run validate\n");
  }
  spawnSync("git", ["init", "-q", root]);
  return spawnSync("/bin/bash", [join(root, "scripts/effort-guard.sh")], { encoding: "utf8" });
}

/** Runs a release script on a manifest it cannot use, with stubs in place of Apple's tools. */
function runWithManifest(script: string, manifest: string) {
  const root = mkdtempSync(join(tmpdir(), "release-manifest-test-"));
  fixtures.push(root);
  const release = join(root, "artifacts/release");
  const calls = join(root, "calls.txt");
  mkdirSync(join(release, "promoted/stable"), { recursive: true });
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "src-tauri"));
  cpSync(scripts, join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "src-tauri/tauri.conf.json"), JSON.stringify({ version: "0.3.0" }));
  writeFileSync(join(release, "latest-macos-release.json"), manifest);
  writeFileSync(join(release, "promoted/stable/latest-macos-release.json"), manifest);
  for (const command of ["xcrun", "codesign", "spctl", "ditto", "hdiutil", "gh"]) {
    writeFileSync(join(root, "bin", command), `#!/bin/sh\necho "${command} $*" >>"${calls}"\n`, { mode: 0o755 });
  }
  const result = spawnSync("/bin/bash", [join(root, "scripts", script)], {
    encoding: "utf8",
    env: {
      HOME: root,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      MACOS_NOTARY_PROFILE: "FixtureProfile",
      NATIVE_RELEASE_REBUILD: "0",
      RELEASE_DRY_RUN: "1",
      REQUIRE_RELEASE_DMG: "1",
    },
  });
  return { ...result, calls: existsSync(calls) ? readFileSync(calls, "utf8") : "" };
}

/** Bash features newer than 3.2, wherever they stand on a line. */
const NEWER_BASH = [
  /(^|[;&|({!]|\b(?:then|do|else|if|while|until|time|builtin|command)\s)\s*(mapfile|readarray|coproc)\b/,
  /\b(local|declare|typeset|readonly)\s+(-\w+\s+)*-\w*[nAgul]/,
  /\$\{!?\w+(\[[^\]]*\])?(\^|,|@[A-Za-z]\})/,
  /&>>|\|&|;;&|;&/,
  /\bwait\s+-\w*[np]|\bshopt\s+-\w+\s+.*\b(globstar|lastpipe|inherit_errexit)\b/,
  /\[\[?\s+(!\s+)?-v\s|\bprintf\s+(-v\s+\S+\s+)?['"][^'"]*%\([^)]*\)T/,
  /\$\{?(EPOCHSECONDS|EPOCHREALTIME|BASHPID)\b|(^|\s)\{[A-Za-z_]\w*\}[<>]/,
];

function newerBashLines(source: string) {
  return source
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .filter((line) => NEWER_BASH.some((pattern) => pattern.test(line)));
}

/** On a Mac, `/bin/bash` is version 3.2, and it is what a new contributor has. */
describe("scripts run under the bash that macOS ships", () => {
  it("effort guard accepts no workflows and one validation workflow", () => {
    for (const count of [0, 1]) {
      const result = runEffortGuard(count);
      expect(result.status, result.stderr).toBe(0);
    }
  });

  it("effort guard refuses two validation workflows", () => {
    const result = runEffortGuard(2);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("overlapping pull_request validation workflows");
  });

  it("every script parses", () => {
    const problems = readdirSync(scripts)
      .filter((name) => name.endsWith(".sh"))
      .map((name) => spawnSync("/bin/bash", ["-n", join(scripts, name)], { encoding: "utf8" }).stderr)
      .filter(Boolean);
    expect(problems).toEqual([]);
  });

  it("release scripts fail on a manifest they cannot read", () => {
    for (const script of ["native-notarize.sh", "native-dmg.sh", "native-promote.sh", "native-publish-release.sh"]) {
      for (const manifest of ["", "{ not json", "{}"]) {
        const result = runWithManifest(script, manifest);
        expect(result.status, `${script} with ${JSON.stringify(manifest)}: ${result.stdout}`).not.toBe(0);
        expect(result.status).not.toBeNull();
        expect(result.stderr).not.toBe("");
        expect(result.calls, script).toBe("");
      }
    }
  });

  it("no script uses a feature that bash 3.2 lacks", () => {
    // CI's bash is newer, so there only the source can show this.
    const offenders = readdirSync(scripts)
      .filter((name) => name.endsWith(".sh"))
      .flatMap((name) => newerBashLines(readFileSync(join(scripts, name), "utf8")).map((line) => `${name}: ${line.trim()}`));
    expect(offenders).toEqual([]);
  });

  it("recognises newer features wherever they stand", () => {
    for (const line of [
      "mapfile -t LINES < file",
      "true && readarray LINES",
      "if ! mapfile -t LINES; then",
      "  local -n ref=$1",
      "declare -gA MAP=()",
      "typeset -A MAP",
      "local -r -n ref=$1",
      'echo "${name^^}"',
      'echo "${list[0],,}"',
      'echo "${name@Q}"',
      "run &>> log",
      "run |& tee log",
      "wait -n",
      "[[ -v NAME ]]",
      "exec {fd}> file",
    ]) {
      expect(newerBashLines(line), line).toEqual([line]);
    }
    for (const line of [
      "# mapfile needs a newer bash",
      "declare -a LIST=()",
      "local -r name=$1",
      'echo "${list[@]}" "${name:-a,b}" "${name//,/ }"',
      "run >log 2>&1 && wait",
      "[[ -n $NAME ]]",
      'echo "no mapfile here"',
    ]) {
      expect(newerBashLines(line), line).toEqual([]);
    }
  });
});
