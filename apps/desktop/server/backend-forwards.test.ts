import { EventEmitter, once } from "node:events";
import { connect } from "node:net";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createServer as createNetServer } from "node:net";
import {
  createForwardOperations,
  ForwardPortInUseError,
  InvalidForwardRequestError,
  validateForwardPorts,
} from "./backend-forwards.mjs";

function setup() {
  const client = Object.assign(new EventEmitter(), {
    forwardOut: vi.fn(),
    forwardIn: vi.fn((_host, port, callback) => callback(null, port || 42000)),
  });
  const forwards = new Map();
  const sessions = new Map([["test-session", { id: "test-session", client }]]);
  const operations = createForwardOperations({ sessions, forwards });
  return { ...operations, client, forwards, sessions };
}

const request = {
  sessionId: "test-session", localHost: "127.0.0.1", localPort: 0,
  remoteHost: "127.0.0.1", remotePort: 443,
};

describe("browser forwards", () => {
  it("names a local port that is already in use", async () => {
    // The port is the one thing a user can change, so the failure says so
    // instead of being rebuilt as "Internal server error.".
    const blocker = createNetServer();
    const port = await new Promise<number>((resolve) => {
      blocker.listen(0, "127.0.0.1", () => {
        const address = blocker.address();
        resolve(typeof address === "object" && address ? address.port : 0);
      });
    });

    try {
      const ops = setup();
      const failure = await ops
        .createLocalForward({ ...request, localPort: port })
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ForwardPortInUseError);
      expect((failure as Error).message).toBe(
        "That local port is already in use, so the forward cannot be started. Pick another one."
      );
      expect((failure as { statusCode?: number }).statusCode).toBe(409);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it.each([false, true])("closes accepted sockets before waiting for close (session=%s)", async (session) => {
    const ops = setup();
    const record = await ops.createLocalForward(request);
    const socket = connect(record.localPort, request.localHost);
    try {
      await once(socket, "connect");
      await vi.waitFor(() => expect(ops.client.forwardOut).toHaveBeenCalled());
      const closed = once(socket, "close");
      const close = session ? ops.closeForwardsForSession("test-session") : ops.closeLocalForward(record.id);
      await close;
      await closed;
      expect(ops.forwards.size).toBe(0);
      // A late SSH channel must not survive the closed accepted socket.
      const upstream = new PassThrough();
      ops.client.forwardOut.mock.calls[0][4](null, upstream);
      expect(upstream.destroyed).toBe(true);
    } finally {
      socket.destroy();
      await ops.closeLocalForward(record.id);
    }
  });

  it("deletes the record even when the server close reports an error", async () => {
    const ops = setup();
    const destroy = vi.fn();
    ops.forwards.set("broken", {
      direction: "local", sockets: new Set([{ destroy }]),
      server: { close: (callback) => {
        expect(destroy).toHaveBeenCalled();
        callback(new Error("close failed"));
      } },
    });
    await expect(ops.closeLocalForward("broken")).rejects.toThrow("close failed");
    expect(ops.forwards.has("broken")).toBe(false);
  });

  it("binds a local forward to loopback when the bind host is empty", async () => {
    // The empty bind host used to reach `server.listen(port, "")`, which
    // binds every interface: the forwarded service was published on the LAN
    // with nothing to say so. An empty field means loopback.
    const ops = setup();
    const record = await ops.createLocalForward({ ...request, localHost: "" });
    try {
      const address = ops.forwards.get(record.id)?.server.address();
      expect(address).toMatchObject({ address: "127.0.0.1" });
      // The record names the address the service is actually published on.
      expect(record.localHost).toBe("127.0.0.1");
      expect(record.exposedToNetwork).toBe(false);
    } finally {
      await ops.closeLocalForward(record.id);
    }
  });

  it("keeps a deliberate wider bind and reports that it is exposed", async () => {
    // A bind the user chose on purpose is honoured — but it says so, so the
    // forward is not published to the network in silence.
    const ops = setup();
    const record = await ops.createLocalForward({ ...request, localHost: "0.0.0.0" });
    try {
      const address = ops.forwards.get(record.id)?.server.address();
      expect(address).toMatchObject({ address: "0.0.0.0" });
      expect(record.localHost).toBe("0.0.0.0");
      expect(record.exposedToNetwork).toBe(true);
    } finally {
      await ops.closeLocalForward(record.id);
    }
  });

  it("reports a loopback bind that is not the default as not exposed", async () => {
    const ops = setup();
    const record = await ops.createLocalForward({ ...request, localHost: "localhost" });
    try {
      expect(record.exposedToNetwork).toBe(false);
      expect(record.localHost).toBe("localhost");
    } finally {
      await ops.closeLocalForward(record.id);
    }
  });

  it("binds a bracketed IPv6 loopback literal to the loopback", async () => {
    // The brackets around an IPv6 literal are a URL convention, not a name
    // the resolver knows: the listener is asked for the literal text
    // "[::1]", the lookup fails, and the forward died with "Internal server
    // error." instead of binding.
    const ops = setup();
    const record = await ops.createLocalForward({ ...request, localHost: "[::1]" });
    try {
      const address = ops.forwards.get(record.id)?.server.address();
      expect(address).toMatchObject({ address: "::1" });
      expect(record.localHost).toBe("::1");
      expect(record.exposedToNetwork).toBe(false);
    } finally {
      await ops.closeLocalForward(record.id);
    }
  });

  it.each([
    "127.1",
    "2130706433",
    "0177.0.0.1",
    "::ffff:127.0.0.1",
    "0:0:0:0:0:0:0:1",
  ])("reports the loopback spelling %s as not exposed", async (host) => {
    // These all name 127.0.0.1 or ::1, so a warning that the forward is
    // published to the network is about a bind that reaches nobody.
    const ops = setup();
    const record = await ops.createLocalForward({ ...request, localHost: host });
    try {
      expect(record.exposedToNetwork).toBe(false);
      const address = ops.forwards.get(record.id)?.server.address();
      expect(address?.address).toMatch(
        /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/
      );
    } finally {
      await ops.closeLocalForward(record.id);
    }
  });

  it("returns the assigned listener ports in both directions", async () => {
    const ops = setup();
    const local = await ops.createLocalForward(request);
    try {
      expect(local.localPort).toBeGreaterThan(0);
      const remote = await ops.createRemoteForward({ ...request, localPort: 443, remotePort: 0 });
      expect(remote.remotePort).toBe(42000);
    } finally {
      await ops.closeLocalForward(local.id);
    }
  });

  it.each(["local", "remote"])("validates %s listener and destination ranges", (direction) => {
    const bind = direction === "local" ? "localPort" : "remotePort";
    const destination = direction === "local" ? "remotePort" : "localPort";
    const ports = { direction, localPort: 1, remotePort: 65535 };
    expect(() => validateForwardPorts({ ...ports, [bind]: 0 })).not.toThrow();
    expect(() => validateForwardPorts({ ...ports, [destination]: 0 })).toThrow("destination port must be 1-65535");
    for (const field of [bind, destination]) {
      for (const value of [-1, 65536, 1.5, NaN, "22", undefined]) {
        expect(() => validateForwardPorts({ ...ports, [field]: value })).toThrow("port must be");
      }
    }
  });

  it("refuses a local forward whose session ended while it was starting", async () => {
    // #186: the session check happened before the listener was bound, so a
    // forward registered afterwards belonged to a session that no longer
    // existed: its local port stayed bound for the life of the backend
    // process, and the API kept reporting a forward for a dead session.
    const blocker = createNetServer();
    const port = await new Promise<number>((resolve) => {
      blocker.listen(0, "127.0.0.1", () => {
        const address = blocker.address();
        resolve(typeof address === "object" && address ? address.port : 0);
      });
    });
    await new Promise((resolve) => blocker.close(resolve));

    const ops = setup();
    const pending = ops.createLocalForward({ ...request, localPort: port });

    // The session ends while the local listener is still binding.
    ops.sessions.delete("test-session");
    await ops.closeForwardsForSession("test-session");

    const failure = await pending.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InvalidForwardRequestError);
    expect(ops.forwards.size).toBe(0);

    // The listener was released, so the port is free again.
    const rebound = createNetServer();
    await new Promise<void>((resolve, reject) => {
      rebound.once("error", reject);
      rebound.listen(port, "127.0.0.1", () => resolve());
    });
    await new Promise((resolve) => rebound.close(resolve));
  });

  it("refuses a remote forward whose session ended while it was binding", async () => {
    const client = Object.assign(new EventEmitter(), {
      forwardOut: vi.fn(),
      forwardIn: vi.fn((_host: string, _port: number, callback: (error: Error | undefined, bound?: number) => void) => {
        setTimeout(() => callback(undefined, 42000), 0);
      }),
      unforwardIn: vi.fn((_host: string, _port: number, callback: (error?: Error) => void) => callback(undefined)),
    });
    const sessions = new Map([["test-session", { id: "test-session", client }]]);
    const forwards = new Map();
    const ops = createForwardOperations({ sessions, forwards });

    const pending = ops.createRemoteForward({ ...request, localPort: 1234 });

    // The session ends while the remote bind is still in flight.
    sessions.delete("test-session");
    await ops.closeForwardsForSession("test-session");

    const failure = await pending.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InvalidForwardRequestError);
    expect(forwards.size).toBe(0);
    // The remote bind was cancelled rather than left on the server.
    expect(client.unforwardIn).toHaveBeenCalled();
  });
});
