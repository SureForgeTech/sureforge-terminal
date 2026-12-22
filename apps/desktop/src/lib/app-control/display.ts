// #765: injective display escaping for untrusted app-control values.
//
// The confirmation dialog and the notice banner show caller-supplied values
// inside clearly delimited monospace blocks, never as part of Terminal's own
// sentences. Bidi overrides and homoglyphs can still make two different
// requests look identical to a person, so every character outside printable
// ASCII is shown as `\u{XXXX}` and a literal backslash is doubled. The mapping
// is injective: no two different inputs have the same display string.

/**
 * Escape an untrusted value for display.
 *
 * Printable ASCII (`0x20`–`0x7E`) is shown as itself except `\`, which becomes
 * `\\`. Every other code point — including DEL, non-ASCII text and lone
 * surrogates — becomes `\u{XXXX}` with uppercase hex padded to at least four
 * digits.
 */
export function escapeForDisplay(value: string): string {
  let escaped = "";
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) {
      continue;
    }
    if (character === "\\") {
      escaped += "\\\\";
    } else if (codePoint >= 0x20 && codePoint <= 0x7e) {
      escaped += character;
    } else {
      escaped += `\\u{${codePoint.toString(16).toUpperCase().padStart(4, "0")}}`;
    }
  }
  return escaped;
}
