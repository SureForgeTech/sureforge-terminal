import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

  it("no script calls a builtin that bash 3.2 lacks", () => {
    // CI's bash is newer, so there only the source can show this.
    const offenders = readdirSync(scripts)
      .filter((name) => name.endsWith(".sh"))
      .filter((name) => /^\s*(mapfile|readarray|(local|declare) -[nA])\b/m.test(readFileSync(join(scripts, name), "utf8")));
    expect(offenders).toEqual([]);
  });
});
