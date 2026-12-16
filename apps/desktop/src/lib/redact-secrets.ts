// Keep secrets out of the session history.
//
// The history keeps a preview of what a command printed, and that preview is
// persisted across relaunches (see the roadmap: "persisted output previews
// improve search and replay evidence, but they can still retain sensitive
// command results until explicit redaction and sensitivity controls exist").
//
// A command that prints a token, a password, or an API key leaves it in the
// history — in the preview, and in the local storage the preview is written
// to. This module is the redaction: it masks the shapes that are secrets by
// construction, so the history can be kept without keeping the secret.
//
// The rules are deliberately conservative: a pattern that is not a secret is
// not masked, because a history that hides everything is a history nobody
// can search. Each rule is anchored to something that cannot be a false
// positive by accident — a named secret, a credential in an assignment, a
// token with a recognisable prefix.

/** What a redacted value is replaced with. */
export const REDACTION_PLACEHOLDER = "[redacted]";

/**
 * The words a secret is usually stored under.
 *
 * The comparison is against the WORDS of a name, not against the name as a
 * whole: "accessToken" is a secret and "tokenizer" is not, and the only
 * difference is the word boundary. A plural counts ("secrets", "tokens",
 * "passwords"), and the match is case-insensitive.
 */
const SECRET_WORDS = new Set([
  "password",
  "passwd",
  "pass",
  "passphrase",
  "secret",
  "token",
  "credential",
  "auth",
  "apikey",
  "accesskey",
  "privatekey",
]);

// A name that pairs a qualifier with "key" is a secret: "apiKey",
// "accessKey", "privateKey". A bare "key" is NOT — "key=value" is far more
// often a lookup than a credential.
const SECRET_KEY_QUALIFIERS = new Set([
  "api",
  "access",
  "private",
  "client",
  "signing",
  "encryption",
  "ssh",
]);

// KEY=value, "key": "value", key: value — the name is captured on its own so
// it can be checked word by word, and the separator is captured so the
// replacement keeps the shape of the text.
//
// The name is bounded: an unbounded one is QUADRATIC on a long line of
// output (the engine tries every name length at every position), and a
// 70 kB base64 blob would take seconds to redact.
const ASSIGNMENT_PATTERN =
  /(["']?)([A-Za-z0-9_][A-Za-z0-9_.-]{0,63})\1(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/g;

// Well-known token shapes. Each is long enough and specific enough that a
// false positive is very unlikely.
const TOKEN_PATTERNS: RegExp[] = [
  // AWS access key ids.
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  // GitHub tokens.
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  // GitHub fine-grained personal access tokens.
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  // GitLab tokens.
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  // Slack tokens.
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  // JSON web tokens.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  // A private key block.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // A private key block that has NOT ended yet: the closed-block pattern
  // cannot match it, so its body would sit in the preview unhidden until
  // the block ends. It runs after the closed pattern, so a finished block
  // is already gone by then.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/g,
];

/**
 * The words of a name.
 *
 * "AWS_SECRET_ACCESS_KEY" becomes [aws, secret, access, key], "accessToken"
 * becomes [access, token], and "api-key" becomes [api, key]. The separators
 * are `-`, `_`, `.` and the case change in a camelCase name.
 */
export function secretNameWords(name: string): string[] {
  return name
    .replace(/^["']|["']$/g, "")
    .split(/[^A-Za-z0-9]+/)
    .flatMap((chunk) => chunk.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(" "))
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
}

function isSecretWord(word: string): boolean {
  if (SECRET_WORDS.has(word)) {
    return true;
  }
  // A plural is the same word.
  if (word.length > 3 && word.endsWith("s")) {
    return SECRET_WORDS.has(word.slice(0, -1));
  }
  return false;
}

function singular(word: string): string {
  return word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word;
}

/**
 * Whether a name is one a secret is stored under.
 *
 * The name is split into words and checked: a secret word anywhere in it
 * makes it a secret name, and so does a qualified "key" ("apiKey").
 */
export function isSecretName(name: string): boolean {
  const words = secretNameWords(name);

  for (const word of words) {
    if (isSecretWord(word)) {
      return true;
    }
  }

  for (let index = 0; index + 1 < words.length; index += 1) {
    if (words[index + 1] !== "key" && words[index + 1] !== "keys") {
      continue;
    }
    if (SECRET_KEY_QUALIFIERS.has(singular(words[index]))) {
      return true;
    }
  }

  return false;
}

/**
 * The start of the first secret assignment inside a secret bare value, or -1.
 *
 * Mirrors the streaming redactor: a secret bare value can swallow a later
 * secret assignment name and separator, hiding the inner credential.
 */
function firstSecretAssignmentInValue(text: string): number {
  for (let index = 1; index < text.length; index += 1) {
    const character = text[index];
    if (character !== "=" && character !== ":") {
      continue;
    }
    const nameStart = nameBefore(text, index);
    if (nameStart <= 0) {
      continue;
    }
    const name = text.slice(nameStart, index);
    if (!isSecretName(name)) {
      continue;
    }
    const cut = (nameStart > 0 && (text[nameStart - 1] === '"' || text[nameStart - 1] === "'")) ? nameStart - 1 : nameStart;
    if (cut <= 0) continue;
    if (NAME_CHARACTER.test(text[cut - 1] ?? "")) continue;
    return cut;
  }
  return -1;
}

/**
 * Mask the secrets in a piece of text.
 *
 * A masked value is replaced with a fixed placeholder, so the shape of the
 * output changes. That is the point: the history must not be able to give
 * the secret back.
 */
export function redactSecrets(text: string): string {
  if (!text) {
    return text;
  }

  const pattern = new RegExp(ASSIGNMENT_PATTERN.source, ASSIGNMENT_PATTERN.flags);
  let redacted = "";
  let lastIndex = 0;
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
    const [match, , name, , value] = m;
    if (!isSecretName(name)) {
      // Do not consume the value: a nested secret assignment may be inside it.
      const prefix = match.slice(0, match.length - value.length);
      redacted += text.slice(lastIndex, m.index) + prefix;
      lastIndex = m.index + prefix.length;
      pattern.lastIndex = lastIndex;
      continue;
    }

    const inner = value.startsWith('"')
      ? value.slice(1, -1)
      : value.startsWith("'")
        ? value.slice(1, -1)
        : value;
    // An empty value is not a secret, and neither is one that is already
    // the placeholder.
    if (!inner || inner === REDACTION_PLACEHOLDER) {
      redacted += text.slice(lastIndex, m.index) + match;
      lastIndex = m.index + match.length;
      continue;
    }

    const valueQuote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
    const isQuoted = valueQuote !== "";
    if (!isQuoted) {
      const nested = firstSecretAssignmentInValue(value);
      if (nested > 0) {
        const prefix = match.slice(0, match.length - value.length) + maskedValue(value.slice(0, nested));
        redacted += text.slice(lastIndex, m.index) + prefix;
        lastIndex = m.index + match.length - value.length + nested;
        pattern.lastIndex = lastIndex;
        continue;
      }
    }

    const prefix = text.slice(lastIndex, m.index) + match.slice(0, match.length - value.length);
    const closing = isQuoted
      ? ""
      : closingOrdinaryQuote(
          redacted.slice(-REDACTED_PREVIEW_LIMIT) + prefix.slice(-REDACTED_PREVIEW_LIMIT),
          value
        );
    redacted += prefix + maskedValue(value) + closing;
    lastIndex = m.index + match.length;
  }
  redacted += text.slice(lastIndex);

  for (const tokenPattern of TOKEN_PATTERNS) {
    redacted = redacted.replace(tokenPattern, REDACTION_PLACEHOLDER);
  }

  return redacted;
}

/**
 * Whether a piece of text looks like it holds a secret.
 *
 * Used to tell the user that a preview was redacted, rather than leaving
 * them to wonder why a command's output looks odd.
 */
export function containsSecret(text: string): boolean {
  if (!text) {
    return false;
  }
  return redactSecrets(text) !== text;
}

/**
 * Mask only the tokens in a piece of text.
 *
 * The whole-text redaction masks the assignments first and the tokens
 * after, so a piece of text that is not part of an assignment is masked
 * with the token shapes alone.
 */
function maskTokens(text: string): string {
  let masked = text;
  for (const pattern of TOKEN_PATTERNS) {
    masked = masked.replace(pattern, REDACTION_PLACEHOLDER);
  }
  return masked;
}

// The escape codes a terminal writes around its output, and the bell.
const ANSI_ESCAPE_CHARACTER = String.fromCharCode(27);
const TERMINAL_BELL_CHARACTER = String.fromCharCode(7);
const ANSI_ESCAPE_SEQUENCE_REGEX = new RegExp(
  `${ANSI_ESCAPE_CHARACTER}\\[[0-9;?]*[ -/]*[@-~]`,
  "g"
);
const TERMINAL_BELL_REGEX = new RegExp(TERMINAL_BELL_CHARACTER, "g");

// An escape sequence that has not finished arriving.
//
// A colour code can split a name — "pass" + ESC + "word" — and a name that
// is split cannot be recognised, so an unfinished sequence is carried into
// the next piece of output and the text in front of it is held until the
// sequence completes.
const INCOMPLETE_ESCAPE_TAIL_REGEX = new RegExp(
  `${ANSI_ESCAPE_CHARACTER}(?:\\[[0-9;?]*[ -/]*)?$`
);

/** How much of the redacted output the preview keeps. */
export const REDACTED_PREVIEW_LIMIT = 600;


// A private key block, open or closed. The whole markers are used, so that a
// "-----BEGIN" that is not a key block is not treated as one.
const PRIVATE_KEY_END = "-----END [A-Z ]*PRIVATE KEY-----";

// The longest a credential name can be. A run of name characters longer
// than this is not a name — but the whole-text pattern matches the last this
// many characters of such a run, so the redactor holds that much of a longer
// run back.
const MAX_CREDENTIAL_NAME_LENGTH = 64;

// How much text the redactor holds back before it gives up on precision
// and masks what it holds. A construct that grows without an end — a token
// that never stops, a header that never completes — is the only thing that
// can reach it.
const MAX_HELD_TEXT = 64 * 1024;

// The characters a name, a token or a key marker is made of.
const NAME_CHARACTER = /[A-Za-z0-9_.-]/;

// The characters a name can start with, and the word characters a token
// shape needs a boundary in front of.
const NAME_START_CHARACTER = /[A-Za-z0-9_]/;

// The quotes that can open and close a name.
const QUOTE_CHARACTER = /["']/;

// The prefixes a run can start with and still be a token, and the least a
// token can be after its prefix: the shortest run the whole-text
// redaction's own token shapes would mask.
const TOKEN_PREFIXES: string[] = [
  "AKIA",
  "ASIA",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "github_pat_",
  "glpat-",
  "xoxa-",
  "xoxb-",
  "xoxp-",
  "xoxr-",
  "xoxs-",
  "eyJ",
];

/**
 * The tail of the text that is an escape sequence that has not finished.
 */
function incompleteEscapeTail(text: string): string {
  const match = INCOMPLETE_ESCAPE_TAIL_REGEX.exec(text);
  return match ? match[0] : "";
}

/**
 * The terminal's own codes, stripped.
 *
 * The escape codes are stripped BEFORE the redaction, so a coloured
 * "password=" is still a "password=" and a secret that a colour code split
 * in half is still found.
 */
export function stripTerminalCodes(text: string): string {
  return text
    .replace(ANSI_ESCAPE_SEQUENCE_REGEX, "")
    .replace(/\r/g, "")
    .replace(TERMINAL_BELL_REGEX, "");
}

/**
 * The name in front of a separator, and where it starts.
 *
 * A name is a run of name characters that starts with a letter, a digit or
 * an underscore, and it is at most 64 characters long.
 *
 * ASSIGNMENT_PATTERN is not anchored, so on a run that is longer than the
 * bound it matches the LAST 64 characters of it: the name starts at the
 * first name-start character at or after the start of that window, and a
 * window without one is not a name at all. A quoted name is different — the
 * pattern needs a quote in front of the name and the same quote behind it,
 * so the name is the whole run between the two quotes and a longer run is
 * not a name.
 */
function nameBefore(text: string, separator: number): number {
  // A quoted name: the quote closes it, so the name is the run before it.
  let end = separator;
  const closing = text[end - 1];
  const quoted = closing === '"' || closing === "'";
  if (quoted) {
    end -= 1;
  }

  let start = end;
  while (start > 0 && NAME_CHARACTER.test(text[start - 1])) {
    start -= 1;
  }
  if (start === end) {
    return -1;
  }

  if (quoted) {
    // The name is the run between the quotes: it has to be whole, within
    // the bound, and opened by the quote that closes it.
    if (end - start > MAX_CREDENTIAL_NAME_LENGTH || text[start - 1] !== closing) {
      return -1;
    }
    return NAME_START_CHARACTER.test(text[start]) ? start : -1;
  }

  // The window the pattern can match, and the first name-start character
  // in it.
  start = Math.max(start, end - MAX_CREDENTIAL_NAME_LENGTH);
  while (start < end && !NAME_START_CHARACTER.test(text[start])) {
    start += 1;
  }
  return start === end ? -1 : start;
}

/**
 * Where a value that starts at the beginning of this text ends, or -1 while
 * the value is still open.
 *
 * The rules `lexValue` uses: a quoted value ends at its closing quote, and a
 * quote that is never closed — or one with a newline in front of it — falls
 * back to the bare value, which ends at the first whitespace or delimiter.
 */
function valueEnd(text: string): number {
  const quote = text[0] === '"' || text[0] === "'" ? text[0] : "";
  if (quote) {
    const closing = text.indexOf(quote, 1);
    if (closing >= 0 && !text.slice(0, closing).includes("\n")) {
      return closing + 1;
    }
    if (closing < 0 && !text.includes("\n")) {
      return -1;
    }
  }
  const bare = /[\s,;}]/.exec(text);
  return bare ? bare.index : -1;
}

/**
 * The next assignment in the text.
 *
 * An assignment is a name, a separator and a value, and it is found the
 * same way the whole-text redaction finds it: the first separator that has a
 * name in front of it.
 */
function findAssignment(text: string): { nameStart: number; separator: number } | undefined {
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character !== "=" && character !== ":") {
      continue;
    }
    const nameStart = nameBefore(text, index);
    if (nameStart >= 0) {
      return { nameStart, separator: index };
    }
  }
  return undefined;
}

/**
 * Whether the text is a private key header, and whether it could still
 * become one.
 *
 * The whole-text redaction only treats "-----BEGIN [A-Z ]*PRIVATE KEY-----"
 * as a key block, so a "-----BEGIN" that is not one is ordinary text. A
 * header that is not complete yet may still become one, and is held until
 * it does.
 */
function privateKeyHeaderState(text: string): "complete" | "partial" | "none" {
  const literal = "PRIVATE KEY-----";
  const rest = text.slice("-----BEGIN ".length);

  // The header is complete when the literal follows a run of capitals and
  // spaces. The run may be of any length, so the whole-text pattern is used
  // here rather than a bound.
  if (new RegExp(`^[A-Z ]*${literal}`).test(rest)) {
    return "complete";
  }

  // It may still become one when what is left is the start of the literal.
  // The literal is short, so only the last few places the "[A-Z ]*" part
  // can end are worth looking at.
  for (let split = Math.max(0, rest.length - literal.length); split <= rest.length; split += 1) {
    const head = rest.slice(0, split);
    if (!/^[A-Z ]*$/.test(head)) {
      continue;
    }
    const tail = rest.slice(split);
    if (tail.length < literal.length && literal.startsWith(tail)) {
      return "partial";
    }
  }
  return "none";
}

/**
 * Whether a token could start at this place in a run of name characters.
 *
 * A token starts at a word boundary — the character in front of it is not a
 * word character — and begins with one of the recognisable prefixes. It is
 * not held to the length of a credential name: a token is longer than a
 * name, and a token that is released too early leaves its tail in the
 * preview. The start of the run counts as a boundary, because the text in
 * front of a run that is held has already been released.
 */
function couldStartToken(run: string, index: number): boolean {
  if (index > 0 && NAME_START_CHARACTER.test(run[index - 1])) {
    return false;
  }
  return TOKEN_PREFIXES.some((prefix) => run.startsWith(prefix, index));
}

/**
 * Whether a run of name characters is a token and nothing else.
 *
 * The placeholder is only used for text that IS a token: a bare "ghp_" is
 * not one, and hiding it would hide text that is not a secret. The
 * whole-text token shapes are used, so a run that is the right length but
 * the wrong shape — "eyJ" without the three segments of a JSON web token,
 * an AWS key id in lower case — is left alone as well.
 *
 * The shapes need a boundary after the token, so a delimiter is added to
 * see whether the run would be masked.
 */
function isWholeTokenRun(run: string): boolean {
  const probe = `${run} `;
  for (const pattern of TOKEN_PATTERNS) {
    if (pattern.source.includes("PRIVATE KEY")) {
      continue;
    }
    const shape = new RegExp(`^(?:${pattern.source}) $`, pattern.flags.replace("g", ""));
    if (shape.test(probe)) {
      return true;
    }
  }
  return false;
}

/**
 * The masked form of a value, the way the whole-text redaction masks it.
 *
 * A quoted value keeps its quotes around the placeholder, and a value that
 * is empty — or one that is already the placeholder — is left alone.
 */
function maskedValue(value: string): string {
  const inner = value.startsWith('"')
    ? value.slice(1, -1)
    : value.startsWith("'")
      ? value.slice(1, -1)
      : value;
  if (!inner || inner === REDACTION_PLACEHOLDER) {
    return value;
  }
  const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
  return `${quote}${REDACTION_PLACEHOLDER}${quote}`;
}

// A bare credential inside a quoted ordinary assignment can consume the
// wrapper's closing quote. Restore that quote without changing which input
// the redactor masks. Only a matching, unescaped wrapper establishes a quote.
function closingOrdinaryQuote(prefix: string, value: string): string {
  const quote = value[value.length - 1];
  if (
    (quote !== '"' && quote !== "'") ||
    value.indexOf(quote) !== value.length - 1 ||
    value[value.length - 2] === "\\"
  ) {
    return "";
  }

  const context = prefix.slice(-REDACTED_PREVIEW_LIMIT);
  const wrapper = /(?:^|[\s,{;])(["']?)([A-Za-z0-9_][A-Za-z0-9_.-]{0,63})\1[ \t]*[:=][ \t]*(["'])[^"'\\\r\n]*$/.exec(context);
  return wrapper?.[3] === quote && !isSecretName(wrapper[2]) ? quote : "";
}

/**
 * Keeps the redacted preview of a stream of output.
 *
 * The output arrives in pieces and is unbounded, and a secret may straddle
 * two pieces — so the redaction has to see enough context to recognise it,
 * and it must not have to look at the whole output again for every piece.
 *
 * The redactor is therefore a small lexer over the pieces:
 *
 * - NORMAL: the text is released as soon as nothing in it can still change.
 *   What can still change is an assignment whose value has not arrived, a
 *   run of name characters that could still become a credential name, and a
 *   token that could still grow.
 * - AWAITING-VALUE: a secret assignment's separator was seen. Its value may
 *   be on the next line, so the whitespace is released as it arrives and the
 *   value is masked when it comes.
 * - SECRET-VALUE / SECRET-QUOTED-VALUE: the value of a secret assignment.
 *   It is one secret, so it is masked and dropped as it arrives.
 * - PLAIN-VALUE / PLAIN-QUOTED-VALUE: the value of an assignment that is
 *   not a secret. It is held until it ends and released as one thing, so
 *   that a token inside it is masked as a whole and a construct inside it
 *   is not picked up a second time.
 * - KEY: the body of a private key block. It is masked and dropped as it
 *   arrives, so a key block of any length costs nothing.
 *
 * What is released is masked once, and what is held is small, so the cost
 * of a piece of output does not grow with the output seen so far.
 */
export class OutputRedactor {
  /** The released output, already masked. Only its tail is kept. */
  private emitted = "";
  /** The text that is still held back, because something in it may change. */
  private pending = "";
  /** An escape sequence that has not finished arriving. */
  private escapeCarry = "";
  private mode:
    | "normal"
    | "awaiting-value"
    | "secret-value"
    | "secret-quoted-value"
    | "drop-run"
    | "drop-value"
    | "drop-quoted-value"
    | "key" = "normal";
  /** The quote that opened the value, when the value is quoted. */
  private valueQuote = "";
  /** Whether the value's placeholder has already been released. */
  private valueMasked = false;
  /** Where the run of name characters at the tail of the text starts. */
  private runStartCache = -1;
  private redactEnabled: boolean;

  constructor(redact: boolean = true) {
    this.redactEnabled = redact;
  }

  /**
   * Turn the redaction on or off.
   *
   * The setting is a preference the user can change while a command runs,
   * so the next piece of output follows the new setting — and the lexer
   * starts again, so that a construct that was half-read under the old
   * setting cannot swallow the output under the new one.
   */
  setRedactionEnabled(redact: boolean) {
    if (redact === this.redactEnabled) {
      return;
    }
    this.redactEnabled = redact;
    this.mode = "normal";
    this.valueQuote = "";
    this.valueMasked = false;
  }

  /**
   * Finish the output.
   *
   * A value that was still open when the output ended is masked the way the
   * whole-text redaction masks it — a quoted value that was never closed
   * falls back to the bare value — so that what is kept is the same as if
   * the output had arrived in one piece.
   */
  flush(): string {
    if (this.mode === "secret-value" || this.mode === "secret-quoted-value") {
      const bare = /[\s,;}]/.exec(this.pending);
      const value = bare ? this.pending.slice(0, bare.index) : this.pending;
      // The text after the value is ordinary text, the way the whole-text
      // redaction reads it — but it is masked the same way, so that a second
      // credential in it is masked as well.
      const after = bare ? this.pending.slice(bare.index) : "";
      // A secret value is masked as one thing.
      const closing = this.mode === "secret-value" ? closingOrdinaryQuote(this.emitted, value) : "";
      this.release(maskedValue(value) + closing);
      this.release(this.redactEnabled ? redactSecrets(after) : after);
      this.pending = "";
      // The value stays OPEN: output that arrives after this is still part
      // of it, and it is still masked.
    }
    return this.preview();
  }

  /**
   * How much text the redactor is holding back.
   *
   * What is held is what could still change: an assignment waiting for its
   * value, a run of name characters, the body of a key block. It is small by
   * construction, and this is how a caller can see that it stays small.
   */
  get heldLength(): number {
    return this.pending.length + this.escapeCarry.length;
  }

  /**
   * Add a piece of output, and return the redacted preview of everything
   * seen so far.
   */
  append(chunk: string): string {
    // The escape codes. An unfinished sequence is carried into the next
    // piece, and the text in front of it is held: a colour code can split a
    // name, and a name that is split cannot be recognised.
    const combined = this.escapeCarry + chunk;
    const carry = incompleteEscapeTail(combined);
    this.escapeCarry = carry;
    const text = stripTerminalCodes(combined.slice(0, combined.length - carry.length));

    if (this.escapeCarry) {
      // The text in front of an unfinished escape sequence may be part of a
      // name, so nothing is released until the sequence completes.
      this.pending += text;
      this.guardHeldText();
      return this.preview();
    }

    this.pending += text;
    this.lex();
    this.guardHeldText();
    return this.preview();
  }

  /**
   * Give up on precision when too much is held back.
   *
   * The held text is what could still change, and it is small by
   * construction — except for a construct that grows without an end, like a
   * token that never stops or a header that never completes. When that
   * happens, the held text is masked and the rest of the construct is
   * dropped: the preview says less than it could, never more.
   */
  private guardHeldText(): void {
    if (this.pending.length + this.escapeCarry.length <= MAX_HELD_TEXT) {
      return;
    }
    const held = this.pending;
    this.pending = "";
    // An unfinished escape sequence is dropped: it cannot be a secret on
    // its own, and it would otherwise be held for ever.
    this.escapeCarry = "";

    switch (this.mode) {
      case "secret-value":
      case "secret-quoted-value":
        // The value is a secret: it is dropped, and the placeholder says
        // so. The rest of the value is dropped as well, so that the words
        // of the secret cannot reach the preview.
        this.release(REDACTION_PLACEHOLDER);
        this.mode =
          this.mode === "secret-quoted-value" ? "drop-quoted-value" : "drop-value";
        this.valueMasked = false;
        return;
      case "key":
        // The body of a key block is already dropped.
        return;
      default:
        break;
    }

    this.release(REDACTION_PLACEHOLDER);
    if (held.includes("-----BEGIN")) {
      // The rest of a key block is dropped.
      this.mode = "key";
      return;
    }
    // The rest of a run is dropped, so that the tail of a token cannot
    // reach the preview.
    this.mode = "drop-run";
  }

  /** Read as much of the held text as can be read. */
  private lex(): void {
    let progressed = true;
    while (progressed) {
      progressed = false;

      switch (this.mode) {
        case "normal":
          progressed = this.lexNormal();
          break;
        case "awaiting-value":
          progressed = this.lexAwaitingValue();
          break;
        case "secret-value":
        case "secret-quoted-value":
          progressed = this.lexValue();
          break;
        case "drop-run":
          progressed = this.lexDropRun();
          break;
        case "drop-value":
          progressed = this.lexDropValue();
          break;
        case "drop-quoted-value":
          progressed = this.lexDropQuotedValue();
          break;
        case "key":
          progressed = this.lexKey();
          break;
      }
    }
  }

  /**
   * The first assignment in the text in front of a key marker, when taking
   * it cannot break a key block.
   *
   * When the marker can open a key block, an assignment whose value runs into
   * the marker is left alone: its value would swallow the marker, and the key
   * block the marker opens has to be dropped whole. When the marker cannot be
   * a key block there is nothing to protect, and the assignment is taken
   * whatever its value does — which is what the whole-text redaction does.
   */
  private assignmentBefore(
    marker: number,
    keyBlockPossible: boolean
  ): { nameStart: number; separator: number } | undefined {
    const assignment = findAssignment(this.pending.slice(0, marker));
    if (!assignment) {
      return undefined;
    }
    if (!keyBlockPossible) {
      return this.swallowsKeyMarker(assignment) ? undefined : assignment;
    }
    // A bare value ends at the first whitespace or delimiter and a quoted
    // value at its closing quote: either in front of the marker is what makes
    // the value end before it. The whitespace that belongs to the separator
    // itself does not end a value.
    const value = this.pending.slice(assignment.separator + 1, marker).replace(/^\s*/, "");
    if (/[\s,;}]/.test(value)) {
      return assignment;
    }
    const opening = value[0];
    return (opening === '"' || opening === "'") && value.indexOf(opening, 1) > 0
      ? assignment
      : undefined;
  }

  /**
   * Whether taking this assignment would drop a key marker that can open a
   * key block.
   *
   * A secret assignment's value is masked and dropped, so a marker inside it
   * is never read and the key block it opens would reach the preview. An
   * ordinary value is scanned as text, so its marker is still found.
   */
  private swallowsKeyMarker(assignment: { nameStart: number; separator: number }): boolean {
    const name = this.pending.slice(assignment.nameStart, assignment.separator);
    if (!this.redactEnabled || !isSecretName(name)) {
      return false;
    }
    // The value starts after the separator's own whitespace.
    const after = this.pending.slice(assignment.separator + 1);
    const start = assignment.separator + 1 + (/^\s*/.exec(after)?.[0].length ?? 0);
    const end = valueEnd(this.pending.slice(start));
    if (end < 0) {
      // The value is still open: it may still grow over a marker.
      return true;
    }
    for (let from = start; from < start + end; from += 1) {
      const marker = this.pending.indexOf("-----BEGIN", from);
      if (marker < 0 || marker >= start + end) {
        return false;
      }
      if (privateKeyHeaderState(this.pending.slice(marker)) !== "none") {
        return true;
      }
      from = marker;
    }
    return false;
  }

  /**
   * The start of the first secret assignment inside a value, or undefined.
   *
   * A secret bare value can consume a later secret assignment's name and
   * separator, which hides the inner credential. The value is cut before the
   * nested assignment so normal mode can redact it.
   */
  private firstSecretAssignment(text: string): number | undefined {
    for (let index = 1; index < text.length; index += 1) {
      const character = text[index];
      if (character !== "=" && character !== ":") {
        continue;
      }
      const nameStart = nameBefore(text, index);
      if (nameStart <= 0) {
        continue;
      }
      const name = text.slice(nameStart, index);
      if (!this.redactEnabled || !isSecretName(name)) {
        continue;
      }
      const cut = (nameStart > 0 && (text[nameStart - 1] === '"' || text[nameStart - 1] === "'")) ? nameStart - 1 : nameStart;
      if (cut <= 0) continue;
      // Only cut when the nested assignment is not glued to a name/value
      // character, otherwise the outer secret's own value may be exposed.
      if (NAME_CHARACTER.test(text[cut - 1] ?? "")) continue;
      return cut;
    }
    return undefined;
  }

  /** An assignment was found: the text up to its separator is released. */
  private takeAssignment(assignment: { nameStart: number; separator: number }): boolean {
    const name = this.pending.slice(assignment.nameStart, assignment.separator);
    // With the redaction off, nothing is masked and nothing is dropped.
    const secret = this.redactEnabled && isSecretName(name);

    // The text before the assignment, the name and the separator, released
    // as one thing: the name can begin inside a run of name characters, and
    // a token that runs into it has to be masked as a whole.
    this.releaseTokens(this.pending.slice(0, assignment.separator + 1));
    this.pending = this.pending.slice(assignment.separator + 1);
    // A secret assignment's value is masked and dropped. An ordinary
    // value is ordinary text: it is read the way the whole-text redaction
    // reads the text after an assignment, so a credential inside it is
    // masked too — and the cost of a piece of output stays the same.
    if (secret) {
      this.mode = "awaiting-value";
    }
    return true;
  }

  /** The text between the constructs: it is released, masked as tokens. */
  private lexNormal(): boolean {
    // A private key block comes first: its marker is not a name, and its
    // body is dropped as it arrives. With the redaction off it is ordinary
    // text.
    const keyStart = this.redactEnabled ? this.pending.indexOf("-----BEGIN") : -1;
    if (keyStart >= 0) {
      const header = privateKeyHeaderState(this.pending.slice(keyStart));
      // The text in front of the marker is ordinary text, and an assignment
      // in it is redacted before the marker is handled — otherwise the
      // marker would release it with the token shapes alone and its value
      // would reach the preview.
      const before = this.assignmentBefore(keyStart, header !== "none");
      if (before) {
        return this.takeAssignment(before);
      }
      if (header === "partial") {
        // The header is not complete yet: it may still be one.
        return false;
      }
      if (header === "complete") {
        this.releaseTokens(this.pending.slice(0, keyStart));
        this.release(REDACTION_PLACEHOLDER);
        this.pending = this.pending.slice(keyStart);
        this.mode = "key";
        return true;
      }
      // It is not a key block at all: it is ordinary text, and the text
      // after it is scanned as usual.
      this.releaseTokens(this.pending.slice(0, keyStart + "-----BEGIN".length));
      this.pending = this.pending.slice(keyStart + "-----BEGIN".length);
      return true;
    }

    const assignment = findAssignment(this.pending);

    if (assignment) {
      return this.takeAssignment(assignment);
    }

    // No assignment: the text is a token, or it is ordinary text.
    const runStart = this.runStart();
    if (runStart >= 0) {
      const run = this.pending.slice(runStart);
      // The run may still become the name of a credential, and the name the
      // whole-text pattern matches on a longer run is its last
      // MAX_CREDENTIAL_NAME_LENGTH name characters, so that much of it is
      // held.
      const nameStart = NAME_CHARACTER.test(run[0]) ? 0 : 1;
      const nameEnd = QUOTE_CHARACTER.test(run[run.length - 1]) ? run.length - 1 : run.length;
      let hold =
        nameEnd - nameStart > MAX_CREDENTIAL_NAME_LENGTH
          ? nameEnd - MAX_CREDENTIAL_NAME_LENGTH
          : 0;
      // A token must not be cut in two: when the part that would be released
      // could still start one, the whole run is held, as a run that starts
      // with a token prefix is.
      for (let index = 0; index < hold; index += 1) {
        if (couldStartToken(run, index)) {
          hold = 0;
          break;
        }
      }
      this.releaseTokens(this.pending.slice(0, runStart + hold));
      this.pending = this.pending.slice(runStart + hold);
      this.runStartCache = 0;
      return false;
    }

    // Nothing can change any more: the text is released.
    this.releaseTokens(this.pending);
    this.pending = "";
    return false;
  }

  /** A secret assignment's separator was seen: the value may still come. */
  private lexAwaitingValue(): boolean {
    const text = this.pending;
    if (text.length === 0) {
      return false;
    }

    const character = text[0];
    if (/\s/.test(character)) {
      // The whitespace belongs to the separator: it is released as it
      // arrives, and the value may still come after it.
      this.releaseTokens(character);
      this.pending = text.slice(1);
      return true;
    }

    if (character === "," || character === ";" || character === "}") {
      // The value is empty, so there is no secret to mask.
      this.releaseTokens(character);
      this.pending = text.slice(1);
      this.mode = "normal";
      return true;
    }

    // The value starts here. It is held until it ends, so that the masked
    // form is the same as the whole-text redaction's — the quotes around a
    // value are part of it.
    this.valueQuote = character === '"' || character === "'" ? character : "";
    this.mode = this.valueQuote ? "secret-quoted-value" : "secret-value";
    return true;
  }

  /** The value of an assignment is arriving. */
  private lexValue(): boolean {
    const text = this.pending;
    if (text.length === 0) {
      return false;
    }

    const quoted = this.mode === "secret-quoted-value";
    const secret = this.redactEnabled && (this.mode === "secret-value" || quoted);

    // The value's extent: a quoted value ends at its closing quote, and a
    // bare value at the first whitespace or delimiter. A quote that is
    // never closed ends the value at the first whitespace instead, which is
    // what the whole-text redaction does with it.
    let end: number;
    if (quoted) {
      const closing = this.closingQuote(text);
      if (closing >= 0) {
        // The closing quote is part of the value: the whole-text redaction
        // keeps the quotes around the placeholder.
        end = closing + 1;
      } else if (text.includes("\n")) {
        // A newline before the closing quote: the whole-text redaction's
        // quoted pattern cannot span a line, so the value falls back to the
        // bare one, which ends at the first whitespace.
        const bare = /[\s,;}]/.exec(text);
        if (!bare) {
          return false;
        }
        end = bare.index;
      } else {
        // The closing quote may still arrive: the value is held.
        return false;
      }
    } else {
      const bare = /[\s,;}]/.exec(text);
      if (!bare) {
        // The value goes on.
        return false;
      }
      end = bare.index;
    }

    // A secret bare value can swallow a later secret assignment name, so the
    // inner credential is never seen. Cut before the nested assignment and let
    // normal mode redact it. The prefix is masked (not released as tokens)
    // because it is still part of the outer secret value.
    if (secret && !quoted) {
      const nested = this.firstSecretAssignment(text.slice(0, end));
      if (nested !== undefined && nested > 0) {
        this.release(maskedValue(text.slice(0, nested)));
        this.pending = text.slice(nested);
        this.mode = "normal";
        this.valueMasked = false;
        return true;
      }
    }

    // The value ends here: it is released as one thing, so that a token
    // inside it is masked as a whole and the masked form is the same as the
    // whole-text redaction's.
    const value = text.slice(0, end);
    if (!secret) {
      this.releaseTokens(value);
    } else {
      const closing = quoted ? "" : closingOrdinaryQuote(this.emitted, value);
      this.release(maskedValue(value) + closing);
    }
    this.pending = text.slice(end);
    this.mode = "normal";
    this.valueMasked = false;
    return true;
  }

  /**
   * The closing quote of a quoted value, if there is one.
   *
   * A quote that is never closed ends the value at the first whitespace
   * instead: the whole-text redaction's quoted pattern cannot span a line,
   * so it falls back to the bare value.
   */
  private closingQuote(text: string): number {
    if (!this.valueQuote) {
      return -1;
    }
    const end = text.indexOf(this.valueQuote, 1);
    if (end < 0) {
      return -1;
    }
    if (text.slice(0, end).includes("\n")) {
      return -1;
    }
    return end;
  }

  /** The value's quote, when it has one. */
  private get hasValueQuote(): boolean {
    return this.valueQuote !== "";
  }

  /**
   * The rest of a run that was given up on is arriving: it is dropped.
   *
   * The run was too long to hold, and it may be a token, so the rest of it
   * cannot be released.
   */
  private lexDropRun(): boolean {
    const end = this.pending.search(/[^A-Za-z0-9_.-]/);
    if (end < 0) {
      if (this.pending.length === 0) {
        return false;
      }
      this.pending = "";
      return true;
    }
    this.pending = this.pending.slice(end);
    this.mode = "normal";
    return true;
  }

  /**
   * The rest of an ordinary value that was given up on is arriving: it is
   * dropped.
   *
   * The value was too long to hold, and it may hold a token, so the rest of
   * it cannot be released.
   */
  private lexDropValue(): boolean {
    const end = /[\s,;}]/.exec(this.pending);
    if (!end) {
      if (this.pending.length === 0) {
        return false;
      }
      this.pending = "";
      return true;
    }
    this.pending = this.pending.slice(end.index);
    this.mode = "normal";
    return true;
  }

  /**
   * The rest of a quoted value that was given up on is arriving: it is
   * dropped.
   *
   * A space inside the quotes does not end the value, so the dropping goes
   * on until the closing quote.
   */
  private lexDropQuotedValue(): boolean {
    const end = this.closingQuote(this.pending);
    if (end < 0) {
      if (this.pending.length === 0) {
        return false;
      }
      if (this.pending.includes("\n")) {
        // The quote is never closed before the line ends, so the value falls
        // back to the bare one — and the text after the line is ordinary
        // text again.
        this.mode = "drop-value";
        return true;
      }
      this.pending = "";
      return true;
    }
    this.pending = this.pending.slice(end + 1);
    this.mode = "normal";
    return true;
  }

  /** The body of a private key block is arriving: it is dropped. */
  private lexKey(): boolean {
    const text = this.pending;
    const end = new RegExp(PRIVATE_KEY_END).exec(text);
    if (!end) {
      // The block is still open: its body is dropped, and only enough is
      // kept to recognise an END marker that arrives in two pieces.
      this.pending = text.slice(-64);
      return false;
    }
    // The block ends here: the marker is part of the block, so it is
    // dropped with it.
    this.pending = text.slice(end.index + end[0].length);
    this.mode = "normal";
    return true;
  }

  /**
   * The start of the run of name characters at the tail of the text.
   *
   * A trailing quote is held with it: the quote can close a name whose
   * opening quote and name arrived earlier, and a name that is split cannot
   * be recognised.
   *
   * The start is remembered rather than found again: the text only grows at
   * the end, so the run does not move until the text in front of it is
   * released — and a run that grows without an end would otherwise be
   * scanned again for every piece.
   */
  private runStart(): number {
    const last = this.pending[this.pending.length - 1];
    if (last === undefined) {
      return -1;
    }

    let index = this.pending.length;
    let quote = false;
    if (last === '"' || last === "'") {
      quote = true;
      index -= 1;
    } else if (!NAME_CHARACTER.test(last)) {
      // The run ended here.
      this.runStartCache = -1;
      return -1;
    }

    let start = this.runStartCache;
    if (start < 0 || start > index) {
      start = index;
      while (start > 0 && NAME_CHARACTER.test(this.pending[start - 1])) {
        start -= 1;
      }
      this.runStartCache = start;
    }
    if (start === index) {
      // A quote with no name in front of it yet: the name may still arrive,
      // so the quote is held.
      return quote ? index : -1;
    }
    // The quote is held with the run: the quote can close a name, and the
    // quote that opens one is part of it. A quote in front of the run is
    // held with it as well, because it may open a name that a quote later
    // closes — the name is only a name between the two quotes.
    const opening =
      start > 0 && QUOTE_CHARACTER.test(this.pending[start - 1]) ? start - 1 : start;
    return quote ? Math.max(0, start - 1) : opening;
  }

  /**
   * Release text that is not part of an assignment: it is masked with the
   * token shapes alone.
   */
  private releaseTokens(text: string): void {
    if (!text) {
      return;
    }
    this.emitted = `${this.emitted}${this.redactEnabled ? maskTokens(text) : text}`.slice(
      -REDACTED_PREVIEW_LIMIT
    );
  }

  /** Release text that is already masked. */
  private release(text: string): void {
    if (!text) {
      return;
    }
    this.emitted = `${this.emitted}${text}`.slice(-REDACTED_PREVIEW_LIMIT);
  }

  private preview(): string {
    // While a key block is open, or the value of an assignment is arriving,
    // the held text is a secret: it is not shown at all.
    const held =
      this.mode === "secret-value" || this.mode === "secret-quoted-value"
        ? // The value is a secret and is not shown, but the preview says it
          // is masked, the way the whole-text redaction says it.
          this.pending.length > 0
          ? REDACTION_PLACEHOLDER +
            (this.mode === "secret-value" ? closingOrdinaryQuote(this.emitted, this.pending) : "")
          : ""
        : this.mode === "key"
          ? ""
          : this.redactEnabled
          ? // A run that is a token is shown as the placeholder: masking
            // only the tail of it would leave the tail of a long token in
            // the preview.
            isWholeTokenRun(this.pending)
            ? REDACTION_PLACEHOLDER
            : // The held text is masked with the token shapes. A token
                // inside it needs the text in front of it, so all of the held
                // text is masked — but with the token shapes alone, because
                // the whole redaction over the whole of it would cost more
                // with every piece of output.
                this.redactEnabled ? maskTokens(this.pending) : this.pending
          : this.pending;
    return `${this.emitted}${held}`.slice(-REDACTED_PREVIEW_LIMIT).trim();
  }
}
