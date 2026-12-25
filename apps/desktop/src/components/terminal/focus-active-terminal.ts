/** Puts the keyboard in the terminal that is on screen. */
export function focusActiveTerminal() {
  document
    .querySelector<HTMLElement>("[data-active-terminal] .xterm-helper-textarea")
    ?.focus({ preventScroll: true });
}

/**
 * Whether a newly shown terminal may take the keyboard. It may not take it from
 * a field, the tab strip (arrow keys move along it), a panel the user is in, or
 * the buttons of its own pane: reaching one of those is what made it active.
 */
export function keyboardIsFree() {
  const focused = document.activeElement;
  if (!focused || focused === document.body || focused.matches(".xterm-helper-textarea")) {
    return true;
  }
  // The browser moves focus off an element that was just hidden only later.
  if (focused.getClientRects().length === 0) return true;
  return (
    focused.matches('button:not([role="tab"]), a[href]') && !focused.closest("[data-active-terminal]")
  );
}
