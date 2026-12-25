// Shared connect-flow helper. Replaces the three near-identical
// markConnected + openSession + navigate call sites in HostsPage,
// AppShell, and Sidebar. Wedges the inline first-connect fingerprint
// prompt (P2-FP) into the path so the user resolves trust BEFORE the
// session tab is added — no orphaned cyan tabs when the user rejects.
//
// See docs/parity-and-hardening-plan.md P2-FP.

import { useSyncExternalStore } from "react";
import { isDemoModeEnabled } from "../store/app-store";
import { useSessionsStore } from "../store/sessions-store";
import {
  reportConnectError,
  useConnectErrorStore,
  type ConnectErrorAction,
  type ConnectErrorTone,
} from "../store/connect-error-store";
import { useIdentitiesStore } from "../store/identities-store";
import { hostSupportsCredentialPrompt, type HostRecord } from "../types/host";
import { ensureTrustedHostKey } from "./ensure-trusted-host-key";
import { resolveIdentityForHost } from "./host-identity-resolver";

interface LaunchHostSessionResult {
  ok: boolean;
  /** When ok=true, the new (or reused) session tab id. */
  tabId?: string;
  /** When ok=false, a short reason for the failure. */
  reason?:
    | "user-rejected-fingerprint"
    | "scan-failed"
    | "scan-empty"
    | "trust-scan-threw"
    | "user-non-interactive"
    | "missing-credentials";
  /** Human-readable error suitable for surfacing to the user. */
  errorMessage?: string;
}

// M07 / #89: per-host mutex. Double-tapping Open used to kick off two
// parallel trust-key scans + two trust prompts, each of which could
// write a duplicate entry to the known-hosts store. The mutex
// dedupes by host id — concurrent calls join the first-in-flight call's
// Promise (a fresh-tab request that would be dropped by it waits for that
// launch instead, then runs its own), and the map entry is cleared in finally
// so the next legitimate connect attempt isn't blocked.
const inFlight = new Map<string, { promise: Promise<LaunchHostSessionResult>; newTab: boolean }>();

// UX-3: pending-state subscription. The mutex already prevents duplicate
// launches; this lets every connect affordance (host card, list row,
// sidebar) disable itself and show "Connecting…" while the launch is in
// flight, instead of silently accepting repeat clicks.
const pendingListeners = new Set<() => void>();

function notifyPendingChanged() {
  for (const listener of pendingListeners) {
    listener();
  }
}

function subscribePending(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
}

export function isHostLaunchPending(hostId: string): boolean {
  return inFlight.has(hostId);
}

export function useHostLaunchPending(hostId: string): boolean {
  return useSyncExternalStore(subscribePending, () => isHostLaunchPending(hostId));
}

interface LaunchHostSessionOptions {
  /**
   * Called after the host key is trusted and before the session opens.
   * Quick connect uses this to save a draft host only once the trust step
   * has succeeded, and returns the record the session should open.
   */
  persistHost?: (host: HostRecord) => HostRecord | Promise<HostRecord>;
  /** Open a fresh tab for the host instead of reusing or selecting its tab. */
  newTab?: boolean;
}

export async function launchHostSession(
  host: HostRecord,
  options?: LaunchHostSessionOptions
): Promise<LaunchHostSessionResult> {
  const existing = inFlight.get(host.id);
  if (existing) {
    // Quick connect Connect followed by New while the trust scan is pending:
    // joining the in-flight launch would silently drop `newTab`, because that
    // launch reuses the host's tab. Wait for the shared launch to settle, then
    // honor the fresh-tab request — after a successful launch the host key is
    // already trusted, so the second scan cannot prompt again. A failed shared
    // launch already reported its error and opened no session, so its result
    // stands. A caller bringing `persistHost` (the draft quick-connect flow)
    // keeps the join semantics: that host is saved exactly once by the
    // in-flight launch, and re-running it would persist twice.
    if (options?.newTab && !options.persistHost && !existing.newTab) {
      return existing.promise.then((result) =>
        result.ok ? launchHostSession(host, { ...options, newTab: true }) : result
      );
    }
    return existing.promise;
  }
  const promise = launchHostSessionInner(host, options).finally(() => {
    inFlight.delete(host.id);
    notifyPendingChanged();
  });
  inFlight.set(host.id, { promise, newTab: options?.newTab === true });
  notifyPendingChanged();
  return promise;
}

/**
 * Publish a connect failure to the app shell.
 *
 * Every connect entry point — the hosts page, quick-connect, the sidebar's
 * local terminal button and pinned list, the command palette, and the first-run welcome
 * panel — funnels through `launchHostSession`, so reporting here is what
 * guarantees a failure reaches the screen no matter where it was raised.
 * The call sites still log to the console for debugging; they no longer have
 * to duplicate the user-facing message.
 */
function reportFailure(
  message: string,
  tone: ConnectErrorTone = "error",
  action: ConnectErrorAction | null = null
) {
  // `reportConnectError` is the store's reporting entry point: it ignores an
  // empty message, so a blank banner can never be published.
  reportConnectError(message, tone, action);
}

/**
 * The action for a failure the user can only fix on the host.
 *
 * The hosts page opens a host's editor with `?edit=<id>`, so the banner can
 * take the user straight to the thing that has to change.
 */
function openHostAction(host: HostRecord): ConnectErrorAction {
  return { label: "Open host", href: `/hosts?edit=${encodeURIComponent(host.id)}` };
}

async function launchHostSessionInner(
  host: HostRecord,
  options?: LaunchHostSessionOptions
): Promise<LaunchHostSessionResult> {
  // A draft host passed with persistHost is not in the inventory until the
  // trust step succeeds, so an "Open host" edit link for it would point at
  // an unsaved id and open nothing.
  const hostAction = options?.persistHost ? null : openHostAction(host);

  if (!isDemoModeEnabled() && hostSupportsCredentialPrompt(host.protocol)) {
    const identity = resolveIdentityForHost(
      host,
      useIdentitiesStore.getState().identities
    );
    const authMethod = identity?.authMethod ?? host.authMethod;
    if (authMethod === "none") {
      const message = `Choose a password or private key for ${host.label} before connecting.`;
      reportFailure(message, "error", hostAction);
      return { ok: false, reason: "missing-credentials", errorMessage: message };
    }
  }

  let trustResult: Awaited<ReturnType<typeof ensureTrustedHostKey>>;
  try {
    trustResult = await ensureTrustedHostKey(host);
  } catch (error) {
    // A throwing trust scan is still a connect failure. None of the call
    // sites have a try/catch, so without this it surfaced as an unhandled
    // rejection with nothing on screen. The detail stays in the console —
    // it can carry internals that do not belong in the UI.
    // The label is passed as its own argument, not interpolated into the
    // message: a host label is user-controlled and a format specifier in it
    // would forge the log line.
    console.warn("[connect] trust scan failed for host:", host.label, error);
    const message = `Could not reach ${host.hostname}:${host.port}. Check that the host is reachable and try again.`;
    reportFailure(message);
    return { ok: false, reason: "trust-scan-threw", errorMessage: message };
  }

  if (!trustResult.ok) {
    if (trustResult.reason === "user-rejected") {
      // The user chose to reject the key. That is not an error, so it is
      // reported as a warning rather than an error banner.
      const message = `Connection cancelled — host key for ${host.label} was not trusted.`;
      reportFailure(message, "warning");
      return { ok: false, reason: "user-rejected-fingerprint", errorMessage: message };
    }
    if (trustResult.reason === "scan-failed") {
      const message = `Could not scan ${host.hostname}:${host.port}. Check that the host is reachable and try again.`;
      reportFailure(message, "error", hostAction);
      return { ok: false, reason: "scan-failed", errorMessage: message };
    }
    if (trustResult.reason === "scan-empty") {
      const message = `${host.hostname}:${host.port} returned no host keys to trust.`;
      reportFailure(message, "error", hostAction);
      return { ok: false, reason: "scan-empty", errorMessage: message };
    }
    if (trustResult.reason === "user-non-interactive") {
      const message = `Could not prompt for the host key of ${host.label}. Open the host from the Hosts page to approve it.`;
      reportFailure(message, "error", hostAction);
      return { ok: false, reason: "user-non-interactive", errorMessage: message };
    }
    // Other reasons (policy-allows-unknown, etc.) shouldn't surface as
    // ok=false here because ensureTrustedHostKey returns ok=true for them.
    // Defensive fall-through.
    const message = `Connection cancelled.`;
    reportFailure(message, "warning");
    return { ok: false, reason: "user-non-interactive", errorMessage: message };
  }

  // A successful launch clears any previous failure so a stale banner
  // never outlives the problem it described. "Recently connected" is not
  // stamped here: the session pane marks the host connected only after the
  // live transport (or explicit demo transport) reports connected.
  useConnectErrorStore.getState().clearConnectError();

  const sessionHost = options?.persistHost ? await options.persistHost(host) : host;
  const sessions = useSessionsStore.getState();
  const tabId = options?.newTab
    ? sessions.duplicateSession(sessionHost, sessionHost.label)
    : sessions.openSession(sessionHost);
  return { ok: true, tabId };
}
