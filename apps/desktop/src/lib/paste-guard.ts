// #755: decide whether a paste could run by itself before it reaches a
// session. Copied text is the usual way a command from a web page does
// something the person did not read, and a terminal acts on it:
//
// - control characters (an escape, a carriage return, a BEL) can steer the
//   program in the tab, not just be typed into it;
// - a line break runs the line at once unless the program turned on
//   bracketed paste, which holds the text until Enter;
// - with broadcast on, the same text reaches every session taking part.
//
// The rule is deliberately small: it judges the shape of the text, never
// whether a command is dangerous. The guard lives here, away from React, so
// every branch is unit-testable and every paste route shares one answer.

export type PasteRiskReason =
  | "control-characters"
  | "line-break-without-bracketed-paste"
  | "line-break-broadcast";

export interface PasteGuardInput {
  text: string;
  /** Whether the program in the tab turned on bracketed paste mode. */
  bracketedPasteActive: boolean;
  /** Whether the terminal broadcast is on for this pane. */
  broadcastEnabled: boolean;
  /** The user's "Ask before a paste that could run by itself" setting. */
  askEnabled: boolean;
}

export interface PasteGuardDecision {
  needsConfirmation: boolean;
  reasons: PasteRiskReason[];
}

/** A paste the guard is holding until the user confirms it. */
export interface PendingPaste {
  text: string;
  reasons: PasteRiskReason[];
}

/** Tab and line breaks are ordinary terminal input; everything else control is not. */
const ORDINARY_CONTROL_CHARACTERS = new Set(["\t", "\n", "\r"]);

export function isOrdinaryControlCharacter(character: string): boolean {
  return ORDINARY_CONTROL_CHARACTERS.has(character);
}

function isControlCharacter(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code < 0x20 || code === 0x7f;
}

/** The first control character a terminal would act on, if any. */
export function findRiskyControlCharacter(text: string): string | undefined {
  for (const character of text) {
    if (isControlCharacter(character) && !isOrdinaryControlCharacter(character)) {
      return character;
    }
  }
  return undefined;
}

export function hasLineBreak(text: string): boolean {
  return /[\r\n]/.test(text);
}

export function decidePaste({
  text,
  bracketedPasteActive,
  broadcastEnabled,
  askEnabled,
}: PasteGuardInput): PasteGuardDecision {
  if (!askEnabled || !text) {
    return { needsConfirmation: false, reasons: [] };
  }

  const reasons: PasteRiskReason[] = [];
  if (findRiskyControlCharacter(text)) {
    reasons.push("control-characters");
  }
  if (hasLineBreak(text)) {
    if (!bracketedPasteActive) {
      reasons.push("line-break-without-bracketed-paste");
    }
    if (broadcastEnabled) {
      reasons.push("line-break-broadcast");
    }
  }

  return { needsConfirmation: reasons.length > 0, reasons };
}

/** Lines as a person counts them: a trailing break is still a line. */
export function countPasteLines(text: string): number {
  if (!text) {
    return 0;
  }
  return text.split(/\r\n|\r|\n/).length;
}

/** Characters as a person sees them, not UTF-16 code units. */
export function countPasteCharacters(text: string): number {
  return Array.from(text).length;
}

/** Long pastes are shown in full up to this many characters. */
export const PASTE_PREVIEW_LIMIT = 4_000;

/**
 * Make control characters visible for the preview: ESC becomes ␛, BEL ␇,
 * DEL ␡, and so on. Tabs and line breaks are kept as they are so the text
 * still reads like what will be sent.
 */
export function renderPastePreview(text: string): { preview: string; truncated: boolean } {
  const characters = Array.from(text);
  const shown = characters.slice(0, PASTE_PREVIEW_LIMIT);
  const preview = shown
    .map((character) => {
      if (!isControlCharacter(character) || isOrdinaryControlCharacter(character)) {
        return character;
      }
      const code = character.codePointAt(0) ?? 0;
      // Control Pictures: U+2400 for C0 controls, U+2421 for DEL.
      return String.fromCodePoint(code === 0x7f ? 0x2421 : 0x2400 + code);
    })
    .join("");
  return { preview, truncated: characters.length > shown.length };
}
