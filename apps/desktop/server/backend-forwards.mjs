import { randomUUID } from "node:crypto";
import { connect as connectNet, createServer as createNetServer } from "node:net";

/**
 * A forward request the backend refused.
 *
 * Its message is fixed text about the request — which port is wrong — so the
 * user can see what to change. It is a typed error because `respondError`
 * rebuilds every other message as "Internal server error.", which is no help
 * to someone who mistyped a port number.
 */
export class InvalidForwardRequestError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "InvalidForwardRequestError";
    // 400 by default: the request itself was wrong, and a retry of the same
    // request would be refused the same way. A caller that has a different
    // reason passes its own status.
    this.statusCode = statusCode;
  }
}

/**
 * A forward that could not start because the local port is taken.
 *
 * Its message is fixed text: the user asked for a forward on a port that
 * something else is already listening on, and "Internal server error." does
 * not say that. The port itself is in the request the user made, so the
 * client can name it.
 */
export class ForwardPortInUseError extends Error {
  constructor(message, statusCode = 409) {
    super(message);
    this.name = "ForwardPortInUseError";
    // 409: the request is fine and the world is not — the port is in use —
    // and a retry of the same request would be refused the same way.
    this.statusCode = statusCode;
  }
}

/**
 * Whether a failure is a local port that is already in use.
 *
 * The code is Node's own, so the wording never has to be read.
 */
export function isAddressInUseError(error) {
   return error?.code === "EADDRINUSE";
 }

/**
 * The host a local forward binds to when the request does not name one.
 *
 * An empty bind host used to reach `server.listen(port, "")`, and Node binds
 * that on every interface: the forwarded service — often a database or an
 * admin port on the remote host — was published on the office and home LAN
 * with nothing in the UI to say so. An empty field means "loopback", the way
 * `ssh -L` reads it.
 */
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
export function isLoopbackBindHost(host) {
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
function numericIpv4Octets(host) {
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) {
    return null;
  }
  const values = [];
  for (const part of parts) {
    const value = numericIpv4Part(part);
    if (value === null) {
      return null;
    }
    values.push(value);
  }
  const last = values[values.length - 1];
  const lastBytes = 5 - values.length;
  if (last > 2 ** (lastBytes * 8) - 1) {
    return null;
  }
  const octets = [];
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
function numericIpv4Part(part) {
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
function canonicalIpv6(host) {
  const literal = host.startsWith("[") && host.endsWith("]") ? host : `[${host}]`;
  try {
    const { hostname } = new URL(`http://${literal}/`);
    return hostname.slice(1, -1);
  } catch {
    return null;
  }
}

/**
 * The host a local forward binds to, and whether that bind reaches beyond
 * this machine.
 *
 * A bind host that names a wider audience is honoured — the user asked for it
 * on purpose — but it is reported back as `exposedToNetwork`, so the caller
 * can say so where the user can see it instead of publishing a service in
 * silence.
 */
export function resolveLocalBindHost(localHost) {
  const requested = typeof localHost === "string" ? localHost.trim() : "";
  if (!requested) {
    return { host: DEFAULT_LOCAL_BIND_HOST, exposedToNetwork: false };
  }
  // The brackets around an IPv6 literal are a URL convention, not a name the
  // resolver knows: `server.listen(port, "[::1]")` looks up the literal text
  // and fails with a name that does not resolve, which reached the user as
  // "Internal server error." The brackets come off before the listener binds.
  const host = requested.replace(/^\[(.*)\]$/, "$1");
  return { host, exposedToNetwork: !isLoopbackBindHost(host) };
}

export function validateForwardPorts({ direction, localPort, remotePort }) {
  for (const [label, port, bind] of [
    ["Local", localPort, direction === "local"],
    ["Remote", remotePort, direction === "remote"],
  ]) {
    if (!Number.isInteger(port) || port < (bind ? 0 : 1) || port > 65535) {
      throw new InvalidForwardRequestError(
        `${label} ${bind ? "bind" : "destination"} port must be ${bind ? "0 (automatic) or " : ""}1-65535`
      );
    }
  }
}

export function createForwardOperations({ sessions, forwards }) {
  function serializeForward(forward) {
    return {
      id: forward.id,
      direction: forward.direction,
      sessionId: forward.sessionId,
      localHost: forward.localHost,
      localPort: forward.localPort,
      remoteHost: forward.remoteHost,
      remotePort: forward.remotePort,
      createdAt: forward.createdAt,
      // True when the local listener is published beyond this machine, so the
      // client can say so where the user can see it. A remote forward binds
      // on the server, not here, so it is never exposed this way.
      exposedToNetwork: forward.exposedToNetwork === true,
    };
  }

  async function closeLocalForward(forwardId) {
    const forward = forwards.get(forwardId);
    if (!forward) {
      return false;
    }

    try {
      if (forward.direction === "local") {
        for (const socket of forward.sockets) {
          socket.destroy();
        }
        await new Promise((resolve, reject) => {
          forward.server.close((error) => {
            if (error) {
              reject(error);
              return;
            }

            resolve();
          });
        });
      } else {
        const session = sessions.get(forward.sessionId);
        if (session) {
          await new Promise((resolve, reject) => {
            session.client.unforwardIn(forward.remoteHost, forward.remotePort, (error) => {
              if (error) {
                reject(error);
                return;
              }

              resolve();
            });
          });
        }
      }
    } finally {
      forwards.delete(forwardId);
    }
    return true;
  }

  async function closeForwardsForSession(sessionId) {
    const forwardIds = Array.from(forwards.values())
      .filter((forward) => forward.sessionId === sessionId)
      .map((forward) => forward.id);

    await Promise.all(
      forwardIds.map((forwardId) => closeLocalForward(forwardId).catch(() => false))
    );
  }

  async function createLocalForward({ localHost, localPort, remoteHost, remotePort, sessionId }) {
    validateForwardPorts({ direction: "local", localPort, remotePort });
    // An empty bind host used to bind every interface. It means "loopback",
    // and a bind that reaches further is reported so it can be shown.
    const { host: bindHost, exposedToNetwork } = resolveLocalBindHost(localHost);
    const session = sessions.get(sessionId);
    if (!session) {
      throw new InvalidForwardRequestError(
        "That session is no longer open, so the forward cannot be created.",
        404
      );
    }

    const sockets = new Set();
    const server = createNetServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      session.client.forwardOut(
        socket.remoteAddress ?? "127.0.0.1",
        socket.remotePort ?? 0,
        remoteHost,
        remotePort,
        (error, upstream) => {
          if (error) {
            socket.destroy(error);
            return;
          }

          if (socket.destroyed) {
            upstream.destroy();
            return;
          }
          socket.once("close", () => upstream.destroy());
          socket.pipe(upstream);
          upstream.pipe(socket);
          upstream.on("error", () => socket.destroy());
          socket.on("error", () => upstream.end());
        }
      );
    });

    await new Promise((resolve, reject) => {
      const onError = (error) => {
        // A port that is already in use is the one failure a user can act
        // on: they chose another port. It is named, not rebuilt as
        // "Internal server error.".
        reject(
          isAddressInUseError(error)
            ? new ForwardPortInUseError(
                "That local port is already in use, so the forward cannot be started. Pick another one."
              )
            : error
        );
      };
      server.once("error", onError);
      server.listen(localPort, bindHost, () => {
        server.off("error", onError);
        resolve();
      });
    });

    // #186: the session may have been retired while the listener was
    // binding. The check at the top of this function happened before that
    // await, so a forward registered now would belong to a session that no
    // longer exists: its local port would stay bound for the life of the
    // backend process, and the API would keep reporting a forward for a dead
    // session. The session is checked again here, and the listener is closed
    // when it is gone.
    if (!sessions.get(sessionId)) {
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
      throw new InvalidForwardRequestError(
        "That session is no longer open, so the forward cannot be created.",
        404
      );
    }

    const address = server.address();
    const boundPort = typeof address === "object" && address ? address.port : localPort;
    const forward = {
      id: randomUUID(),
      direction: "local",
      sessionId,
      // The host the listener actually bound to, so the record names the
      // address the service is published on rather than the empty string the
      // request happened to carry.
      localHost: bindHost,
      localPort: boundPort,
      exposedToNetwork,
      remoteHost,
      remotePort,
      createdAt: new Date().toISOString(),
      server,
      sockets,
    };

    forwards.set(forward.id, forward);
    return serializeForward(forward);
  }

  async function createRemoteForward({ localHost, localPort, remoteHost, remotePort, sessionId }) {
    validateForwardPorts({ direction: "remote", localPort, remotePort });
    const session = sessions.get(sessionId);
    if (!session) {
      throw new InvalidForwardRequestError(
        "That session is no longer open, so the forward cannot be created.",
        404
      );
    }

    const forward = {
      id: randomUUID(),
      direction: "remote",
      sessionId,
      localHost,
      localPort,
      remoteHost,
      remotePort,
      createdAt: new Date().toISOString(),
      onConnection: null,
    };

    forward.onConnection = (accept) => {
      const upstream = accept();
      const localSocket = connectNet(forward.localPort, forward.localHost);

      upstream.pipe(localSocket);
      localSocket.pipe(upstream);
      upstream.on("error", () => localSocket.destroy());
      localSocket.on("error", () => upstream.destroy());
    };

    ensureRemoteForwardDispatcher(session);

    await new Promise((resolve, reject) => {
      session.client.forwardIn(remoteHost, remotePort, (error, boundPort) => {
        if (error) {
          reject(error);
          return;
        }

        // Registered here, not after the await: a connection the server sends
        // right behind its bind reply must already find this forward.
        forward.remotePort = boundPort ?? remotePort;

        // #186: the session may have been retired while the remote bind was
        // in flight. A forward registered for a session that no longer
        // exists stays bound on the server for the life of the backend
        // process, so the bind is cancelled and the forward refused.
        if (!sessions.get(sessionId)) {
          session.client.unforwardIn(remoteHost, forward.remotePort, () => {});
          reject(
            new InvalidForwardRequestError(
              "That session is no longer open, so the forward cannot be created.",
              404
            )
          );
          return;
        }

        forwards.set(forward.id, forward);
        resolve();
      });
    });

    return serializeForward(forward);
  }

  /**
   * One "tcp connection" listener per session, which hands each incoming
   * connection to the remote forward it belongs to. Each forward used to add
   * its own listener that rejected connections for any other port; ssh2 tears
   * a channel down on reject() even after another listener accepted it, so
   * with two remote forwards on one session neither carried traffic.
   */
  function ensureRemoteForwardDispatcher(session) {
    if (session.remoteForwardDispatcher) {
      return;
    }
    session.remoteForwardDispatcher = (details, accept, reject) => {
      const forward = Array.from(forwards.values()).find(
        (candidate) =>
          candidate.direction === "remote" &&
          candidate.sessionId === session.id &&
          candidate.remoteHost === details.destIP &&
          candidate.remotePort === details.destPort
      );
      if (!forward) {
        reject();
        return;
      }
      forward.onConnection(accept);
    };
    session.client.on("tcp connection", session.remoteForwardDispatcher);
  }

  return { serializeForward, closeLocalForward, closeForwardsForSession, createLocalForward, createRemoteForward };
}
