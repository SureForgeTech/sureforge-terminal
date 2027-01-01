/**
 * The host a local port forward binds to, and whether that bind reaches
 * beyond this machine.
 *
 * The backend decides this (apps/desktop/server/backend-forwards.mjs) and
 * reports it back on the forward record; the panel uses the same rule to warn
 * while the user is still typing, before the forward exists. An empty bind
 * host means "loopback", the way `ssh -L` reads it — it does not mean "every
 * interface".
 */
export interface LocalBindHost {
  host: string;
  exposedToNetwork: boolean;
}

/** The host an empty bind host falls back to. */
export const DEFAULT_LOCAL_BIND_HOST = "127.0.0.1";

function isLoopbackBindHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized === "::1") {
    return true;
  }
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized);
}

export function describeLocalBindHost(localHost: string): LocalBindHost {
  const requested = localHost.trim();
  if (!requested) {
    return { host: DEFAULT_LOCAL_BIND_HOST, exposedToNetwork: false };
  }
  return { host: requested, exposedToNetwork: !isLoopbackBindHost(requested) };
}
