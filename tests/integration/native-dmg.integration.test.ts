import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const fixtures: string[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    rmSync(fixture, { recursive: true, force: true });
  }
});

function buildImage(notaryStatus: string, credentials: Record<string, string>) {
  const fixture = mkdtempSync(join(tmpdir(), "terminal-dmg-test-"));
  fixtures.push(fixture);
  const app = join(fixture, "Terminal Workspace.app");
  const promotion = join(fixture, "artifacts/release/promoted/stable/v0.3.0");
  const tracePath = join(fixture, "trace.txt");
  for (const folder of ["bin", "scripts", "src-tauri"]) {
    mkdirSync(join(fixture, folder));
  }
  mkdirSync(app);
  mkdirSync(promotion, { recursive: true });
  for (const script of ["load-env.sh", "native-dmg.sh", "native-notary-auth.sh"]) {
    cpSync(join(repository, "scripts", script), join(fixture, "scripts", script));
  }
  writeFileSync(join(fixture, "src-tauri/tauri.conf.json"), JSON.stringify({ version: "0.3.0" }));
  writeFileSync(join(fixture, "artifacts/release/latest-macos-release.json"), JSON.stringify({
    bundle: { path: app },
    signing: { performed: true, identity: "Developer ID Application: Fixture" },
    notarization: { status: "Accepted", stapleValidateStatus: "passed" },
  }));

  const stub = join(fixture, "bin", "stub");
  writeFileSync(stub, `#!${process.execPath}
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const command = path.basename(process.argv[1]);
const args = process.argv.slice(2);
if (command === "ditto") fs.cpSync(args[0], args[1], { recursive: true });
if (command === "hdiutil" && args[0] === "create") {
  const source = args[args.indexOf("-srcfolder") + 1];
  assert.deepEqual(fs.readdirSync(source).sort(), ["Applications", "Terminal Workspace.app"]);
  assert.equal(fs.readlinkSync(path.join(source, "Applications")), "/Applications");
  fs.writeFileSync(args.at(-1), "disk image fixture");
}
if (command === "xcrun" && args[0] === "notarytool") {
  if (args.includes("--key")) {
    const key = args[args.indexOf("--key") + 1];
    assert.equal(fs.readFileSync(key, "utf8"), "fake-key");
    fs.writeFileSync(process.env.TEST_KEY_PATH, key);
  } else {
    assert.equal(args[args.indexOf("--keychain") + 1], "fixture-signing.keychain-db");
    assert.equal(args.includes("--password"), false);
    if (args[1] === "store-credentials") {
      assert.equal(fs.readFileSync(0, "utf8").trim(), "fixture-password");
      fs.writeFileSync(process.env.TEST_TRACE_PATH, "profile-created\\n");
    } else {
      assert.equal(args[args.indexOf("--keychain-profile") + 1], "terminal-workspace-notary");
      assert.match(fs.readFileSync(process.env.TEST_TRACE_PATH, "utf8"), /^profile-created/m);
    }
  }
  if (args[1] === "submit") {
    console.log(JSON.stringify({ status: process.env.TEST_NOTARY_STATUS }));
  }
}
fs.appendFileSync(process.env.TEST_TRACE_PATH, command + ":" + args[0] + "\\n");
`, { mode: 0o755 });
  for (const command of ["ditto", "hdiutil", "codesign", "xcrun"]) {
    symlinkSync(stub, join(fixture, "bin", command));
  }
  const testKeyPath = join(fixture, "key-path.txt");
  const result = spawnSync("bash", [join(fixture, "scripts/native-dmg.sh")], {
    env: {
      PATH: `${join(fixture, "bin")}:${process.env.PATH}`,
      TEST_TRACE_PATH: tracePath,
      TEST_NOTARY_STATUS: notaryStatus,
      TEST_KEY_PATH: testKeyPath,
      REQUIRE_RELEASE_DMG: "1",
      ...credentials,
    },
    encoding: "utf8",
  });
  const keyPath = existsSync(testKeyPath) ? readFileSync(testKeyPath, "utf8") : undefined;
  return {
    ...result,
    promotionFiles: readdirSync(promotion),
    trace: existsSync(tracePath) ? readFileSync(tracePath, "utf8").trim().split("\n") : [],
    temporaryKeyRemains: keyPath !== undefined && existsSync(keyPath),
  };
}

const apiKey = {
  MACOS_NOTARY_KEY_ID: "FixtureKey",
  MACOS_NOTARY_ISSUER: "00000000-0000-0000-0000-000000000000",
  MACOS_NOTARY_KEY_BASE64: "ZmFrZS1rZXk=",
};

describe("release DMG packaging", () => {
  it("builds the drag-to-Applications image, then signs, notarizes and verifies it", () => {
    const result = buildImage("Accepted", apiKey);
    expect(result.status, result.stderr).toBe(0);
    expect(result.promotionFiles).toEqual(["terminal-workspace-macos-v0.3.0.app.dmg"]);
    expect(result.trace.map((entry) => entry.startsWith("ditto:") ? "ditto:copy" : entry)).toEqual([
      "codesign:--verify",
      "ditto:copy",
      "hdiutil:create",
      "codesign:--force",
      "xcrun:notarytool",
      "xcrun:stapler",
      "xcrun:stapler",
      "codesign:--verify",
      "hdiutil:verify",
    ]);
    expect(result.temporaryKeyRemains).toBe(false);
  });

  it("uses the same temporary keychain to store and submit Apple ID credentials", () => {
    const result = buildImage("Accepted", {
      MACOS_NOTARY_APPLE_ID: "fixture@example.invalid",
      MACOS_NOTARY_APP_PASSWORD: "fixture-password",
      MACOS_NOTARY_TEAM_ID: "FixtureTeam",
      MACOS_NOTARY_KEYCHAIN_PATH: "fixture-signing.keychain-db",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.promotionFiles).toEqual(["terminal-workspace-macos-v0.3.0.app.dmg"]);
  });

  it("keeps a rejected image out of the promotion directory", () => {
    const result = buildImage("Invalid", apiKey);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("DMG notarization failed");
    expect(result.promotionFiles).toEqual([]);
    expect(result.temporaryKeyRemains).toBe(false);
  });

  it("fails a required installer build when notarization credentials are missing", () => {
    const result = buildImage("Accepted", {});
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Could not configure notarization");
    expect(result.trace.map((entry) => entry.startsWith("ditto:") ? "ditto:copy" : entry)).toEqual([]);
  });
});
