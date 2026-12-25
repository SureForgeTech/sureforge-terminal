/** Puts the keyboard in the terminal that is on screen. */
export function focusActiveTerminal() {
  document
    .querySelector<HTMLElement>("[data-active-terminal] .xterm-helper-textarea")
    ?.focus({ preventScroll: true });
}

/**
 * Whether a newly shown terminal may take the keyboard. It may not take it from
 * a field, the tab strip (arrow keys move along it) or a panel the user is in.
 */
export function keyboardIsFree() {
  const focused = document.activeElement;
  return (
    !focused ||
    focused === document.body ||
    focused.matches('.xterm-helper-textarea, button:not([role="tab"]), a[href]')
  );
}
