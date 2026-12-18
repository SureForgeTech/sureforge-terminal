// First-run shortcut hints dismiss on the first intentional route change.
import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import { formatPrimaryShortcut } from "../../lib/shortcuts";
import { useAppStore } from "../../store/app-store";

export function FirstRunTour() {
  const sawTour = useAppStore((state) => state.sawFirstRunTour);
  const markSeen = useAppStore((state) => state.markFirstRunTourSeen);
  const openCheatsheet = useAppStore((state) => state.openCheatsheet);
  const openPalette = useAppStore((state) => state.openCommandPalette);
  const location = useLocation();
  const previousPathRef = useRef(location.pathname);

  useEffect(() => {
    const previousPath = previousPathRef.current;
    if (previousPath === location.pathname) {
      return;
    }
    previousPathRef.current = location.pathname;

    // Skip the "/" → "/hosts" startup redirect; every other first
    // change is the user navigating, which dismisses the tour.
    if (previousPath === "/" && location.pathname === "/hosts") {
      return;
    }

    markSeen();
  }, [location.pathname, markSeen]);

  if (sawTour) {
    return null;
  }

  return (
    <div role="status" aria-label="First-run tour" className="tw-shortcut-hint">
      <button type="button" onClick={() => { openCheatsheet(); markSeen(); }}>
        All keyboard shortcuts <kbd>?</kbd>
      </button>
      <button type="button" onClick={() => { openPalette(); markSeen(); }}>
        Jump anywhere <kbd>{formatPrimaryShortcut("k")}</kbd>
      </button>
      <button type="button" onClick={markSeen} aria-label="Dismiss first-run tour" className="ml-auto">
        Dismiss
      </button>
    </div>
  );
}
