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

/**
 * Whether a bind host names this machine only.
 *
 * `localhost` and the whole 127.0.0.0/8 range are loopback, `::1` is the IPv6
 * loopback, and the older spellings of a loopback address are loopback too:
 * the resolver accepts `127.1`, `2130706433` and `0177.0.0.1` for
 * 127.0.0.1, `::ffff:127.0.0.1` for the IPv4 loopback in IPv6 dress and
 * `0:0:0:0:0:0:0:1` for `::1`. A bind on one of those reaches nobody
 * beyond this machine, so reporting it as an exposure would warn about a
 * bind that is not open.
 *
 * Everything else — a wildcard, a LAN address, another machine's name —
 * publishes the forward to whoever can route to it.
 */
export function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === "localhost") {
    return true;
  }
  const octets = numericIpv4Octets(normalized);
  if (octets) {
    return octets[0] === 127;
  }
  const ipv6 = canonicalIpv6(normalized);
  if (!ipv6) {
    return false;
  }
  if (ipv6 === "::1") {
    return true;
  }
  // ::ffff:127.x.x.x — the IPv4 loopback in IPv6 dress.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ipv6);
  return mapped !== null && (Number.parseInt(mapped[1], 16) >>> 8) === 127;
}

/**
 * The octets a numeric IPv4 host names, or null when it names no address.
 *
 * The resolver reads the older inet_aton spellings — `127.1`,
 * `2130706433`, `0177.0.0.1` — so the rule reads them too: the first part
 * is a byte, the last one takes the bytes that are left.
 */
function numericIpv4Octets(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) {
    return null;
  }
  const values: number[] = [];
  for (const part of parts) {
    const value = numericIpv4Part(part);
    if (value === null) {
      return null;
    }
    values.push(value);
  }
  const last = values[values.length - 1] as number;
  const lastBytes = 5 - values.length;
  if (last > 2 ** (lastBytes * 8) - 1) {
    return null;
  }
  const octets: number[] = [];
  for (const value of values.slice(0, -1)) {
    if (value > 255) {
      return null;
    }
    octets.push(value);
  }
  for (let shift = (lastBytes - 1) * 8; shift >= 0; shift -= 8) {
    octets.push(Math.floor(last / 2 ** shift) & 255);
  }
  return octets;
}

/**
 * One part of a numeric IPv4 host: hex, octal or decimal.
 */
function numericIpv4Part(part: string): number | null {
  if (/^0x[0-9a-f]+$/.test(part)) {
    return Number.parseInt(part.slice(2), 16);
  }
  if (/^0[0-7]+$/.test(part)) {
    return Number.parseInt(part.slice(1), 8);
  }
  if (/^\d+$/.test(part)) {
    return Number(part);
  }
  return null;
}

/**
 * The canonical spelling of an IPv6 literal, or null when the host is not
 * one.
 *
 * The URL parser is used because it is the one spelling rule both sides of
 * this decision agree on — the Node backend and the browser client — and it
 * rewrites `0:0:0:0:0:0:0:1` as `::1` and `::ffff:127.0.0.1` as
 * `::ffff:7f00:1`.
 */
function canonicalIpv6(host: string): string | null {
  const literal = host.startsWith("[") && host.endsWith("]") ? host : `[${host}]`;
  try {
    const { hostname } = new URL(`http://${literal}/`);
    return hostname.slice(1, -1);
  } catch {
    return null;
  }
}

export function describeLocalBindHost(localHost: string): LocalBindHost {
  const requested = localHost.trim();
  if (!requested) {
    return { host: DEFAULT_LOCAL_BIND_HOST, exposedToNetwork: false };
  }
  // The brackets around an IPv6 literal are a URL convention, not a name the
  // resolver knows, so they come off before the host is used.
  const host = requested.replace(/^\[(.*)\]$/, "$1");
  return { host, exposedToNetwork: !isLoopbackBindHost(host) };
}
