/**
 * #726: where the keyboard was when the command palette opened.
 *
 * The palette takes the keyboard for its search field. When it closes without
 * a choice — Escape, or a click outside — the keyboard goes back where it came
 * from, so the keys typed next reach the terminal again instead of vanishing.
 *
 * The opener is remembered as the element itself, not as a pane id: a split
 * tab can hold several terminals, and only the one that had the keyboard
 * should get it back. An opener that is gone by then — the pane closed while
 * the palette was open — is skipped rather than restored.
 */
let opener: HTMLElement | null = null;

/** Remembers the element that has the keyboard right now. */
export function rememberPaletteOpener(): void {
  if (typeof document === "undefined") {
    opener = null;
    return;
  }
  const active = document.activeElement;
  opener = active instanceof HTMLElement && active !== document.body ? active : null;
}

/** Forgets the opener, for a palette that closed because of a choice. */
export function forgetPaletteOpener(): void {
  opener = null;
}

/**
 * Gives the keyboard back to the element the palette was opened from.
 *
 * Only while the keyboard is still free: the palette's own field had it, and
 * the browser puts the focus on the body when that field leaves. When
 * something else has taken the keyboard in the meantime — a terminal that
 * comes back to the front, a field that took the focus — that wins, and the
 * keyboard is not taken away from it again.
 */
export function restorePaletteOpener(): void {
  const target = opener;
  opener = null;
  if (!target?.isConnected) {
    return;
  }
  if (typeof document !== "undefined" && document.activeElement !== document.body) {
    return;
  }
  target.focus({ preventScroll: true });
}
