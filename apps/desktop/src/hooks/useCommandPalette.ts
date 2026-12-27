import { useEffect } from "react";
import { isPrimaryShortcut } from "../lib/shortcuts";
import { useAppStore } from "../store/app-store";

export function useCommandPalette() {
  const openCommandPalette = useAppStore((state) => state.openCommandPalette);
  const dismissCommandPalette = useAppStore((state) => state.dismissCommandPalette);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isPrimaryShortcut(event, "k")) {
        event.preventDefault();
        openCommandPalette();
        return;
      }

      if (event.key === "Escape") {
        // #726: Escape dismisses the palette without choosing anything, so
        // the keyboard goes back to the terminal that had it. The store
        // ignores this while the palette is closed, so Escape keeps its
        // meaning everywhere else.
        dismissCommandPalette();
      }
    };

    window.addEventListener("keydown", onKeyDown);

    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [dismissCommandPalette, openCommandPalette]);
}
