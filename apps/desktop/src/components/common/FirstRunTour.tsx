// First-run shortcut hints dismiss on the first intentional route change.
import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { formatPrimaryShortcut } from "../../lib/shortcuts";
import { useAppStore } from "../../store/app-store";

const MODAL_SELECTOR = '[aria-modal="true"]';

export function FirstRunTour() {
  const sawTour = useAppStore((state) => state.sawFirstRunTour);
  const markSeen = useAppStore((state) => state.markFirstRunTourSeen);
  const openCheatsheet = useAppStore((state) => state.openCheatsheet);
  const openPalette = useAppStore((state) => state.openCommandPalette);
  const location = useLocation();
  const previousPathRef = useRef(location.pathname);
  // #689: the hint floats above the page, so it would cover a modal's own
  // controls. Step aside while a modal is open and come back after it
  // closes. The observer keeps this independent of which component opened
  // the modal.
  const [modalOpen, setModalOpen] = useState(() =>
    typeof document === "undefined" ? false : Boolean(document.querySelector(MODAL_SELECTOR))
  );

  useEffect(() => {
    // Once the tour is gone nothing needs this, and it would otherwise run for
    // every line a terminal draws on the page.
    if (sawTour || typeof document === "undefined") {
      return;
    }
    const update = () => {
      setModalOpen((current) => {
        const next = Boolean(document.querySelector(MODAL_SELECTOR));
        return next === current ? current : next;
      });
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.body, {
      attributeFilter: ["aria-modal"],
      attributes: true,
      childList: true,
      subtree: true,
    });
    return () => observer.disconnect();
  }, [sawTour]);

  useEffect(() => {
    const previousPath = previousPathRef.current;
    if (previousPath === location.pathname) {
      return;
    }
    previousPathRef.current = location.pathname;

    // Skip the startup redirect from "/" to the hosts or the first terminal;
    // every other first change is the user navigating, which dismisses the tour.
    if (previousPath === "/" && (location.pathname === "/hosts" || location.pathname === "/sessions")) {
      return;
    }

    markSeen();
  }, [location.pathname, markSeen]);

  if (sawTour || modalOpen) {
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
