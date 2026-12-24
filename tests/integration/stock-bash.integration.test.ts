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

/** Runs release scripts in order on one manifest, with stubs in place of Apple's tools. */
function runWithManifest(scriptNames: string[], manifestFor: (root: string) => string) {
  const root = mkdtempSync(join(tmpdir(), "release-manifest-test-"));
  fixtures.push(root);
  const release = join(root, "artifacts/release");
  const calls = join(root, "calls.txt");
  mkdirSync(join(release, "promoted/stable"), { recursive: true });
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "src-tauri"));
  mkdirSync(join(root, "Fixture.app"));
  writeFileSync(join(root, "fixture.zip"), "archive fixture");
  const manifest = manifestFor(root);
  cpSync(scripts, join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "src-tauri/tauri.conf.json"), JSON.stringify({
    version: "0.3.0",
    plugins: { updater: { pubkey: "fixture-key" } },
  }));
  writeFileSync(join(release, "latest-macos-release.json"), manifest);
  writeFileSync(join(release, "promoted/stable/latest-macos-release.json"), manifest);
  for (const command of ["xcrun", "codesign", "spctl", "ditto", "hdiutil", "gh"]) {
    const reply = command === "xcrun" ? `echo '{"id":"fixture","status":"Accepted"}'\n` : "";
    writeFileSync(join(root, "bin", command), `#!/bin/sh\necho "${command} $*" >>"${calls}"\n${reply}`, { mode: 0o755 });
  }
  const results = scriptNames.map((script) => spawnSync("/bin/bash", [join(root, "scripts", script)], {
    encoding: "utf8",
    env: {
      HOME: root,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      MACOS_NOTARY_PROFILE: "FixtureProfile",
      NATIVE_RELEASE_REBUILD: "0",
      RELEASE_DRY_RUN: "1",
      REQUIRE_RELEASE_DMG: "1",
    },
  }));
  return { root, results, calls: existsSync(calls) ? readFileSync(calls, "utf8") : "" };
}

function usableManifest(root: string) {
  return JSON.stringify({
    version: "0.3.0",
    identifier: "example.fixture",
    archive: { path: join(root, "fixture.zip") },
    bundle: { path: join(root, "Fixture.app") },
    updater: { pubkey: "fixture-key" },
    notarization: { status: "Accepted", stapleValidateStatus: "passed" },
    verification: { spctlStatus: "accepted" },
  });
}

/** Bash features newer than 3.2, wherever they stand on a line. */
const NEWER_BASH = [
  /(^|[;&|({!]|\b(?:then|do|else|if|while|until|time|builtin|command)\s)\s*(mapfile|readarray|coproc)\b/,
  /\b(local|declare|typeset|readonly)\s+(-\w+\s+)*-\w*[nAgul]/,
  /\$\{!?\w+(\[[^\]]*\])?(\^|,|@[A-Za-z]\})/,
  /\$\{\w+\[\s*-|\$\{\w+(\[[^\]]*\])?:(?![-+?=])[^}:]*:\s*-/,
  /\bwait\s+-\w*[np]|\bshopt\s+-\w+\s+.*\b(globstar|lastpipe|inherit_errexit)\b/,
  /\bread\s+(-\w+\s+([^-\s]\S*\s+)?)*-\w*N/,
  /(\[\[?|\btest)\s+(!\s+)?-v\s|\bprintf\s+(-v\s+\S+\s+)?['"][^'"]*%\([^)]*\)T/,
  /\$\{?(EPOCHSECONDS|EPOCHREALTIME|BASHPID)\b|(^|\s)\{[A-Za-z_]\w*\}[<>]/,
];

/** Operators newer than 3.2. The same characters inside quotes are only text. */
const NEWER_OPERATORS = /&>>|\|&|;;&|;&/;

function withoutQuotedText(line: string) {
  return line.replace(/\\.|'[^']*'|"(?:\\.|[^"\\])*"/g, "_");
}

function newerBashLines(source: string) {
  return source
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .filter((line) => NEWER_BASH.some((pattern) => pattern.test(line)) || NEWER_OPERATORS.test(withoutQuotedText(line)));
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
        const { results: [result], calls } = runWithManifest([script], () => manifest);
        expect(result.status, `${script} with ${JSON.stringify(manifest)}: ${result.stdout}`).not.toBe(0);
        expect(result.status).not.toBeNull();
        expect(result.stderr).not.toBe("");
        // Promotion checks the updater key first, and `{}` can be read.
        if (script !== "native-promote.sh" && manifest !== "{}") {
          expect(result.stderr, script).toContain("Could not read the release manifest");
        }
        expect(calls, script).toBe("");
      }
    }
  });

  it("a usable manifest is promoted and reaches the publish dry run", () => {
    // It names no commit, which is the last and only empty value.
    const { root, results: [promote, publish] } = runWithManifest(
      ["native-promote.sh", "native-publish-release.sh"],
      usableManifest,
    );
    expect(promote.status, promote.stderr).toBe(0);
    const promoted = join(root, "artifacts/release/promoted/stable/v0.3.0");
    expect(readFileSync(join(promoted, "fixture.zip"), "utf8")).toBe("archive fixture");
    expect(publish.status, publish.stderr).toBe(0);
    expect(publish.stdout).toContain("tag: v0.3.0");
    expect(publish.stdout).toContain(join(promoted, "fixture.zip"));
  });

  it("a usable manifest is submitted for notarization", () => {
    const { root, calls } = runWithManifest(["native-notarize.sh"], usableManifest);
    expect(calls).toContain(`xcrun notarytool submit ${join(root, "fixture.zip")}`);
  });

  it("the disk image script refuses a manifest without a signing identity", () => {
    const { results: [result] } = runWithManifest(["native-dmg.sh"], usableManifest);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("no app signing identity");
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
      'echo "${list[-1]}"',
      'echo "${name:0:-1}"',
      'echo "${list[@]:1:-1}"',
      "test -v NAME",
      "read -N 1 key",
      "read -r -N 1 key",
      "read -rN1 key",
      'grep "a|&b" file |& tee log',
      "one) run ;&",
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
      'echo "${name: -1}" "${name:1:2}" "${name:-x:-1}"',
      "read -r -n 1 key",
      "read -r NAME",
      "test -n NAME",
      "grep -E 'a|&b;&' file",
      'echo "a |& b ;& c"',
    ]) {
      expect(newerBashLines(line), line).toEqual([]);
    }
  });
});
