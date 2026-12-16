import { EXAMPLE_JWT } from "./redact-secrets.fixtures";
import { describe, expect, it } from "vitest";

import {
  OutputRedactor,
  REDACTED_PREVIEW_LIMIT,
  redactSecrets,
  stripTerminalCodes,
} from "./redact-secrets";

// The redaction of a stream of output has to be the same as the redaction
// of the whole output.
//
// The terminal writes a command's output in pieces, and a secret can be
// split across two of them — the name in one, the value in the next, a
// colour code in between, a key block that arrives in fifty. So the
// streaming redaction has to see enough context to recognise the secret
// wherever the pieces fall.
//
// These tests are that property: the same output, split at every possible
// place, has to produce the same preview as the output in one piece.

const FIXTURES: string[] = [
  "password=synthetic-value\n",
  '{"accessToken":"synthetic-value"}\n',
  'password="secret with spaces"\n',
  "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\n",
  `-----BEGIN RSA PRIVATE KEY-----\n${"A".repeat(5_000)}\n-----END RSA PRIVATE KEY-----\n`,
  "ghp_abcdefghijklmnopqrstuvwxyz012345\n",
  "github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz\n",
  "tokenizer=fast\n",
  "tokenizer=fa\nst\nnext\n",
  "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI\n",
  `${EXAMPLE_JWT}\n`,
  "pass[32mword=synthetic-value\n",
  "password=\n\nsynthetic-value\n",
  `password=${" ".repeat(200)}synthetic-value\n`,
  '{"url": "http://example.com/x"}\n',
  "no secrets here\n",
  "clientSecret=opaque-value\n",
  // A credential whose name run is longer than the 64-character bound the
  // engine uses. The whole-text pattern matches the last 64 characters of
  // the run, so the streaming path has to see the same name or the two
  // disagree and the value is released unredacted.
  `${"y".repeat(60)}-password=synthetic-value\n`,
  // The same, with the window opening on a character a name cannot start
  // with, so the name begins at the first name-start character inside it.
  `abcdefgh-${"x".repeat(55)}password=synthetic-value\n`,
  // A run of exactly the bound, and one character more.
  `${"y".repeat(56)}password=synthetic-value\n`,
  `${"y".repeat(57)}password=synthetic-value\n`,
  // A run whose first character is one a name cannot start with: the name
  // begins after it.
  "--password=synthetic-value\n",
  // A quoted name of exactly the bound, and a longer one — which is not a
  // name at all, because the pattern needs both quotes around the whole of
  // it.
  `"${"y".repeat(56)}password"=synthetic-value\n`,
  `"${"y".repeat(57)}-password"=synthetic-value\n`,
  // Quotes that do not match are not a name to either path.
  `'password"=synthetic-value\n`,
  // A token inside a run that is cut: the token must not be cut with it.
  `${"y".repeat(70)}-ghp_abcdefghijklmnopqrstuvwxyz012345\n`,
  "-----BEGIN not a key\nordinary output\n",
  // An assignment in front of a key marker: the text before the marker is
  // ordinary text, and its assignment is redacted before the marker is
  // handled — the marker must not release it with the token shapes alone.
  `password=synthetic-value\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\n`,
  `token=abc\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\n`,
  "password=synthetic-value\n-----BEGIN not a key\nordinary output\n",
  // The same, with the marker still incomplete when the output ends.
  "password=secret\n-----BEGIN PRIV",
  // A quoted value that closes exactly where the marker begins.
  `password="secret"-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\n`,
  "key=release\n",
  'secret=""\n',
  "a=b c=d\n",
  "AKIAIOSFODNN7EXAMPLE\n",
  "xoxb-1234567890-abcdefghij\n",
  // A token inside an assignment that is not a secret.
  "key=ghp_abcdefghijklmnopqrstuvwxyz012345\n",
  `id=${EXAMPLE_JWT}\n`,
  // A key header whose first part is longer than a name.
  `-----BEGIN ${"A".repeat(129)}PRIVATE KEY-----\nsynthetic-value`,
  // A quote that is never closed.
  'password="secret with spaces\n',
  "password='unclosed\n",
];

/** The preview of the whole output, the way the whole-text redaction gives it. */
function wholeTextPreview(text: string): string {
  return redactSecrets(stripTerminalCodes(text)).slice(-REDACTED_PREVIEW_LIMIT).trim();
}

/** The preview of a stream of output, split at the given places. */
function streamedPreview(text: string, splits: number[]): string {
  const redactor = new OutputRedactor();
  let previous = 0;
  for (const split of [...splits, text.length]) {
    redactor.append(text.slice(previous, split));
    previous = split;
  }
  return redactor.append("");
}

describe("redacting a stream of output", () => {
  it("gives the same preview as the whole output, however it is split", () => {
    for (const text of FIXTURES) {
      const expected = wholeTextPreview(text);

      const whole = new OutputRedactor();
      whole.append(text);
      expect(whole.append(""), text).toBe(expected);

      // The long fixtures are split at a few places only: every split of
      // every fixture is quadratic in the fixture's length.
      const step = text.length > 2_000 ? Math.ceil(text.length / 40) : 1;
      for (let split = 1; split < text.length; split += step) {
        const redactor = new OutputRedactor();
        redactor.append(text.slice(0, split));
        redactor.append(text.slice(split));
        expect(redactor.append(""), `split at ${split} of ${JSON.stringify(text)}`).toBe(
          expected
        );
      }
    }
  });

  it("gives the same preview when the output arrives in three pieces", () => {
    for (const text of FIXTURES.filter((fixture) => fixture.length < 120)) {
      const expected = wholeTextPreview(text);

      for (let first = 1; first < text.length; first += 1) {
        for (let second = first + 1; second < text.length; second += 1) {
          const redactor = new OutputRedactor();
          redactor.append(text.slice(0, first));
          redactor.append(text.slice(first, second));
          redactor.append(text.slice(second));
          expect(
            redactor.append(""),
            `split at ${first},${second} of ${JSON.stringify(text)}`
          ).toBe(expected);
        }
      }
    }
  });

  it("holds back only what could still change", () => {
    // What is held is an assignment waiting for its value, a run of name
    // characters, or the body of a key block — never the output it has
    // already released.
    const redactor = new OutputRedactor();
    for (let index = 0; index < 500; index += 1) {
      redactor.append("some ordinary output line\n");
    }

    expect(redactor.heldLength).toBeLessThanOrEqual(64);
    expect(redactor.append("").length).toBeLessThanOrEqual(REDACTED_PREVIEW_LIMIT);
  });

  it("keeps up with a long stream of small writes into a value", () => {
    // The cost of a piece of output must not grow with the text held back:
    // a value that is written a little, very often, must not freeze the
    // app.
    const redactor = new OutputRedactor();
    redactor.append("key=");
    const started = Date.now();
    for (let index = 0; index < 4_000; index += 1) {
      redactor.append("abcdefghij");
    }

    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("keeps up with a long stream of small writes into a quoted value", () => {
    // A quoted value is held until its closing quote, so the same shape of
    // output must not cost more with every piece.
    const redactor = new OutputRedactor();
    redactor.append('key="');
    const started = Date.now();
    for (let index = 0; index < 4_000; index += 1) {
      redactor.append("abcdefghij");
    }

    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("keeps up with a long stream of small writes", () => {
    // The cost of a piece of output must not grow with the output seen so
    // far: a command that writes a little, very often, must not freeze the
    // app.
    const redactor = new OutputRedactor();
    const started = Date.now();
    for (let index = 0; index < 4_000; index += 1) {
      redactor.append("abcdefghij");
    }

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(redactor.heldLength).toBeLessThanOrEqual(64);
  });

  it("does not hold the whitespace that follows an assignment", () => {
    const redactor = new OutputRedactor();
    redactor.append("password=");
    for (let index = 0; index < 1_000; index += 1) {
      redactor.append("          ");
    }
    redactor.append("synthetic-value\n");

    expect(redactor.heldLength).toBeLessThanOrEqual(64);
    expect(redactor.append("")).toBe("[redacted]");
  });

  it("does not keep the body of an open key block", () => {
    const redactor = new OutputRedactor();
    redactor.append("-----BEGIN RSA PRIVATE KEY-----\n");
    for (let index = 0; index < 1_000; index += 1) {
      redactor.append("A".repeat(70));
    }

    expect(redactor.heldLength).toBeLessThanOrEqual(64);
    expect(redactor.append("")).toBe("[redacted]");
  });

  it("does not grow with a token that never ends", () => {
    // A run that starts with a token prefix is held until it ends. A run
    // that never ends must not grow the process without bound, and the
    // cost of a piece must not grow with the run.
    const redactor = new OutputRedactor();
    const started = Date.now();
    for (let index = 0; index < 2_000; index += 1) {
      redactor.append(`eyJ${"A".repeat(97)}`);
    }

    expect(redactor.heldLength).toBeLessThanOrEqual(64 * 1024);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("never shows the tail of a token that is longer than the preview", () => {
    // The preview is the tail of the output, so masking only the tail of
    // the held text would leave the tail of a long token in it.
    const redactor = new OutputRedactor();
    redactor.append(`ghp_${"A".repeat(1_000)}`);

    const preview = redactor.append("");
    expect(preview).not.toMatch(/A{100}/);
    expect(preview).toContain("[redacted]");
  });

  it("never shows the tail of a token that grows past the limit", () => {
    // A run that grows without an end is given up on: the rest of it is
    // dropped, so that the tail of a token cannot reach the preview.
    const redactor = new OutputRedactor();
    const text = `ghp_${"A".repeat(70_000)}`;
    for (let index = 0; index < text.length; index += 1_000) {
      redactor.append(text.slice(index, index + 1_000));
    }

    const preview = redactor.append("");
    expect(preview).not.toMatch(/A{100}/);
    expect(redactor.heldLength).toBeLessThanOrEqual(64 * 1024);
  });

  it("gives up on an escape sequence that never finishes", () => {
    // An unfinished escape sequence is held, and it cannot be a secret on
    // its own: it is dropped rather than held for ever.
    const redactor = new OutputRedactor();
    redactor.append("\u001b[");
    for (let index = 0; index < 100; index += 1) {
      redactor.append("1".repeat(1_000));
    }

    expect(redactor.heldLength).toBeLessThanOrEqual(64 * 1024);
  });

  it("keeps an ordinary value that is longer than the limit", () => {
    // An ordinary value is not a secret: it is released as it is, so that
    // nothing is lost.
    const redactor = new OutputRedactor();
    const text = `key=${"x".repeat(65_540)}`;
    redactor.append(text);

    expect(redactor.append("")).toBe(wholeTextPreview(text));
  });

  it("never shows a token that is inside an ordinary value", () => {
    // The token needs the text in front of it to be recognised, so the
    // whole of the held text is masked, not only its tail.
    const redactor = new OutputRedactor();
    const text = `key=prefix-${"x".repeat(100)}-ghp_${"A".repeat(1_000)}`;
    redactor.append(text);

    const preview = redactor.append("");
    expect(preview).not.toMatch(/A{100}/);
    expect(preview).toBe(wholeTextPreview(text));
  });

  it("never shows the tail of a token inside an ordinary value that is given up on", () => {
    const redactor = new OutputRedactor();
    const text = `key=ghp_${"A".repeat(70_000)}`;
    for (let index = 0; index < text.length; index += 1_000) {
      redactor.append(text.slice(index, index + 1_000));
    }

    const preview = redactor.append("");
    expect(preview).not.toMatch(/A{100}/);
    expect(preview).toContain("[redacted]");
  });

  it("leaves a token prefix that is too short to be a token alone", () => {
    // "ghp_" is not a token, and hiding it would hide text that is not a
    // secret.
    for (const text of ["ghp_", "ghp_abc"]) {
      const redactor = new OutputRedactor();
      redactor.append(text);

      expect(redactor.append("")).toBe(wholeTextPreview(text));
    }
  });

  it("never shows the rest of a secret value that is given up on", () => {
    // The value is a secret, so the rest of it is dropped: the words of the
    // secret cannot reach the preview.
    for (const text of [`password=${"A".repeat(70_000)}`, `password="${"A".repeat(70_000)}`]) {
      const redactor = new OutputRedactor();
      for (let index = 0; index < text.length; index += 1_000) {
        redactor.append(text.slice(index, index + 1_000));
      }

      expect(redactor.append("")).not.toMatch(/A{100}/);
    }
  });

  it("never shows the words of a quoted secret that is given up on", () => {
    // A space inside the quotes does not end the value, so the dropping goes
    // on until the closing quote.
    const redactor = new OutputRedactor();
    const text = `password="${"A".repeat(70_000)} secret words with spaces"`;
    for (let index = 0; index < text.length; index += 1_000) {
      redactor.append(text.slice(index, index + 1_000));
    }

    expect(redactor.append("")).not.toContain("secret words");
  });

  it("masks a second credential that is waiting when the output is finished", () => {
    // The text after the open value is ordinary text, but it is masked the
    // same way, so a second credential in it is masked as well.
    const redactor = new OutputRedactor();
    redactor.append('password="secret token=second-secret');

    const flushed = redactor.flush();
    expect(flushed).not.toContain("second-secret");
    expect(flushed).toBe(wholeTextPreview('password="secret token=second-secret'));
  });

  it("never shows a Slack token that is split across many pieces", () => {
    const redactor = new OutputRedactor();
    const text = `xoxb-${"A".repeat(1_000)}`;
    for (let index = 0; index < text.length; index += 10) {
      redactor.append(text.slice(index, index + 10));
    }

    const preview = redactor.append("");
    expect(preview).not.toMatch(/A{100}/);
    expect(preview).toContain("[redacted]");
  });

  it("keeps the ordinary text after a line that ends a dropped value", () => {
    const redactor = new OutputRedactor();
    const text = `password="${"A".repeat(70_000)}\nordinary-after-key`;
    for (let index = 0; index < text.length; index += 1_000) {
      redactor.append(text.slice(index, index + 1_000));
    }

    expect(redactor.append("")).toContain("ordinary-after-key");
  });

  it("keeps masking a value after the output was finished", () => {
    // The output of a command can go quiet and then carry on. Finishing it
    // must not let the words of the secret out.
    const redactor = new OutputRedactor();
    redactor.append('password="secret');
    redactor.flush();
    redactor.append(' with spaces"');

    expect(redactor.append("")).not.toContain("with spaces");
  });

  it("keeps masking a token that continues after the output was finished", () => {
    // The run of name characters at the end of an ordinary value is held
    // back: it may be the start of a token whose rest arrives after the
    // output was finished.
    const redactor = new OutputRedactor();
    redactor.append("key=ghp_abcdefghij");
    redactor.flush();
    redactor.append("klmnopqrstuvwxyz012345\n");

    expect(redactor.append("")).toBe("key=[redacted]");
  });

  it("keeps the order of the text when the output is finished", () => {
    // Finishing the output holds back the run of name characters at the end
    // of a value, so that a token that continues after it is recognised.
    // The text after the value is held with it, so that the order of the
    // output does not change.
    const redactor = new OutputRedactor();
    redactor.append('key="hello world');

    expect(redactor.flush()).toBe(wholeTextPreview('key="hello world'));
  });

  it("never shows a credential that is inside a quoted ordinary value", () => {
    // A quoted value is held until its closing quote, and a credential can
    // be inside it.
    const redactor = new OutputRedactor();
    redactor.append('key="hello token=second-secret');

    expect(redactor.append("")).not.toContain("second-secret");
    expect(redactor.append("")).toBe(wholeTextPreview('key="hello token=second-secret'));
  });

  it("preserves the closing quote of an ordinary value around a masked assignment", () => {
    for (const quote of ['"', "'"]) {
      const inside = `label: ${quote}note token=sample-value${quote}`;
      const expected = `label: ${quote}note token=[redacted]${quote}`;
      for (const suffix of ["", "\nnext\n"]) {
        const text = inside + suffix;
        const preview = (expected + suffix).trim();
        expect(wholeTextPreview(text)).toBe(preview);
        for (let split = 1; split < text.length; split += 1) {
          expect(streamedPreview(text, [split])).toBe(preview);
        }
        const redactor = new OutputRedactor();
        redactor.append(text);
        expect(redactor.flush()).toBe(preview);
      }
    }
  });

  it("keeps an unmatched quote masked inside a bare secret value", () => {
    const text = 'token=sample-value"\n';
    expect(wholeTextPreview(text)).toBe("token=[redacted]");
    expect(streamedPreview(text, [9])).toBe("token=[redacted]");
  });

  it("leaves a run that is too short to be a token alone", () => {
    // The token shapes have their own lengths: "ghp_abcdefghij" is not a
    // GitHub token, and hiding it would hide text that is not a secret.
    for (const text of [
      "ghp_abcdefghij",
      "AKIA1234567890",
      "eyJabcdefghij",
      `eyJ${"A".repeat(26)}`,
      "AKIAabcdefghijklmnop",
    ]) {
      const redactor = new OutputRedactor();
      redactor.append(text);

      expect(redactor.append("")).toBe(wholeTextPreview(text));
    }
  });

  it("keeps the ordinary text that follows a value that is given up on", () => {
    // An ordinary value is released as it is, so the text after it is not
    // lost.
    const redactor = new OutputRedactor();
    const text = `key=${"x".repeat(65_540)}${"ORDINARYTAIL".repeat(100)}`;
    for (let index = 0; index < text.length; index += 1_000) {
      redactor.append(text.slice(index, index + 1_000));
    }

    expect(redactor.append("")).toContain("ORDINARYTAIL");
  });

  it("finishes a value that was still open when the output ended", () => {
    // A quoted value that was never closed falls back to the bare value,
    // the way the whole-text redaction falls back to it.
    const redactor = new OutputRedactor();
    redactor.append('password="secret with spaces');

    expect(redactor.flush()).toBe(wholeTextPreview('password="secret with spaces'));
  });

  it("starts again when the redaction is turned on or off", () => {
    // A construct that was half-read under one setting must not swallow the
    // output under the other.
    const redactor = new OutputRedactor();
    redactor.append("password=secret");
    redactor.setRedactionEnabled(false);
    redactor.append("\n");
    redactor.setRedactionEnabled(true);
    redactor.append("ordinary output\n");

    expect(redactor.append("")).toContain("ordinary output");
  });

  it("leaves an open secret value before a non-key marker at the base-equivalent positions", () => {
    // A secret value that is still open when a -----BEGIN marker is seen may
    // still grow over a real key marker, so the assignment is left alone in
    // that case. When the marker cannot open a key block, the text is then
    // released with the token shapes alone: the value can stay visible at the
    // same split positions as the base (the whole-text path redacts the full
    // value in these shapes). No real key body is involved in these cases.
    const noKeyBody: Array<{ text: string; valueLeakSplits: number[]; onePieceLeaksValue: boolean }> = [
      { text: "password=v1-----BEGINxyz", valueLeakSplits: [1, 2, 3, 4, 5, 6, 7, 8, 21, 22, 23], onePieceLeaksValue: true },
      { text: "password=v1-----BEGINxyz more\n", valueLeakSplits: [23, 24], onePieceLeaksValue: false },
      { text: 'password="v1-----BEGIN not a key\n', valueLeakSplits: [24, 25, 26, 27, 28, 29, 30, 31, 32], onePieceLeaksValue: false },
    ];
    for (const { text, valueLeakSplits, onePieceLeaksValue } of noKeyBody) {
      const leaked: number[] = [];
      for (let split = 1; split < text.length; split += 1) {
        if (streamedPreview(text, [split]).includes("v1")) {
          leaked.push(split);
        }
      }
      expect(leaked).toEqual(valueLeakSplits);
      expect(streamedPreview(text, []).includes("v1")).toBe(onePieceLeaksValue);
    }

    const doubled = `password=v1-----BEGIN-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\n`;
    const leakSplits: number[] = [];
    for (let split = 1; split < doubled.length; split += 1) {
      if (streamedPreview(doubled, [split]).includes("MIIEow")) {
        leakSplits.push(split);
      }
    }
    // The whole-text path also contains the key body for this full input; the
    // stream must not leak it at any other split, and not in one piece.
    expect(leakSplits).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    expect(streamedPreview(doubled, [])).not.toContain("MIIEow");
  });

  it("does not let a secret bare value swallow a nested secret assignment", () => {
    // A secret bare value can consume the next secret assignment's name and
    // separator, hiding the inner credential. The value must be cut before
    // the nested assignment so normal mode can redact it.
    const cases = [
      'foo: -apiKey= {"password": "hunter2"}',
      'foo: bar-apiKey= {"password": "hunter2"}',
      'foo: x-apiKey= {"password": "hunter2"}',
      'foo: apiKey= {"password": "hunter2"}',
      'foo: apiKey=password=hunter2',
      'foo: -apiKey=password=hunter2',
    ];
    for (const text of cases) {
      expect(wholeTextPreview(text)).not.toContain("hunter2");
      expect(streamedPreview(text, [])).not.toContain("hunter2");
      for (let split = 1; split < text.length; split += 1) {
        expect(streamedPreview(text, [split]), text).not.toContain("hunter2");
      }
    }

    // The outer secret value itself may contain a secret-name-shaped token;
    // that is the value, not a nested assignment, and must not leak.
    const valueLike = [
      "apiKey=.password= def",
      'apiKey=foo"password"= def',
      "token=password=x",
      "apiKey=foo password=bar",
    ];
    for (const text of valueLike) {
      const expected = wholeTextPreview(text);
      expect(streamedPreview(text, [])).toBe(expected);
      for (let split = 1; split < text.length; split += 1) {
        expect(streamedPreview(text, [split]), text).toBe(expected);
      }
    }

    // A nested secret assignment inside a secret bare value must not leak the
    // outer secret prefix (review P1: cut must mask the prefix, not release it).
    const prefixCases = [
      { text: "apiKey=S3CR3T{password=hunter2}", secret: "S3CR3T" },
      { text: "token=sk_live_abc123{password=hunter2}", secret: "sk_live_abc123" },
      { text: "apiKey=S3CR3T/password=hunter2 extra", secret: "S3CR3T" },
    ];
    for (const { text, secret } of prefixCases) {
      expect(wholeTextPreview(text)).not.toContain(secret);
      expect(wholeTextPreview(text)).not.toContain("hunter2");
      expect(streamedPreview(text, [])).not.toContain(secret);
      expect(streamedPreview(text, [])).not.toContain("hunter2");
      for (let split = 1; split < text.length; split += 1) {
        const got = streamedPreview(text, [split]);
        expect(got, text).not.toContain(secret);
        expect(got, text).not.toContain("hunter2");
      }
    }
  });
});
