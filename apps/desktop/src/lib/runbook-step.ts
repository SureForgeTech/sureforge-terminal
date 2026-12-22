import type { KeyboardEvent, MouseEvent } from "react";
import type { SessionTab } from "../types/session";

/** Names the session, and the pane when there are several, that a step goes to. */
export function describeStepTarget(tab: Pick<SessionTab, "title" | "paneIds">, paneId: string) {
  return tab.paneIds.length > 1
    ? `${tab.title} · pane ${tab.paneIds.indexOf(paneId) + 1}`
    : tab.title;
}

// After a step is sent the same button already stands for the next one, so a
// held Enter or a double-click would send several. One press sends one step.
export function ignoreHeldKey(event: KeyboardEvent) {
  if (event.repeat && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
  }
}

export function isFollowUpClick(event: MouseEvent) {
  return event.detail > 1;
}
