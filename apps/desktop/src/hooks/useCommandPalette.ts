import { useEffect } from "react";
import { isPrimaryShortcut, isTerminalKeyboardTarget } from "../lib/shortcuts";
import { useAppStore } from "../store/app-store";

export function useCommandPalette() {
  const openCommandPalette = useAppStore((state) => state.openCommandPalette);
  const closeCommandPalette = useAppStore((state) => state.closeCommandPalette);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // #726: a terminal that has the keyboard keeps it. The palette would
      // take the focus away from what the person is typing in.
      if (isTerminalKeyboardTarget(event.target)) {
        return;
      }

      if (isPrimaryShortcut(event, "k")) {
        event.preventDefault();
        openCommandPalette();
        return;
      }

      if (event.key === "Escape") {
        closeCommandPalette();
      }
    };

    window.addEventListener("keydown", onKeyDown);

    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [closeCommandPalette, openCommandPalette]);
}
