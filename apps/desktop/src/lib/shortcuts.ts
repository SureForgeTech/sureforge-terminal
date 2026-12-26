export function isMacClient() {
  if (typeof navigator === "undefined") {
    return true;
  }

  return /Mac|iPhone|iPad/.test(navigator.platform);
}

export function isPrimaryShortcut(event: KeyboardEvent, key: string) {
  const usesMeta = isMacClient();
  const primaryKeyPressed = usesMeta ? event.metaKey : event.ctrlKey;

  return primaryKeyPressed && event.key.toLowerCase() === key.toLowerCase();
}

export function formatPrimaryShortcut(key: string) {
  return isMacClient() ? `⌘${key.toUpperCase()}` : `Ctrl+${key.toUpperCase()}`;
}

/**
 * Whether the keyboard is in a terminal. A terminal that has the keyboard
 * keeps it: an app shortcut must not take the focus away from what the
 * person is typing in (#726).
 */
export function isTerminalKeyboardTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) {
    return false;
  }

  return target.matches(".xterm-helper-textarea");
}
