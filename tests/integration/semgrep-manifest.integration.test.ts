// The required `validate` gate scans with a pinned Semgrep ruleset: a git
// submodule (`.semgrep/rules`, held at one commit) plus a generated manifest
// (`.semgrep/rules.tsv`) naming the registry rule ids and the file each one
// resolves to. `scripts/validate.sh` enforces the manifest's invariants inside
// its Semgrep step — and that step needs Docker, so without a daemon a
// contributor gets no signal at all until CI goes red.
//
// This test asserts the same invariants without Docker. The manifest-only ones
// always run; the two that need the submodule's contents skip when it is not
// initialised, which is how CI checks out (the gate initialises it later, in
// its own step).
//
// The invariants are the gate's, not this test's: each assertion names the
// `scripts/validate.sh` check it mirrors, so a change there should be mirrored
// here.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const MANIFEST = ".semgrep/rules.tsv";
const RULES_DIR = ".semgrep/rules";
// scripts/validate.sh:28-33 (missing LICENSE means the submodule is not checked
// out) and :238-247 (the pin must be exactly the committed gitlink).
const SUBMODULE_READY = existsSync(join(RULES_DIR, "LICENSE"));

// scripts/validate.sh:288-289 — the floors that keep a shrunken manifest from
// hollowing the gate out.
const MIN_RULES = 900;
const MIN_FILES = 850;
// scripts/validate.sh:274-277 — warn past 90 days, fail past 120.
const MAX_SNAPSHOT_AGE_DAYS = 120;
// scripts/validate.sh:307 — a registry id is its rule file's path with dots for
// slashes, plus the rule's own id.
const ID_SHAPE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/;

const manifest = readFileSync(MANIFEST, "utf8");
const lines = manifest.split("\n");
const header = lines.filter((line) => line.startsWith("#"));
const rows = lines
  .filter((line) => line.trim() !== "" && !line.startsWith("#"))
  .map((line) => {
    const [id, file] = line.split("\t");
    return { id, file };
  });

describe("the pinned Semgrep manifest", () => {
  it("names a snapshot date that is neither in the future nor past the hard limit", () => {
    // scripts/validate.sh:255-277
    const declared = header
      .map((line) => /snapshot: (\d{4}-\d{2}-\d{2})/.exec(line)?.[1])
      .find((value): value is string => value !== undefined);
    expect(declared, "the manifest header needs a 'snapshot: YYYY-MM-DD' field").toBeDefined();
    const snapshot = new Date(`${declared}T00:00:00Z`);
    const today = new Date();
    const ageDays = Math.floor((today.getTime() - snapshot.getTime()) / 86_400_000);
    expect(ageDays, "the snapshot is dated in the future").toBeGreaterThanOrEqual(0);
    expect(
      ageDays,
      `the snapshot is ${ageDays} days old (limit ${MAX_SNAPSHOT_AGE_DAYS}); refresh it with scripts/semgrep-refresh-rules.sh`,
    ).toBeLessThanOrEqual(MAX_SNAPSHOT_AGE_DAYS);
  });

  it("names the submodule commit the tree actually pins", () => {
    // scripts/validate.sh:261-267
    const declared = header
      .map((line) => /submodule: ([0-9a-f]+)/.exec(line)?.[1])
      .find((value): value is string => value !== undefined);
    expect(declared, "the manifest header needs a 'submodule: <commit>' field").toBeDefined();
    const gitlink = execFileSync("git", ["rev-parse", "HEAD:.semgrep/rules"], {
      encoding: "utf8",
    }).trim();
    expect(declared).toBe(gitlink);
  });

  it("holds well-formed, unique registry ids", () => {
    // scripts/validate.sh:292-296 (duplicates) and :307 (shape)
    const malformed = rows.filter((row) => !ID_SHAPE.test(row.id)).map((row) => row.id);
    expect(malformed, "registry ids must be dotted lowercase-ish segments").toEqual([]);
    const seen = new Set<string>();
    const duplicates = rows.map((row) => row.id).filter((id) => seen.size === seen.add(id).size);
    expect(duplicates, "the manifest must not list an id twice").toEqual([]);
  });

  it("maps every id to the path that id denotes", () => {
    // scripts/validate.sh:315-322 — the file's stem, lower-cased, must equal the
    // id minus its last component with dots turned into slashes.
    const mismatched = rows
      .filter((row) => {
        const expected = row.id.replace(/\.[^.]*$/, "").replace(/\./g, "/");
        const actual = row.file.replace(/\.[^.]*$/, "").toLowerCase();
        return actual !== expected;
      })
      .map((row) => `${row.id} -> ${row.file}`);
    expect(mismatched, "a registry id must resolve to the file that id denotes").toEqual([]);
  });

  it("clears the floors that keep the gate from being hollowed out", () => {
    // scripts/validate.sh:340-349
    const distinctFiles = new Set(rows.map((row) => row.file));
    expect(rows.length).toBeGreaterThanOrEqual(MIN_RULES);
    expect(distinctFiles.size).toBeGreaterThanOrEqual(MIN_FILES);
  });

  it.skipIf(!SUBMODULE_READY)("resolves every id to a file the pinned submodule holds", () => {
    // scripts/validate.sh:323-333 — existence is checked against the submodule's
    // index, not the filesystem, so a wrongly-cased path cannot pass here and
    // fail on the Linux runner.
    const indexed = new Set(
      execFileSync("git", ["-C", RULES_DIR, "ls-files"], { encoding: "utf8" })
        .split("\n")
        .filter((line) => line !== ""),
    );
    const missing = rows.filter((row) => !indexed.has(row.file)).map((row) => row.file);
    expect(missing, "every manifest row must name a file in the pinned submodule").toEqual([]);
  });

  it.skipIf(!SUBMODULE_READY)("resolves every id to a file that declares it", () => {
    // scripts/validate.sh:328-333 — the file must declare either the id's last
    // component or the whole id. A row whose file is absent is reported here
    // too, so a missing file fails an assertion rather than throwing.
    const undeclared = rows
      .filter((row) => {
        const path = join(RULES_DIR, row.file);
        if (!existsSync(path)) {
          return true;
        }
        const leaf = row.id.slice(row.id.lastIndexOf(".") + 1);
        const declaration = new RegExp(
          `^\\s*(-\\s*)?id:\\s*(${leaf.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|${row.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})\\s*$`,
          "m",
        );
        return !declaration.test(readFileSync(path, "utf8"));
      })
      .map((row) => `${row.id} -> ${row.file}`);
    expect(undeclared, "every manifest row must name a file that declares that rule").toEqual([]);
  });
});
