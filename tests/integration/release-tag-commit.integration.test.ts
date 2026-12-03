// The release tag must name the commit the published assets were built from.
// The workflow used to start on a pushed `v*` tag, which made that binding
// true by construction; the dispatch path takes the tag as free text, and a
// GitHub Release can be created for a tag that already exists (GitHub then
// ignores `target_commitish`), so the publish step proves the binding
// instead of trusting it. These tests pin the tag resolution rules and the
// publish script's create, re-publish and refusal paths.
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTagCommit } from "../../scripts/verify-release-tag-commit.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const REPOSITORY = "SureForgeTech/sureforge-terminal";
const BUILT = "1".repeat(40);
const OTHER = "2".repeat(40);
const ANNOTATED = "3".repeat(40);
const VERSION = "0.2.2";
const UPDATER_KEY =
  "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEE3QTU5QjAxRjAyMUREM0QKUldROTNTSHdBWnVscDl5MTBQdEhNRVBMcG9MOEp1amdyU3RSVnFtT2hpQkgyaUU4SEpVcXVMcysK";

const FAKE_GH = `#!/usr/bin/env bash
if [[ "$1" == "release" && "$2" == "view" ]]; then
  [[ "\${FAKE_RELEASE_EXISTS:-0}" == "1" ]] && exit 0
  exit 1
fi
if [[ "$1" == "release" && "$2" == "create" ]]; then
  echo "CREATE $*" >> "$FAKE_LOG"
  exit 0
fi
if [[ "$1" == "release" && "$2" == "upload" ]]; then
  echo "UPLOAD $*" >> "$FAKE_LOG"
  exit 0
fi
if [[ "$1" == "api" ]]; then
  echo "API $*" >> "$FAKE_LOG"
  case "$2" in
    */compare/*)
      if [[ "\${FAKE_COMPARE_STATE:-ok}" == "broken" ]]; then
        echo "Get https://api.github.com/x: dial tcp: lookup api.github.com: no such host" >&2
        exit 1
      fi
      printf '%s\n' "\${FAKE_COMPARE_STATUS:-ahead}"
      exit 0;;
  esac
  case "\${FAKE_TAG_STATE:-present}" in
    missing) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;
    broken) echo "Get https://api.github.com/x: dial tcp: lookup api.github.com: no such host" >&2; exit 1;;
    present) printf '%s\\t%s\\n' "\${FAKE_TAG_COMMIT}" "commit"; exit 0;;
  esac
fi
echo "fake gh: unhandled: $*" >&2
exit 1
`;

function fakeGh(responses: Record<string, string>) {
  return (args: string[]) => {
    const apiPath = args[1] ?? "";
    const response = responses[apiPath];
    if (response === undefined) {
      throw new Error(`unexpected gh api path: ${apiPath}`);
    }
    return response;
  };
}

function ghNotFound() {
  const error = new Error("gh: Not Found (HTTP 404)") as Error & { stderr?: string };
  error.stderr = "gh: Not Found (HTTP 404)";
  return error;
}

function ghBroken() {
  const error = new Error("dial tcp: lookup api.github.com: no such host") as Error & { stderr?: string };
  error.stderr = "dial tcp: lookup api.github.com: no such host";
  return error;
}

function fixture(manifest: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "release-tag-commit-"));
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "src-tauri"), { recursive: true });
  mkdirSync(join(dir, "artifacts/release/promoted/stable"), { recursive: true });
  mkdirSync(join(dir, "promotion"), { recursive: true });

  for (const file of [
    "native-publish-release.sh",
    "load-env.sh",
    "verify-release-tag-commit.mjs",
    "verify-updater-key-match.mjs",
    "verify-release-provenance.mjs",
    "verify-updater-artifacts.sh",
    "verify-updater-signature.mjs",
  ]) {
    copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  }
  copyFileSync(join(ROOT, ".env.shared"), join(dir, ".env.shared"));
  writeFileSync(join(dir, "bin", "gh"), FAKE_GH, { mode: 0o755 });
  writeFileSync(join(dir, "promotion", `terminal-workspace-macos-v${VERSION}.zip`), "asset\n");
  writeFileSync(
    join(dir, "src-tauri/tauri.conf.json"),
    `${JSON.stringify({ version: VERSION, plugins: { updater: { pubkey: UPDATER_KEY } } }, null, 2)}\n`,
  );
  writeFileSync(
    join(dir, "artifacts/release/promoted/stable/latest-macos-release.json"),
    `${JSON.stringify(
      {
        version: VERSION,
        commit: BUILT,
        updater: { pubkey: UPDATER_KEY },
        promotion: { directory: join(dir, "promotion"), releaseNotesPath: "" },
        ...manifest,
      },
      null,
      2,
    )}\n`,
  );
  return dir;
}

function publish(dir: string, env: Record<string, string> = {}) {
  const log = join(dir, "gh.log");
  try {
    const stdout = execFileSync("bash", [join(dir, "scripts/native-publish-release.sh")], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${join(dir, "bin")}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "owner/repository",
        FAKE_LOG: log,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "", log: readFileSync(log, "utf8") };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: failure.status ?? 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
      log: existsSafe(log) ? readFileSync(log, "utf8") : "",
    };
  }
}

function dryRun(dir: string, env: Record<string, string> = {}) {
  const log = join(dir, "gh.log");
  const result = spawnSync("bash", [join(dir, "scripts/native-publish-release.sh")], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      FAKE_LOG: log,
      RELEASE_DRY_RUN: "1",
      ...env,
    },
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    log: existsSafe(log) ? readFileSync(log, "utf8") : "",
  };
}

function existsSafe(path: string) {
  try {
    readFileSync(path, "utf8");
    return true;
  } catch {
    return false;
  }
}

describe("release tag to build commit binding", () => {
  it("resolves a lightweight tag to the commit it names", () => {
    const gh = fakeGh({ [`repos/${REPOSITORY}/git/ref/tags/v${VERSION}`]: `${BUILT}\tcommit` });
    expect(resolveTagCommit("v" + VERSION, REPOSITORY, gh)).toBe(BUILT);
  });

  it("dereferences an annotated tag to the commit it wraps", () => {
    const gh = fakeGh({
      [`repos/${REPOSITORY}/git/ref/tags/v${VERSION}`]: `${ANNOTATED}\ttag`,
      [`repos/${REPOSITORY}/git/tags/${ANNOTATED}`]: BUILT,
    });
    expect(resolveTagCommit("v" + VERSION, REPOSITORY, gh)).toBe(BUILT);
  });

  it("resolves nothing when the tag does not exist", () => {
    const gh = () => {
      throw ghNotFound();
    };
    expect(resolveTagCommit("v" + VERSION, REPOSITORY, gh)).toBeNull();
  });

  it("refuses to guess when the lookup itself failed", () => {
    const gh = () => {
      throw ghBroken();
    };
    expect(() => resolveTagCommit("v" + VERSION, REPOSITORY, gh)).toThrow(/no such host/);
  });
});

describe("the dry run reports the gates a publish would apply", () => {
  it("reports a build that is contained in main and a tag that names it", () => {
    const dir = fixture();
    const result = dryRun(dir, {
      GITHUB_REPOSITORY: "owner/repository",
      FAKE_COMPARE_STATUS: "identical",
      FAKE_TAG_STATE: "present",
      FAKE_TAG_COMMIT: BUILT,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("gates a real publish applies:");
    expect(result.stdout).toContain("provenance: the built commit is contained in main");
    expect(result.stdout).toContain(`tag: 'v${VERSION}' names the built commit`);
    expect(result.log).not.toContain("UPLOAD");
    rmSync(dir, { force: true, recursive: true });
  });

  it("reports a build that is not in main without failing the dry run", () => {
    const dir = fixture();
    const result = dryRun(dir, {
      GITHUB_REPOSITORY: "owner/repository",
      FAKE_COMPARE_STATUS: "diverged",
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("provenance: the built commit is NOT in main");
    expect(result.log).not.toContain("UPLOAD");
    rmSync(dir, { force: true, recursive: true });
  });

  it("reports a tag that names another commit without failing the dry run", () => {
    const dir = fixture();
    const result = dryRun(dir, {
      GITHUB_REPOSITORY: "owner/repository",
      FAKE_COMPARE_STATUS: "identical",
      FAKE_TAG_STATE: "present",
      FAKE_TAG_COMMIT: OTHER,
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`tag: 'v${VERSION}' names another commit`);
    expect(result.log).not.toContain("UPLOAD");
    rmSync(dir, { force: true, recursive: true });
  });

  it("reports a release target that is not the commit the assets were built from", () => {
    const dir = fixture();
    const result = dryRun(dir, {
      GITHUB_REPOSITORY: "owner/repository",
      RELEASE_TARGET: OTHER,
      FAKE_COMPARE_STATUS: "identical",
      FAKE_TAG_STATE: "present",
      FAKE_TAG_COMMIT: BUILT,
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("release target:");
    expect(result.stderr).toContain("is not the commit the assets were built from");
    rmSync(dir, { force: true, recursive: true });
  });

  it("reports an unknown build commit as a refusal rather than a pass", () => {
    const dir = fixture({ commit: null });
    const result = dryRun(dir, {
      GITHUB_REPOSITORY: "owner/repository",
      FAKE_COMPARE_STATUS: "identical",
      FAKE_TAG_STATE: "present",
      FAKE_TAG_COMMIT: BUILT,
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("build commit: the promoted manifest names none");
    expect(result.stderr).not.toContain("names the built commit");
    rmSync(dir, { force: true, recursive: true });
  });

  it("reports provenance that could not be checked as not checked", () => {
    const dir = fixture();
    const result = dryRun(dir, {
      GITHUB_REPOSITORY: "owner/repository",
      FAKE_COMPARE_STATE: "broken",
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("provenance: could not be checked");
    expect(result.stderr).not.toContain("NOT in main");
    rmSync(dir, { force: true, recursive: true });
  });

  it("says the gates were not checked when no repository is named", () => {
    const dir = fixture();
    const result = dryRun(dir, { GITHUB_REPOSITORY: "" });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("not checked (GITHUB_REPOSITORY is not set)");
    rmSync(dir, { force: true, recursive: true });
  });

  // #224: the updater triplet is one of the gates a publish applies, and the
  // dry run is the only form that is safe to run — so if it omits the gate, a
  // release with no update feed looks unremarkable from exactly the command a
  // person would use to check one. The fixture's promotion carries a .zip and
  // nothing else, which is the shape v0.1.0 actually shipped in.
  it("reports a missing updater triplet, and that a publish would not refuse it", () => {
    const dir = fixture();
    const result = dryRun(dir, {
      GITHUB_REPOSITORY: "owner/repository",
      FAKE_COMPARE_STATUS: "identical",
      FAKE_TAG_STATE: "present",
      FAKE_TAG_COMMIT: BUILT,
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("updater artifacts: missing");
    expect(result.stderr).toContain("a publish would NOT refuse them");
    expect(result.stderr).toContain("REQUIRE_UPDATER_ARTIFACTS is not set to 1");
    expect(result.stderr).toContain("latest.json");
    expect(result.stderr).toContain("<app>.app.tar.gz");
    // The verdict says a publish would not refuse; the verifier's own message
    // says "Refusing to publish". Quoting it under that verdict puts both on
    // one screen, so only the missing list is carried over.
    expect(result.stderr).not.toContain("Refusing to publish");
    expect(result.log).not.toContain("UPLOAD");
    rmSync(dir, { force: true, recursive: true });
  });

  it("reports an updater triplet that is present", () => {
    const dir = fixture();
    writeFileSync(join(dir, "promotion", "latest.json"), "{}\n");
    writeFileSync(join(dir, "promotion", "Terminal-Workspace.app.tar.gz"), "tarball\n");
    writeFileSync(join(dir, "promotion", "Terminal-Workspace.app.tar.gz.sig"), "signature\n");
    const result = dryRun(dir, {
      GITHUB_REPOSITORY: "owner/repository",
      FAKE_COMPARE_STATUS: "identical",
      FAKE_TAG_STATE: "present",
      FAKE_TAG_COMMIT: BUILT,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "updater artifacts: present (latest.json + .app.tar.gz + .sig)",
    );
    // Presence is all the check proves: a file named *.sig existing is not a
    // valid signature, and the report must not claim one.
    expect(result.stdout).toContain("presence only");
    expect(result.stdout).not.toContain("signed .app.tar.gz");
    // The condition is `== "1"`, so the report must name that, not merely say
    // the variable is set — otherwise it claims a check that does not run for
    // any other value.
    expect(result.stdout).toContain("REQUIRE_UPDATER_ARTIFACTS is set to 1");
    expect(result.stderr).not.toContain("updater artifacts: missing");
    expect(result.log).not.toContain("UPLOAD");
    rmSync(dir, { force: true, recursive: true });
  });

  // The verdict "a publish would NOT refuse them" is true only because the
  // gate-on block runs before this reporting block. Nothing else enforces
  // that order, and no other test sets the flag — so this pins the invariant
  // that would silently turn the report into a lie if the two blocks were
  // reordered.
  it("never reaches the report when the gate is on and the triplet is missing", () => {
    const dir = fixture();
    const result = dryRun(dir, {
      GITHUB_REPOSITORY: "owner/repository",
      REQUIRE_UPDATER_ARTIFACTS: "1",
      FAKE_COMPARE_STATUS: "identical",
      FAKE_TAG_STATE: "present",
      FAKE_TAG_COMMIT: BUILT,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("release is missing updater artifacts");
    expect(result.stdout).not.toContain("gates a real publish applies:");
    expect(result.stdout).not.toContain("updater artifacts:");
    expect(result.stderr).not.toContain("would NOT refuse");
    expect(result.log).not.toContain("UPLOAD");
    rmSync(dir, { force: true, recursive: true });
  });

  // The missing list is taken from the verifier's message, so it must not
  // depend on that message's wording: rewording the refusal must not turn the
  // rest of the prose — or the asset paths — into the report's detail line.
  it("lists only the missing items however the verifier words its refusal", () => {
    const dir = fixture();
    const verifier = join(dir, "scripts", "verify-updater-artifacts.sh");
    writeFileSync(
      verifier,
      readFileSync(verifier, "utf8").replaceAll("Refusing to publish", "Not publishing"),
    );
    const result = dryRun(dir, {
      GITHUB_REPOSITORY: "owner/repository",
      FAKE_COMPARE_STATUS: "identical",
      FAKE_TAG_STATE: "present",
      FAKE_TAG_COMMIT: BUILT,
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(
      "missing: latest.json, <app>.app.tar.gz, <app>.app.tar.gz.sig",
    );
    expect(result.stderr).not.toContain("Not publishing");
    expect(result.stderr).not.toContain("Assets resolved for upload");
    expect(result.stderr).not.toContain(".zip");
    rmSync(dir, { force: true, recursive: true });
  });
});

describe("publishing a release keeps the tag and the assets on one commit", () => {
  it("creates the first release at the commit the assets were built from", () => {
    const dir = fixture();
    const result = publish(dir, { FAKE_TAG_STATE: "missing" });
    expect(result.status).toBe(0);
    expect(result.log).toContain(`CREATE release create v${VERSION}`);
    expect(result.log).toContain(`--target ${BUILT}`);
    expect(result.log).toContain("UPLOAD release upload");
    rmSync(dir, { force: true, recursive: true });
  });

  it("refuses a first release whose tag already names another commit", () => {
    const dir = fixture();
    const result = publish(dir, { FAKE_TAG_STATE: "present", FAKE_TAG_COMMIT: OTHER });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`tag 'v${VERSION}' names commit '${OTHER}'`);
    expect(result.log).toContain("API");
    expect(result.log).not.toContain("UPLOAD");
    rmSync(dir, { force: true, recursive: true });
  });

  it("creates the release when the existing tag names the built commit", () => {
    const dir = fixture();
    const result = publish(dir, { FAKE_TAG_STATE: "present", FAKE_TAG_COMMIT: BUILT });
    expect(result.status).toBe(0);
    expect(result.log).toContain(`CREATE release create v${VERSION}`);
    expect(result.log).toContain("UPLOAD release upload");
    rmSync(dir, { force: true, recursive: true });
  });

  it("refuses to replace the assets of a release whose tag names another commit", () => {
    const dir = fixture();
    const result = publish(dir, {
      FAKE_RELEASE_EXISTS: "1",
      FAKE_TAG_STATE: "present",
      FAKE_TAG_COMMIT: OTHER,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`tag 'v${VERSION}' names commit '${OTHER}'`);
    expect(result.log).toContain("API");
    expect(result.log).not.toContain("UPLOAD");
    rmSync(dir, { force: true, recursive: true });
  });

  it("replaces the assets of a release whose tag names the built commit", () => {
    const dir = fixture();
    const result = publish(dir, {
      FAKE_RELEASE_EXISTS: "1",
      FAKE_TAG_STATE: "present",
      FAKE_TAG_COMMIT: BUILT,
    });
    expect(result.status).toBe(0);
    expect(result.log).not.toContain("CREATE");
    expect(result.log).toContain("UPLOAD release upload");
    expect(result.log).toContain("--clobber");
    rmSync(dir, { force: true, recursive: true });
  });

  it("refuses a release target that is not the commit the assets were built from", () => {
    const dir = fixture();
    const result = publish(dir, { FAKE_TAG_STATE: "missing", RELEASE_TARGET: OTHER });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("RELEASE_TARGET");
    expect(result.log).not.toContain("CREATE");
    rmSync(dir, { force: true, recursive: true });
  });

  it("refuses to publish when the tag cannot be resolved", () => {
    const dir = fixture();
    const result = publish(dir, { FAKE_TAG_STATE: "broken" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("could not resolve the release tag");
    expect(result.log).not.toContain("CREATE");
    rmSync(dir, { force: true, recursive: true });
  });

  it("refuses to publish when the promoted manifest names no build commit", () => {
    const dir = fixture({ commit: null });
    const result = publish(dir, { FAKE_TAG_STATE: "present", FAKE_TAG_COMMIT: BUILT });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("names no build commit");
    expect(result.log).not.toContain("CREATE");
    rmSync(dir, { force: true, recursive: true });
  });
});
