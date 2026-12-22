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
  // repeated the trust prompt or sign-in. The record clears when the selection
  // goes away, so a later navigation to the same host is honored again.
  //
  // `token` identifies this attempt, and only the attempt that still owns the
  // selection reports its failure: clearing and re-selecting the host while
  // the first launch is in flight leaves two attempts observing one shared
  // result, which would otherwise warn twice for a single failure.
  const attemptRef = useRef<{ hostId: string; token: symbol } | null>(null);

  useEffect(() => {
    if (!launchHost) {
      attemptRef.current = null;
      return;
    }

    const existingTab = tabs.find((tab) => tab.hostId === launchHost.id);
    if (existingTab) {
      selectTab(existingTab.id);
      return;
    }

    if (attemptRef.current?.hostId === launchHost.id) {
      return;
    }
    const attempt = { hostId: launchHost.id, token: Symbol(launchHost.id) };
    attemptRef.current = attempt;

    // No cancellation flag: an unrelated tab change must not silence this
    // warning, and the token above is what deduplicates it instead.
    void launchHostSession(launchHost).then((result) => {
      if (!result.ok && result.errorMessage && attemptRef.current?.token === attempt.token) {
        console.warn(`[sessions] ${result.errorMessage}`);
      }
    });
  }, [launchHost, selectTab, tabs]);
}
