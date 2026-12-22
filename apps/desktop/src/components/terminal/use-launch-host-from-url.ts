import { useEffect, useRef } from "react";
import { launchHostSession } from "../../lib/launch-host-session";
import type { HostRecord } from "../../types/host";

interface LaunchTab {
  id: string;
  hostId?: string;
}

/**
 * Honors a launch-host selection (the `launchHost` prop): select the host's
 * session tab when one exists, otherwise start the shared launch flow so the
 * trust and sign-in check runs before the session opens.
 *
 * Extracted from TerminalWorkspace so the relaunch behavior can be regression
 * tested without mounting the whole workspace.
 */
export function useLaunchHostFromUrl(
  launchHost: HostRecord | undefined,
  tabs: ReadonlyArray<LaunchTab>,
  selectTab: (tabId: string) => void
): void {
  // One launch attempt per host selection. `tabs` is an effect dependency, so
  // the effect re-runs on every tab change; a host whose launch failed has no
  // tab, and without this guard each re-run started the launch again and
  // repeated the trust prompt or sign-in. The guard clears when the selection
  // goes away, so a later navigation to the same host is honored again.
  const attemptedHostId = useRef<string | null>(null);

  useEffect(() => {
    if (!launchHost) {
      attemptedHostId.current = null;
      return;
    }

    const existingTab = tabs.find((tab) => tab.hostId === launchHost.id);
    if (existingTab) {
      selectTab(existingTab.id);
      return;
    }

    if (attemptedHostId.current === launchHost.id) {
      return;
    }
    attemptedHostId.current = launchHost.id;

    // No cancellation flag: with one attempt per selection there is nothing
    // to supersede, and cancelling on a dependency change would silence this
    // failure warning the moment an unrelated tab changed the list.
    void launchHostSession(launchHost).then((result) => {
      if (!result.ok && result.errorMessage) {
        console.warn(`[sessions] ${result.errorMessage}`);
      }
    });
  }, [launchHost, selectTab, tabs]);
}
