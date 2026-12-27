import { useEffect, useRef } from "react";
import { restorePaletteOpener } from "../lib/palette-focus";
import { useAppStore } from "../store/app-store";

/**
 * #726: gives the keyboard back to where the command palette took it from.
 *
 * The palette closes in two ways. A choice — a row that opens a host, a
 * section, a session — closes it and the new place takes the keyboard. A
 * dismissal — Escape, or a click outside — closes it without choosing
 * anything, and the keyboard belongs to whoever had it before: the terminal
 * pane that was being typed into, or whatever else the palette was opened
 * from.
 *
 * The restore waits for the palette to be gone, so the keyboard it holds is
 * free, and it leaves the keyboard alone when something else has taken it in
 * the meantime — a terminal that comes back to the front takes it, and the
 * palette must not take it away again.
 */
export function useCommandPaletteFocus() {
  const commandPaletteOpen = useAppStore((state) => state.commandPaletteOpen);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (wasOpen.current && !commandPaletteOpen) {
      restorePaletteOpener();
    }
    wasOpen.current = commandPaletteOpen;
  }, [commandPaletteOpen]);
}
