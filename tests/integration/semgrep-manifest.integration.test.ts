// The required `validate` gate scans with a pinned Semgrep ruleset: a git
// submodule (`.semgrep/rules`, held at one commit) plus a generated manifest
// (`.semgrep/rules.tsv`) naming the registry rule ids and the file each one
// resolves to. `scripts/validate.sh` enforces the manifest's invariants inside
// its Semgrep step — and that step needs Docker, so without a daemon a
// contributor gets no signal at all until CI goes red.
//
// This test asserts the same invariants without Docker. The manifest-only ones
// always run; the ones that need the submodule's contents skip when it is not
// checked out, which is how CI checks out (the gate initialises it later, in
// its own step).
//
// Rows are parsed exactly as the gate parses them
// (`while IFS=$'\t' read -r semgrep_rule_id semgrep_rule_file`,
// scripts/validate.sh:317): tab is IFS whitespace, so leading delimiters and
// delimiter runs collapse, trailing delimiters are dropped, and everything
// after the first run lands in the file column verbatim. A row is skipped only
// when its id is empty or starts with `#`, as the gate skips it.
//
// Three deliberate differences from the gate remain. Two are in the safe
// direction; the third is not, and is described with its consequence:
//
//   - the id and file columns are compared exactly where the gate's `grep -E`
//     treats a dot as a wildcard;
//   - a snapshot date must be `YYYY-MM-DD` and must not be in the future, where
//     the gate's `[0-9-]*` accepts `2026-12-8` and its integer division turns a
//     negative age into 0;
//   - a manifest whose last line has no trailing newline: bash's `while read`
//     does not run its body for that line, so the gate ignores that row while
//     this test counts it. `scripts/semgrep-refresh-rules.sh` terminates every
//     line, so this only arises from a hand-edited manifest. It is safe for the
//     row checks — the test rejects a row the gate ignores — but not for the
//     floors: a manifest whose last line is unterminated can clear this test's
//     floor and fail the gate's, because the test counts that row and the gate
//     does not.
//
// The invariants are the gate's, not this test's: each assertion names the
// `scripts/validate.sh` check it mirrors, so a change there should be mirrored
// here.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const MANIFEST = ".semgrep/rules.tsv";
const RULES_DIR = ".semgrep/rules";
// scripts/validate.sh:238-246 — a missing LICENSE means the submodule is not
// checked out, and the gate initialises it there.
const SUBMODULE_READY = existsSync(join(RULES_DIR, "LICENSE"));

// scripts/validate.sh:288-289 — the floors that keep a shrunken manifest from
// hollowing the gate out.
const MIN_RULES = 900;
const MIN_FILES = 850;
// scripts/validate.sh:274-277 — warn past 90 days, fail past 120.
const MAX_SNAPSHOT_AGE_DAYS = 120;
// scripts/validate.sh:319-320 — a registry id is its rule file's path with dots for
// slashes, plus the rule's own id; the file column is a relative rule path.
const ID_SHAPE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/;
const FILE_SHAPE = /^[A-Za-z0-9_/-]+\.ya?ml$/;
// scripts/validate.sh:340-345 — a line that declares a rule, with the id as the
// next token. A literal pattern, matched once per line: building a regular
// expression out of the manifest row would trip the pinned ruleset's
// detect-non-literal-regexp rule, which is exactly what this test's first
// version did to the gate it mirrors.
const ID_LINE = /^\s*(-\s*)?id:\s*(\S+)\s*$/;

const manifest = readFileSync(MANIFEST, "utf8");
const lines = manifest.split("\n");
// scripts/validate.sh:255 and :261 read the header fields with
// `sed -n 's/^# .*snapshot: …'`, so a line must start with "# " — hash and
// space — for the field to be found. A `#registry:` line is not a header line
// to the gate and must not be one here either.
const header = lines.filter((line) => line.startsWith("# "));
// Mirror `while IFS=$'\t' read -r semgrep_rule_id semgrep_rule_file`
// (scripts/validate.sh:317-318). Tab is IFS whitespace, so bash drops leading
// delimiters, collapses the run that follows the first field, and drops
// trailing delimiters; everything after that run goes to the last variable
// with inner runs intact. The gate then skips a row only when the id is empty
// or starts with `#` — a whitespace-only line is not skipped and fails the
// shape check, so it must not be skipped here either.
function parseRow(line: string) {
  const fields = line.split("\t");
  while (fields.length > 0 && fields[0] === "") {
    fields.shift();
  }
  const id = fields[0] ?? "";
  const rest = fields.slice(1);
  while (rest.length > 0 && rest[0] === "") {
    rest.shift();
  }
  while (rest.length > 0 && rest[rest.length - 1] === "") {
    rest.pop();
  }
  return { id, file: rest.join("\t") };
}

const rows = lines
  .map(parseRow)
  .filter((row) => row.id !== "" && !row.id.startsWith("#"));

describe("the pinned Semgrep manifest", () => {
  it("names a snapshot date that is neither in the future nor past the hard limit", () => {
    // scripts/validate.sh:255-277 — the gate's `sed -n 's/^# .*snapshot: \([0-9-]*\)…'`
    // has a greedy `.*` before the field and a *star* after it, so a line that
    // carries the field several times yields the last occurrence and whatever
    // `[0-9-]*` matches there — which may be empty. Capturing with the gate's
    // own class keeps the two in step; the format is then asserted here, which
    // is where this test is deliberately stricter.
    const declared = header
      .map((line) => /^# .*snapshot: ([0-9-]*)/.exec(line)?.[1])
      .find((value): value is string => value !== undefined);
    expect(declared, "the manifest header needs a 'snapshot: YYYY-MM-DD' field").toBeDefined();
    expect(declared, "the snapshot must be a full YYYY-MM-DD date").toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const snapshot = new Date(`${declared}T00:00:00Z`);
    const ageDays = Math.floor((Date.now() - snapshot.getTime()) / 86_400_000);
    expect(ageDays, "the snapshot is dated in the future").toBeGreaterThanOrEqual(0);
    expect(
      ageDays,
      `the snapshot is ${ageDays} days old (limit ${MAX_SNAPSHOT_AGE_DAYS}); refresh it with scripts/semgrep-refresh-rules.sh`,
    ).toBeLessThanOrEqual(MAX_SNAPSHOT_AGE_DAYS);
  });

  it("names the submodule commit the tree actually pins", () => {
    // scripts/validate.sh:261-267 — same greedy read and star as the snapshot
    // field: the last occurrence wins, and an empty capture (a malformed last
    // value) then fails the comparison below, as it fails the gate.
    const declared = header
      .map((line) => /^# .*submodule: ([0-9a-f]*)/.exec(line)?.[1])
      .find((value): value is string => value !== undefined);
    expect(declared, "the manifest header needs a 'submodule: <commit>' field").toBeDefined();
    const gitlink = execFileSync("git", ["rev-parse", "HEAD:.semgrep/rules"], {
      encoding: "utf8",
    }).trim();
    expect(declared).toBe(gitlink);
  });

  it("holds well-formed, unique registry ids", () => {
    // scripts/validate.sh:292-303 — the gate computes duplicates from the ids
    // its own read loop uses: leading delimiters dropped, the run after the id
    // collapsed, and a row skipped when the id is empty or starts with '#'.
    // `rows` is built the same way, so comparing them here mirrors the gate
    // exactly — including a repeated id hidden behind a leading tab, which the
    // gate's earlier raw-first-field check could not see.
    const malformed = rows.filter((row) => !ID_SHAPE.test(row.id)).map((row) => row.id);
    expect(malformed, "registry ids must be dotted segments of [A-Za-z0-9_-]").toEqual([]);
    const seen = new Set<string>();
    const duplicates = rows.map((row) => row.id).filter((id) => seen.size === seen.add(id).size);
    expect(duplicates, "the manifest must not list an id twice").toEqual([]);
  });

  it("holds one id and one well-formed file column per row", () => {
    // scripts/validate.sh:319-320 — a third non-empty column lands in the file
    // column with its delimiter, so it fails that column's shape; a trailing
    // delimiter is folded away by the parser and passes. Both are named here so
    // a malformed row fails a named assertion instead of an incidental one.
    const extraColumns = rows.filter((row) => row.file.includes("\t")).map((row) => row.id);
    expect(extraColumns, "a row must be exactly '<id>\\t<file>'").toEqual([]);
    const malformedFiles = rows
      .filter((row) => !FILE_SHAPE.test(row.file))
      .map((row) => `${row.id} -> ${row.file || "(empty)"}`);
    expect(malformedFiles, "the file column must be a relative .yaml/.yml rule path").toEqual([]);
  });

  it("maps every id to the path that id denotes", () => {
    // scripts/validate.sh:327-334 — the file's stem, lower-cased, must equal the
    // id minus its last component with dots turned into slashes.
    const mismatched = rows
      .filter((row) => {
        const expected = row.id.replace(/\.[^.]*$/, "").replace(/\./g, "/");
        const actual = row.file.replace(/\.[^.]*$/, "").toLowerCase();
        return actual !== expected;
      })
      .map((row) => `${row.id} -> ${row.file || "(empty)"}`);
    expect(mismatched, "a registry id must resolve to the file that id denotes").toEqual([]);
  });

  it("clears the floors that keep the gate from being hollowed out", () => {
    // scripts/validate.sh:352-361
    // Only well-formed file columns count, as in the gate, which adds a file to
    // its config list only after the row's shape and resolution checks pass.
    const distinctFiles = new Set(
      rows.filter((row) => FILE_SHAPE.test(row.file)).map((row) => row.file),
    );
    expect(rows.length).toBeGreaterThanOrEqual(MIN_RULES);
    expect(distinctFiles.size).toBeGreaterThanOrEqual(MIN_FILES);
  });

  it.skipIf(!SUBMODULE_READY)("has the submodule at the commit the tree pins", () => {
    // scripts/validate.sh:247-252 — `git submodule status` must not report a
    // drifted (+) or uninitialised (-) pin.
    const status = execFileSync("git", ["submodule", "status", "--", RULES_DIR], {
      encoding: "utf8",
    });
    expect(
      status.startsWith("+") || status.startsWith("-"),
      `the submodule is not at the pinned commit: ${status.trim()}`,
    ).toBe(false);
  });

  it.skipIf(!SUBMODULE_READY)("resolves every id to a file the pinned submodule holds", () => {
    // scripts/validate.sh:335-339 — existence is checked against the submodule's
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
    // scripts/validate.sh:340-345 — the file must declare either the id's last
    // component or the whole id. A row whose file is absent is reported here
    // too, so a missing file fails an assertion rather than throwing.
    const undeclared = rows
      .filter((row) => {
        const path = join(RULES_DIR, row.file);
        // An empty file column resolves to the rules directory itself, so it
        // must be reported here rather than read.
        if (!existsSync(path) || !statSync(path).isFile()) {
          return true;
        }
        const leaf = row.id.slice(row.id.lastIndexOf(".") + 1);
        return !readFileSync(path, "utf8")
          .split("\n")
          .some((line) => {
            const declared = ID_LINE.exec(line);
            return declared !== null && (declared[2] === leaf || declared[2] === row.id);
          });
      })
      .map((row) => `${row.id} -> ${row.file || "(empty)"}`);
    expect(undeclared, "every manifest row must name a file that declares that rule").toEqual([]);
  });
});
