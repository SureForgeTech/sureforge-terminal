// Offline checks for the exact upstream commit and rule mapping.
// The validation gate checks the fetched YAML with the pinned scanner.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const MANIFEST = ".semgrep/rules.tsv";
const MIN_RULES = 900;
const MIN_FILES = 850;
// warn past 90 days, fail past 120.
const MAX_SNAPSHOT_AGE_DAYS = 120;
// a registry id is its rule file's path with dots for
// slashes, plus the rule's own id; the file column is a relative rule path.
const ID_SHAPE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/;
const FILE_SHAPE = /^[A-Za-z0-9_/-]+\.ya?ml$/;
const manifest = readFileSync(MANIFEST, "utf8");
const lines = manifest.split("\n");
// scripts/validate.sh:255 and :261 read the header fields with
// `sed -n 's/^# .*snapshot: …'`, so a line must start with "# " — hash and
// space — for the field to be found. A `#registry:` line is not a header line
// to the gate and must not be one here either.
const header = lines.filter((line) => line.startsWith("# "));
// Mirror `while IFS=$'\t' read -r semgrep_rule_id semgrep_rule_file`
// (scripts/validate.sh:322-323). Tab is IFS whitespace, so bash drops leading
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
    // the gate's `sed -n 's/^# .*snapshot: \([0-9-]*\)…'`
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

  it("pins exactly one upstream commit without tracking a rules submodule", () => {
    const declarations = header.flatMap((line) => [...line.matchAll(/\bupstream: (\S+)/g)]);
    expect(declarations).toHaveLength(1);
    expect(declarations[0]?.[1]).toMatch(/^[0-9a-f]{40}$/);
    const rulesIndex = execFileSync("git", ["ls-files", "--stage", "--", ".semgrep/rules"], {
      encoding: "utf8",
    });
    expect(rulesIndex).toBe("");
  });

  it("holds well-formed, unique registry ids", () => {
    // the gate computes duplicates from the ids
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
    // a third non-empty column lands in the file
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
    // the file's stem, lower-cased, must equal the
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
    // 
    // Only well-formed file columns count, as in the gate, which adds a file to
    // its config list only after the row's shape and resolution checks pass.
    const distinctFiles = new Set(
      rows.filter((row) => FILE_SHAPE.test(row.file)).map((row) => row.file),
    );
    expect(rows.length).toBeGreaterThanOrEqual(MIN_RULES);
    expect(distinctFiles.size).toBeGreaterThanOrEqual(MIN_FILES);
  });
});
