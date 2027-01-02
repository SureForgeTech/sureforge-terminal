// Subscribe to pane state changes and fire a native notification
// when a session transitions from "connected" → "disconnected" or
// "error". T17 (audit fix: the fireNotification helper shipped in
// Round 6 was never wired).
//
// Heuristics to avoid notification spam:
//   - Only fire on a real transition (not on initial mount).
//   - Skip if document.hasFocus() AND the disconnected pane is the
//     active pane (the user is watching it; they can see the state
//     change in the terminal).
//   - Respect the user's notificationsEnabled toggle (the fireNotification
//     helper short-circuits internally too, but checking here saves
//     us from tracking state if the user has it off).
//   - One notice per failure streak: a pane that never reached "connected"
//     still gets told about its first failed attempt (nothing else reports
//     it in a background tab), but the retries that follow stay quiet.
//
// We track previous pane state in a ref-mirror map so the effect can
// detect transitions without re-subscribing each render.

import { useEffect, useRef } from "react";
import { fireNotification } from "../lib/notifications";
import { useAppStore } from "../store/app-store";
import { useSessionsStore } from "../store/sessions-store";
import type { SessionConnectionState } from "../types/session";

export function useDisconnectNotifications() {
  const notificationsEnabled = useAppStore((state) => state.notificationsEnabled);
  const panes = useSessionsStore((state) => state.panes);
  const tabs = useSessionsStore((state) => state.tabs);
  const activeTabId = useSessionsStore((state) => state.activeTabId);
  const previousState = useRef<Map<string, SessionConnectionState>>(new Map());
  // Panes already noticed as failed in the current streak: from the first
  // notice until the pane reaches "connected" again. Without it the
  // auto-reconnect loop's connecting -> error cycles would each notify.
  const notifiedStreak = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!notificationsEnabled) {
      // Reset our shadow map so the next time the user opts in we
      // don't fire on "transitions" that happened while we weren't
      // watching.
      previousState.current.clear();
      notifiedStreak.current.clear();
      return;
    }

    const next = new Map<string, SessionConnectionState>();
    for (const [paneId, pane] of Object.entries(panes)) {
      next.set(paneId, pane.connectionState);
      const prior = previousState.current.get(paneId);
      if (prior === undefined) {
        continue; // first time we've seen this pane
      }
      if (pane.connectionState === "connected") {
        // The streak ends here: the next failure is a new drop.
        notifiedStreak.current.delete(paneId);
        continue;
      }
      const failed =
        pane.connectionState === "disconnected" || pane.connectionState === "error";
      if (!failed) {
        continue;
      }
      // Only a pane that was actually connected counts as a drop. The
      // auto-reconnect loop cycles a pane through connecting → error up to
      // MAX_RECONNECT_ATTEMPTS times after a single drop, and each of those
      // transitions would otherwise fire its own notification.
      const dropped = prior === "connected";
      // A pane whose first attempt never reached "connected" is a failure the
      // user has not been told about yet: in a background tab no status line
      // shows it. One notice covers the whole attempt streak, so the retries
      // that follow stay quiet the same way a reconnect cycle does.
      const firstAttempt =
        prior === "connecting" && !notifiedStreak.current.has(paneId);
      if (!dropped && !firstAttempt) {
        continue;
      }
      // Skip if the disconnected pane is the active one AND the
      // window is focused — the user is already looking at it.
      const owningTab = tabs.find((tab) => tab.paneIds.includes(paneId));
      const isActive =
        owningTab !== undefined &&
        owningTab.id === activeTabId &&
        owningTab.activePaneId === paneId;
      if (isActive && typeof document !== "undefined" && document.hasFocus()) {
        continue;
      }
      notifiedStreak.current.add(paneId);
      void fireNotification({
        kind: "session-disconnected",
        title: "Session disconnected",
        body: pane.title || "An SSH session ended.",
      });
    }
    // Panes that are gone must not keep their streak flag: a later pane with
    // the same id would inherit it and start mute.
    for (const paneId of [...notifiedStreak.current]) {
      if (!next.has(paneId)) {
        notifiedStreak.current.delete(paneId);
      }
    }
    previousState.current = next;
  }, [activeTabId, notificationsEnabled, panes, tabs]);
}
