// SEC-2: the Node backend must verify SSH host keys, not accept whatever
// answers the socket.
//
// The defect this covers: the backend installed ssh2's `hostVerifier` only when
// the caller already supplied a known host key. With none supplied, ssh2 took
// its default branch and accepted the presented key without checking it — and
// nothing was recorded, so the host stayed unverifiable on every connect. In
// browser mode that made every host whose policy is not `requireTrusted`
// MITM-able.
//
// These tests drive the store directly, against a real filesystem in a
// temporary directory, so they cover the durable behaviour rather than a mock:
// a pin written by one store instance is read by the next.

import type { EventEmitter } from "node:events";
import { existsSync as existsSyncSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let module: any;
async function load() {
  if (!module) {
    module = await import("../../apps/desktop/server/backend-host-keys.mjs");
  }
  return module;
}

/**
 * A stand-in for an SSH public key blob.
 *
 * The real blob begins with the algorithm name as a length-prefixed string,
 * which is exactly what the store reads. The trailing bytes stand in for the
 * key material.
 */
function existsSyncStore(path: string): boolean {
  return existsSyncSync(path);
}

function keyBlob(algorithm = "ssh-ed25519", filler = "AAAA"): Buffer {
  const name = Buffer.from(algorithm, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(name.length, 0);
  return Buffer.concat([length, name, Buffer.from(filler, "utf8")]);
}

/**
 * A child script that pins a host whose record is far larger than the
 * file-size limit the parent imposes, so the append can only be partly
 * written. It prints the outcome rather than throwing, so the parent can
 * assert on what the store did.
 */
const SHORT_WRITE_SCRIPT = `
import { pathToFileURL } from "node:url";

// The limit is reached mid-write; the signal must not kill the process
// before it can report what happened.
process.on("SIGXFSZ", () => {});

const [, , modulePath, storePath] = process.argv;
const { createHostKeyStore, HOST_KEY_VERDICT } = await import(pathToFileURL(modulePath).href);

const algorithm = Buffer.from("ssh-ed25519", "utf8");
const length = Buffer.alloc(4);
length.writeUInt32BE(algorithm.length, 0);
const keyBlob = Buffer.concat([length, algorithm, Buffer.alloc(65536, 0x41)]);

const store = createHostKeyStore({ path: storePath });
try {
  const result = await store.verifyOrPin({
    hostname: "example.internal",
    port: 22,
    keyBlob,
  });
  console.log("VERDICT " + result.verdict);
  process.exit(result.verdict === HOST_KEY_VERDICT.PINNED ? 1 : 2);
} catch (error) {
  console.log("REFUSED " + error.message);
}
`;

describe("backend SSH host-key trust", () => {
  let root = "";
  let storePath = "";

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "terminal-workspace-host-keys-"));
    storePath = join(root, "ssh", "known_hosts");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe("host patterns", () => {
    it("writes port 22 bare and other ports bracketed", async () => {
      const { knownHostsHostPattern } = await load();
      expect(knownHostsHostPattern("example.internal", 22)).toBe("example.internal");
      expect(knownHostsHostPattern("example.internal", 2222)).toBe("[example.internal]:2222");
    });

    it("does not use a list that revokes a key, except for approved hosts", async () => {
      const { createHostKeyStore, selectHostKeyVerifier } = await load();
      const store = createHostKeyStore({ path: storePath });
      const host = { hostname: "example.internal", port: 22 };
      await store.verifyOrPin({ ...host, keyBlob: keyBlob() });
      await writeFile(storePath, `${await readFile(storePath, "utf8")}@revoked * ssh-rsa AAAA\n`);

      await expect(store.verifyOrPin({ ...host, keyBlob: keyBlob() })).rejects.toThrow(
        `${storePath} revokes a key at line 2`,
      );
      const approved = { ...host, knownHostPublicKey: keyBlob().toString("base64") };
      const verifier = selectHostKeyVerifier({ host: approved, getStore: () => store });
      expect(verifier.verify(keyBlob(), () => {})).toBe(true);
    });

    it("adds the keys an earlier version recorded before it trusts a new host", async () => {
      const { createHostKeyStore } = await load();
      const path = join(root, "App Data", "ssh", "known_hosts");
      const part = (value: Buffer) => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(value.length, 0);
        return Buffer.concat([length, value]);
      };
      const key = (fill: number) => Buffer.concat([part(Buffer.from("ssh-ed25519")), part(Buffer.alloc(32, fill))]);
      const line = (hosts: string, blob: Buffer) => `${hosts} ssh-ed25519 ${blob.toString("base64")}\n`;
      const store = createHostKeyStore({ path });
      const check = async (hostname: string, blob: Buffer) =>
        (await store.verifyOrPin({ hostname, port: 22, keyBlob: blob })).verdict;

      await mkdir(join(root, "App Data", "ssh"), { recursive: true });
      await writeFile(path, line("known.example", key(1)));
      // The list of the earlier version is not usable: only a known host goes on.
      await symlink(join(root, "App"), join(root, "App"));
      await expect(check("new.example", key(9))).rejects.toThrow("earlier SSH host-key list");
      expect(await check("known.example", key(1))).toBe("matches");
      await rm(join(root, "App"));
      await writeFile(join(root, "App"), "@revoked * ssh-rsa AAAA\n");
      await expect(check("new.example", key(9))).rejects.toThrow("revokes a key at line 1");

      const cut = `cut.example ssh-ed25519 ${key(3).toString("base64").slice(0, 32)}\n`;
      // The browser cannot use this type, but the app can.
      const type = "sk-ssh-ed25519@openssh.com";
      const parts = [Buffer.from(type), Buffer.alloc(32, 5), Buffer.from("ssh:")].map(part);
      const hardware = `hardware.example ${type} ${Buffer.concat(parts).toString("base64")}\n`;
      await writeFile(
        join(root, "App"),
        line("known.example", key(2)) + line("Old.example,192.0.2.7", key(3)) + cut + line("*.example", key(4)) + hardware,
      );
      expect(await check("old.example", key(9))).toBe("mismatch");
      expect(await check("192.0.2.7", key(3))).toBe("matches");
      expect(await check("known.example", key(1))).toBe("matches");
      expect(await check("cut.example", key(9))).toBe("pinned");

      expect(await readFile(path, "utf8")).toContain(hardware);

      // A record that the user removes later is not brought back.
      await writeFile(path, "");
      expect(await check("old.example", key(9))).toBe("pinned");
    });

    it("finds a record under another spelling of a numeric address", async () => {
      const { createHostKeyStore } = await load();
      const store = createHostKeyStore({ path: storePath });
      const [short, long, longer] = ["::1", "0:0::1", "0:0:0:0:0:0:0:1"];
      const check = async (hostname: string, filler: string) =>
        (await store.verifyOrPin({ hostname, port: 2222, keyBlob: keyBlob("ssh-ed25519", filler) })).verdict;
      for (const [first, second] of [[long, short], [short, long], ["127.1", "127.0.0.1"]]) {
        await rm(storePath, { force: true });
        expect(await check(first, "ONE")).toBe("pinned");
        const list = await readFile(storePath, "utf8");
        expect(await check(second, "TWO")).toBe("mismatch");
        expect(await check(second, "ONE")).toBe("matches");
        expect(await store.recordedAlgorithm({ hostname: second, port: 2222 })).toBe("ssh-ed25519");
        expect(await readFile(storePath, "utf8")).toBe(list);
      }
      // Different keys: each name keeps its own, and no third key is accepted.
      const line = (name: string, filler: string) =>
        `[${name}]:2222 ssh-ed25519 ${keyBlob("ssh-ed25519", filler).toString("base64")}\n`;
      await writeFile(storePath, line(long, "ONE") + line(longer, "TWO"));
      expect(await check(long, "TWO")).toBe("mismatch");
      expect(await check(short, "TWO")).toBe("matches");
      expect(await check(short, "SIX")).toBe("mismatch");
    });

    it("asks a server with several keys for the kind that is recorded or approved", async () => {
      const { createHostKeyStore } = await load();
      const { createSshSessionManager } = await import("../../apps/desktop/server/backend-ssh-session.mjs");
      const { Client, Server, utils } = createRequire(resolvePath("apps/desktop/package.json"))("ssh2");
      const [ed, rsa] = [utils.generateKeyPairSync("ed25519"), utils.generateKeyPairSync("rsa", { bits: 2048 })];
      const server = new Server({ hostKeys: [ed.private, rsa.private] }, (peer: EventEmitter) => peer.on("error", () => {}));
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const host = { hostname: "127.0.0.1", port: server.address().port, username: "x", authMethod: "password", password: "x" };
      const store = createHostKeyStore({ path: storePath });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const manager = createSshSessionManager({ sessions: new Map(), getHostKeyStore: () => store } as any);
      const accepted = async (target: object) => {
        const { config } = await manager.createConnectConfig(target);
        const client = new Client();
        try {
          return await new Promise((done) => {
            client.on("handshake", () => done(true)).on("error", () => done(false)).connect(config);
          });
        } finally {
          client.destroy();
        }
      };
      const [algorithm, key] = rsa.public.split(" ");
      const approved = { ...host, knownHostAlgorithm: algorithm, knownHostPublicKey: key };
      try {
        expect(await accepted(approved)).toBe(true);
        expect(await accepted({ ...approved, knownHostPublicKey: `${key}AAAA` })).toBe(false);
        await mkdir(join(root, "ssh"));
        await writeFile(storePath, `[127.0.0.1]:${host.port} ${algorithm} ${key}\n`);
        expect(await accepted(host)).toBe(true);
      } finally {
        server.close();
      }
    });

    it("says that a list revokes a key, and what to do, without naming a file", async () => {
      const { createHostKeyStore, createHostKeyVerifier } = await load();
      await mkdir(join(root, "ssh"), { recursive: true });
      await writeFile(storePath, "# note\n@revoked * ssh-rsa AAAA\n");
      const store = createHostKeyStore({ path: storePath });
      const verifier = createHostKeyVerifier({ hostname: "example.internal", port: 22, store });
      expect(await new Promise((resolve) => verifier.verify(keyBlob(), resolve))).toBe(false);
      const message = verifier.failure.error?.message ?? "";
      expect(message).toContain("revokes a key at line 2");
      expect(message).toContain("Scan and trust this host in Keys");
      expect(message).not.toContain(root);
    });

    it("scans with the host name after the end of the options", async () => {
      const { scanHostKeys } = await load();
      const calls: unknown[][] = [];
      const run = async (...call: unknown[]) => {
        calls.push(call);
        return { stdout: `-v ssh-ed25519 ${keyBlob().toString("base64")}\n` };
      };
      const entries = await scanHostKeys({ hostname: "-v", port: 2222 }, run);
      expect(calls).toEqual([["/usr/bin/ssh-keyscan", ["-p", "2222", "-T", "5", "--", "-v"]]]);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ hostname: "-v", port: 2222, algorithm: "ssh-ed25519" });
    });

    it("finds a record whose host is spelled with capitals", async () => {
      const { createHostKeyStore, HOST_KEY_VERDICT } = await load();
      await mkdir(join(root, "ssh"));
      await writeFile(storePath, `Example.Internal ssh-ed25519 ${keyBlob().toString("base64")}\n`);
      const store = createHostKeyStore({ path: storePath });
      const result = await store.verifyOrPin({
        hostname: "example.internal",
        port: 22,
        keyBlob: keyBlob("ssh-ed25519", "DIFFERENT"),
      });
      expect(result.verdict).toBe(HOST_KEY_VERDICT.MISMATCH);
    });

    it("writes names in lower case", async () => {
      const { knownHostsHostPattern } = await load();
      expect(knownHostsHostPattern("Example.Internal", 22)).toBe("example.internal");
      expect(knownHostsHostPattern("Example.Internal", 2222)).toBe("[example.internal]:2222");
    });

    it("refuses a host with no name or an impossible port", async () => {
      const { knownHostsHostPattern } = await load();
      expect(() => knownHostsHostPattern("", 22)).toThrow();
      expect(() => knownHostsHostPattern("example.internal", 0)).toThrow();
      expect(() => knownHostsHostPattern("example.internal", 70000)).toThrow();
    });

    it("refuses a hostname that could forge another record", async () => {
      // The store is a line-oriented file: one record per line, fields split
      // on whitespace, and a line starting with "#" is a comment. A hostname
      // carrying a newline could therefore write a record for a different
      // host — forging a pin — or a malformed line that breaks the store for
      // every host. The store is shared with the native app, so a record
      // written here is trust that the native app reads too.
      const { knownHostsHostPattern } = await load();
      expect(() => knownHostsHostPattern("a.internal\nb.internal", 22)).toThrow();
      expect(() => knownHostsHostPattern("#\ntrusted.internal", 22)).toThrow();
      expect(() => knownHostsHostPattern("a.internal b.internal", 22)).toThrow();
      expect(() => knownHostsHostPattern("trusted.internal#", 22)).toThrow();
    });
  });

  describe("algorithm names", () => {
    it("reads the algorithm from the key blob", async () => {
      const { hostKeyAlgorithmName } = await load();
      expect(hostKeyAlgorithmName(keyBlob("ssh-ed25519"))).toBe("ssh-ed25519");
      expect(hostKeyAlgorithmName(keyBlob("ecdsa-sha2-nistp256"))).toBe("ecdsa-sha2-nistp256");
      expect(hostKeyAlgorithmName(keyBlob("ssh-rsa"))).toBe("ssh-rsa");
    });

    it("refuses a blob it cannot read rather than writing it ambiguously", async () => {
      const { hostKeyAlgorithmName } = await load();
      expect(hostKeyAlgorithmName(Buffer.alloc(0))).toBeNull();
      expect(hostKeyAlgorithmName(Buffer.from([0, 0]))).toBeNull();
      // A length prefix that runs past the end of the blob.
      expect(hostKeyAlgorithmName(Buffer.from([0, 0, 0, 99, 1, 2]))).toBeNull();
      // A zero-length name.
      expect(hostKeyAlgorithmName(Buffer.from([0, 0, 0, 0, 1, 2]))).toBeNull();
    });
  });

  describe("store location", () => {
    it("honours the state-directory override", async () => {
      const { resolveKnownHostsPath, resolveAppDataDirectory } = await load();
      expect(resolveAppDataDirectory({ TERMSNIP_STATE_DIR: "/tmp/somewhere" })).toBe(
        "/tmp/somewhere",
      );
      expect(resolveKnownHostsPath({ TERMSNIP_STATE_DIR: "/tmp/somewhere" })).toBe(
        join("/tmp/somewhere", "ssh", "known_hosts"),
      );
    });

    it("falls back to the bundle identifier under the platform data directory", async () => {
      const { resolveAppDataDirectory } = await load();
      const resolved = resolveAppDataDirectory({});
      expect(resolved).toContain("com.abdenterprises.terminalworkspace");
    });

    // The native app finds its trust store through Tauri's app-data directory,
    // which follows the bundle identifier in tauri.conf.json. The Node backend
    // hard-codes the same identifier. If the two ever differ, the backends
    // silently keep two separate trust stores, so pin them to one value.
    it("uses the same folder name as the native app's bundle identifier", async () => {
      const { resolveAppDataDirectory } = await load();
      const tauriConfig = JSON.parse(
        await readFile(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
      ) as { identifier: string };
      expect(tauriConfig.identifier).toMatch(/\S/);
      const resolved = resolveAppDataDirectory({});
      expect(resolved.split(/[\\/]/).at(-1)).toBe(tauriConfig.identifier);
    });
  });

  describe("trust on first use", () => {
    it("pins the first key it sees and records it in the OpenSSH record shape", async () => {
      const { createHostKeyStore, HOST_KEY_VERDICT } = await load();
      const store = createHostKeyStore({ path: storePath });

      const result = await store.verifyOrPin({
        hostname: "example.internal",
        port: 2222,
        keyBlob: keyBlob(),
      });

      expect(result.verdict).toBe(HOST_KEY_VERDICT.PINNED);

      const contents = await readFile(storePath, "utf8");
      expect(contents).toBe(
        `[example.internal]:2222 ssh-ed25519 ${keyBlob().toString("base64")}\n`,
      );
    });

    it("matches the pinned key on a later connection", async () => {
      const { createHostKeyStore, HOST_KEY_VERDICT } = await load();
      const store = createHostKeyStore({ path: storePath });

      await store.verifyOrPin({ hostname: "example.internal", port: 22, keyBlob: keyBlob() });
      const result = await store.verifyOrPin({
        hostname: "example.internal",
        port: 22,
        keyBlob: keyBlob(),
      });

      expect(result.verdict).toBe(HOST_KEY_VERDICT.MATCHES);
    });

    it("refuses a changed key and leaves the original pin alone", async () => {
      const { createHostKeyStore, HOST_KEY_VERDICT } = await load();
      const store = createHostKeyStore({ path: storePath });

      await store.verifyOrPin({ hostname: "example.internal", port: 22, keyBlob: keyBlob() });
      const before = await readFile(storePath, "utf8");

      const result = await store.verifyOrPin({
        hostname: "example.internal",
        port: 22,
        keyBlob: keyBlob("ssh-ed25519", "DIFFERENT"),
      });

      expect(result.verdict).toBe(HOST_KEY_VERDICT.MISMATCH);
      // The pin is not overwritten — a changed key must never silently become
      // the new truth.
      expect(await readFile(storePath, "utf8")).toBe(before);
    });

    it("keeps a separate pin per host and per port", async () => {
      const { createHostKeyStore, HOST_KEY_VERDICT } = await load();
      const store = createHostKeyStore({ path: storePath });

      await store.verifyOrPin({ hostname: "a.internal", port: 22, keyBlob: keyBlob() });
      await store.verifyOrPin({ hostname: "b.internal", port: 22, keyBlob: keyBlob() });
      await store.verifyOrPin({ hostname: "a.internal", port: 2222, keyBlob: keyBlob() });

      const contents = await readFile(storePath, "utf8");
      expect(contents.trim().split("\n")).toHaveLength(3);

      // A different key for one host must not affect the others.
      const result = await store.verifyOrPin({
        hostname: "b.internal",
        port: 22,
        keyBlob: keyBlob("ssh-ed25519", "DIFFERENT"),
      });
      expect(result.verdict).toBe(HOST_KEY_VERDICT.MISMATCH);
    });

    it("survives reconstruction from disk", async () => {
      const { createHostKeyStore, HOST_KEY_VERDICT } = await load();
      await createHostKeyStore({ path: storePath }).verifyOrPin({
        hostname: "example.internal",
        port: 22,
        keyBlob: keyBlob(),
      });

      // A new store over the same file, as a later backend process would.
      const reopened = createHostKeyStore({ path: storePath });
      const result = await reopened.verifyOrPin({
        hostname: "example.internal",
        port: 22,
        keyBlob: keyBlob(),
      });
      expect(result.verdict).toBe(HOST_KEY_VERDICT.MATCHES);
    });
  });

  describe("fail-closed behaviour", () => {
    it("refuses a malformed store instead of treating it as nothing pinned", async () => {
      const { createHostKeyStore } = await load();
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(root, "ssh"), { recursive: true });
      await writeFile(storePath, "example.internal ssh-ed25519\n", "utf8");

      const store = createHostKeyStore({ path: storePath });
      await expect(
        store.verifyOrPin({ hostname: "example.internal", port: 22, keyBlob: keyBlob() }),
      ).rejects.toThrow(/malformed/);
    });

    it("refuses a store that is not a regular file", async () => {
      const { createHostKeyStore } = await load();
      const { mkdir } = await import("node:fs/promises");
      await mkdir(storePath, { recursive: true });

      const store = createHostKeyStore({ path: storePath });
      await expect(
        store.verifyOrPin({ hostname: "example.internal", port: 22, keyBlob: keyBlob() }),
      ).rejects.toThrow(/not a regular file/);
    });

    it.skipIf(process.platform === "win32")(
      "refuses a store that is a FIFO instead of hanging on it",
      async () => {
        // Opening a FIFO for reading blocks until a writer appears, so a FIFO
        // at the store's path would hang the connect instead of refusing it.
        // The store has to notice that the path is not a regular file.
        const { createHostKeyStore } = await load();
        const { mkdir } = await import("node:fs/promises");
        const { spawnSync } = await import("node:child_process");
        await mkdir(join(root, "ssh"), { recursive: true });
        expect(spawnSync("mkfifo", [storePath]).status).toBe(0);

        const store = createHostKeyStore({ path: storePath });
        await expect(
          store.verifyOrPin({ hostname: "example.internal", port: 22, keyBlob: keyBlob() }),
        ).rejects.toThrow(/not a regular file/);
      },
    );

    it("refuses a store reached through a symlink", async () => {
      const { createHostKeyStore } = await load();
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(root, "ssh"), { recursive: true });
      await writeFile(join(root, "elsewhere"), "a.internal ssh-ed25519 AAAA\n", "utf8");
      await symlink(join(root, "elsewhere"), storePath);

      const store = createHostKeyStore({ path: storePath });
      await expect(
        store.verifyOrPin({ hostname: "example.internal", port: 22, keyBlob: keyBlob() }),
      ).rejects.toThrow(/not a regular file/);
    });

    it("refuses a key it cannot read", async () => {
      const { createHostKeyStore } = await load();
      const store = createHostKeyStore({ path: storePath });
      await expect(
        store.verifyOrPin({ hostname: "example.internal", port: 22, keyBlob: Buffer.alloc(2) }),
      ).rejects.toThrow(/unusable host key/);
    });

    it("refuses a hostname that could forge another record", async () => {
      // The refusal happens before anything is written, so the store is left
      // exactly as it was.
      const { createHostKeyStore } = await load();
      const store = createHostKeyStore({ path: storePath });

      await expect(
        store.verifyOrPin({
          hostname: "#\ntrusted.internal",
          port: 22,
          keyBlob: keyBlob(),
        }),
      ).rejects.toThrow(/may not contain whitespace/);

      const { existsSync } = await import("node:fs");
      expect(existsSync(storePath)).toBe(false);
    });

    it("refuses a store that is not valid UTF-8", async () => {
      // The native store reads with `read_to_string`, which errors on invalid
      // UTF-8. A lossy decode would replace the bad bytes with U+FFFD and
      // accept a file the native store refuses, so the two modes would
      // disagree about whether the same file is valid.
      const { createHostKeyStore } = await load();
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(root, "ssh"), { recursive: true });
      await writeFile(storePath, Buffer.from([0x61, 0xff, 0x62, 0x0a]));

      const store = createHostKeyStore({ path: storePath });
      await expect(
        store.verifyOrPin({ hostname: "example.internal", port: 22, keyBlob: keyBlob() }),
      ).rejects.toThrow(/could not read the SSH host-key store/);
    });
  });

  describe("append-only writes", () => {
    it("does not destroy a record another writer appended", async () => {
      const { createHostKeyStore } = await load();
      const store = createHostKeyStore({ path: storePath });
      await store.verifyOrPin({ hostname: "a.internal", port: 22, keyBlob: keyBlob() });

      // Another writer — `ssh`, or the native app — appends its own record.
      await writeFile(
        storePath,
        `${await readFile(storePath, "utf8")}b.internal ssh-ed25519 BBBB\n`,
        "utf8",
      );

      await store.verifyOrPin({ hostname: "c.internal", port: 22, keyBlob: keyBlob() });

      const contents = await readFile(storePath, "utf8");
      expect(contents).toContain("a.internal ssh-ed25519");
      expect(contents).toContain("b.internal ssh-ed25519 BBBB");
      expect(contents).toContain("c.internal ssh-ed25519");
    });

    it("starts its own record on a new line when a writer stopped mid-line", async () => {
      const { createHostKeyStore } = await load();
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(root, "ssh"), { recursive: true });
      await writeFile(storePath, "a.internal ssh-ed25519 AAAA", "utf8");

      await createHostKeyStore({ path: storePath }).verifyOrPin({
        hostname: "b.internal",
        port: 22,
        keyBlob: keyBlob(),
      });

      const contents = await readFile(storePath, "utf8");
      expect(contents).toBe(
        `a.internal ssh-ed25519 AAAA\nb.internal ssh-ed25519 ${keyBlob().toString("base64")}\n`,
      );
    });

    it.skipIf(process.platform === "win32")(
      "refuses a record it could only write part of, instead of pinning it",
      async () => {
        // A short write — a full disk, a file-size limit — would leave a
        // truncated key in the store. The pin would look real while holding
        // the wrong bytes, so the host would be refused from then on. The
        // native store refuses a short write for the same reason, and the two
        // stores have to agree.
        //
        // What this proves is the refusal: the store does not report the
        // host as pinned, and it says the record was only partially written.
        // The partial bytes stay in the file, so a later read of that store
        // sees a truncated entry and refuses the host — fail-closed, not a
        // pin. Removing the partial record as well is a change to the
        // store's write path (both the backend store and the native one),
        // not something this test asserts.
        //
        // The write is forced from a child process with a file-size limit,
        // because the failure cannot be provoked in-process.
        const { spawnSync } = await import("node:child_process");
        const { fileURLToPath } = await import("node:url");
        const modulePath = fileURLToPath(
          new URL("../../apps/desktop/server/backend-host-keys.mjs", import.meta.url),
        );
        const scriptPath = join(root, "short-write.mjs");
        await writeFile(scriptPath, SHORT_WRITE_SCRIPT, "utf8");

        const result = spawnSync(
          "sh",
          [
            "-c",
            `ulimit -f 1; exec "${process.execPath}" "${scriptPath}" "${modulePath}" "${storePath}"`,
          ],
          { encoding: "utf8" },
        );

        expect(result.stdout).toContain("only partially written");
        // The pin is refused, so the store never reports the host as pinned.
        expect(result.stdout).not.toContain("VERDICT pinned");
        // The child either finishes the refusal normally (exit 0) or dies from
        // the file-size-limit signal it raises (spawnSync then reports
        // status null and signal "SIGXFSZ"). Both mean the same thing here:
        // the refusal was reported and the child did not succeed. Asserting
        // exit 0 exactly made this test flaky — the signal re-raised at exit
        // races the child's own exit, so the same commit failed or passed
        // depending on machine load.
        expect(
          result.status === 0 || result.signal === "SIGXFSZ",
          `the child reported status ${result.status} and signal ${result.signal}`,
        ).toBe(true);
      },
    );
  });

  describe("file permissions", () => {
    it("keeps the store owner-only and its directory private", async () => {
      const { createHostKeyStore } = await load();
      await createHostKeyStore({ path: storePath }).verifyOrPin({
        hostname: "example.internal",
        port: 22,
        keyBlob: keyBlob(),
      });

      const fileMode = (await stat(storePath)).mode & 0o777;
      const directoryMode = (await stat(join(root, "ssh"))).mode & 0o777;
      expect(fileMode).toBe(0o600);
      expect(directoryMode).toBe(0o700);
    });
  });

  describe("the lockfile", () => {
    it("treats a lock it cannot parse as held rather than stale", async () => {
      // The lock file is created empty and the PID written into it, so a
      // reader can catch it before the write lands and see a lock it cannot
      // parse. Taking it would put two writers in the critical section, so
      // while it is young it counts as held. The fail-closed direction is to
      // refuse.
      const { createHostKeyStore } = await load();
      const { mkdir, writeFile } = await import("node:fs/promises");
      await mkdir(join(root, "ssh"), { recursive: true });
      await writeFile(`${storePath}.lock.node`, "not-a-pid\n", "utf8");

      const store = createHostKeyStore({ path: storePath, lockTimeoutMs: 150 });

      await expect(
        store.verifyOrPin({ hostname: "example.internal", port: 22, keyBlob: keyBlob() }),
      ).rejects.toThrow(/locked by another process/);

      // The store was left untouched: nothing was written while the lock was
      // held by someone else.
      const { existsSync } = await import("node:fs");
      expect(existsSync(storePath)).toBe(false);
    });

    it("reclaims a lock it cannot parse once the lock is old", async () => {
      // A crash between the lock file's creation and the write leaves a
      // zero-length lock behind. It has no holder to check, so while it is
      // young it is held — and once it is old the staleness rule reclaims
      // it. Without that, the leftover lock would wedge every later
      // connection until someone deleted it by hand.
      const { createHostKeyStore } = await load();
      const { mkdir, utimes, writeFile } = await import("node:fs/promises");
      await mkdir(join(root, "ssh"), { recursive: true });
      await writeFile(`${storePath}.lock.node`, "", "utf8");
      const old = new Date(Date.now() - 10 * 60 * 1000);
      await utimes(`${storePath}.lock.node`, old, old);

      const store = createHostKeyStore({ path: storePath, lockTimeoutMs: 2000 });

      const result = await store.verifyOrPin({
        hostname: "example.internal",
        port: 22,
        keyBlob: keyBlob(),
      });

      expect(result.verdict).toBe("pinned");
      expect(existsSyncStore(storePath)).toBe(true);
    });

    it.skipIf(process.platform === "win32")(
      "treats a lock that is a FIFO as held rather than hanging on it",
      async () => {
        // A FIFO at the lock's path would hang the connect if the lock were
        // read by opening it for reading: the open blocks until a writer
        // appears. It cannot be a real lock — it holds no PID — so it counts
        // as held, and the connection is refused rather than wedged.
        const { createHostKeyStore } = await load();
        const { mkdir } = await import("node:fs/promises");
        const { spawnSync } = await import("node:child_process");
        await mkdir(join(root, "ssh"), { recursive: true });
        expect(spawnSync("mkfifo", [`${storePath}.lock.node`]).status).toBe(0);

        const store = createHostKeyStore({ path: storePath, lockTimeoutMs: 150 });

        await expect(
          store.verifyOrPin({ hostname: "example.internal", port: 22, keyBlob: keyBlob() }),
        ).rejects.toThrow(/locked by another process/);

        // The store was left untouched: nothing was written while the lock was
        // held by someone else.
        expect(existsSyncStore(storePath)).toBe(false);
      },
    );

    it("reclaims a lock whose holder is gone", async () => {
      // A process that died without releasing the lock would otherwise wedge
      // every later connection.
      const { createHostKeyStore } = await load();
      const { mkdir, writeFile } = await import("node:fs/promises");
      const { spawnSync } = await import("node:child_process");
      await mkdir(join(root, "ssh"), { recursive: true });

      // The PID of a process that has already exited.
      const exited = spawnSync(process.execPath, ["-e", ""]);
      await writeFile(`${storePath}.lock.node`, `${exited.pid}\n`, "utf8");

      const store = createHostKeyStore({ path: storePath, lockTimeoutMs: 2000 });

      const result = await store.verifyOrPin({
        hostname: "example.internal",
        port: 22,
        keyBlob: keyBlob(),
      });

      expect(result.verdict).toBe("pinned");
      expect(existsSyncStore(storePath)).toBe(true);
    });
  });

  describe("#475: host key scans", () => {
    const ed = `example.internal ssh-ed25519 ${keyBlob("ssh-ed25519").toString("base64")}`;
    const dsa = `example.internal ssh-dss ${keyBlob("ssh-dss").toString("base64")}`;

    it("never offers a DSA key for approval", async () => {
      const { parseKeyscanOutput } = await load();
      const entries = parseKeyscanOutput(`# comment\n${dsa}\n${ed}\n`, {
        hostname: "example.internal",
        port: 22,
      });
      expect(entries.map((entry: { algorithm: string }) => entry.algorithm)).toEqual([
        "ssh-ed25519",
      ]);
    });

    it("says why when a host offers only DSA, in a message the HTTP layer relays", async () => {
      const { parseKeyscanOutput, HostKeyRejectedError } = await load();
      const { respondError } = await import("../../apps/desktop/server/backend-responses.mjs");
      let thrown: unknown;
      try {
        parseKeyscanOutput(`${dsa}\n`, { hostname: "example.internal", port: 22 });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(HostKeyRejectedError);

      let status = 0;
      let body = "";
      respondError(
        {
          writeHead: (code: number) => {
            status = code;
          },
          end: (text: string) => {
            body = text;
          },
        },
        thrown
      );
      expect(status).toBe(403);
      expect(JSON.parse(body).error).toContain("too weak to trust");
    });

    it("keeps the plain error when the scan returned nothing at all", async () => {
      const { parseKeyscanOutput, HostKeyRejectedError } = await load();
      expect(() => parseKeyscanOutput("", { hostname: "example.internal", port: 22 })).toThrow(
        "No host keys returned from ssh-keyscan"
      );
      try {
        parseKeyscanOutput("", { hostname: "example.internal", port: 22 });
      } catch (error) {
        expect(error).not.toBeInstanceOf(HostKeyRejectedError);
      }
    });
  });

  describe("#489: approved key versus pin (selectHostKeyVerifier)", () => {
    const pinned = keyBlob("ssh-ed25519", "PINNED");
    const approved = keyBlob("ssh-ed25519", "APPROVED");
    const host = (knownHostPublicKey?: string) => ({
      hostname: "example.internal",
      port: 22,
      knownHostPublicKey,
    });

    async function storeWithPin() {
      const { createHostKeyStore } = await load();
      const store = createHostKeyStore({ path: storePath });
      await store.verifyOrPin({ hostname: "example.internal", port: 22, keyBlob: pinned });
      return store;
    }

    function check(verify: (key: Buffer, done: (ok: boolean) => void) => boolean | void, key: Buffer) {
      return new Promise<boolean>((resolve) => {
        const result = verify(key, resolve);
        if (typeof result === "boolean") {
          resolve(result);
        }
      });
    }

    it("an approved key wins over a different pin, and the store is never consulted", async () => {
      const { selectHostKeyVerifier } = await load();
      await storeWithPin();
      const before = await readFile(storePath, "utf8");
      const getStore = vi.fn();
      const verifier = selectHostKeyVerifier({
        host: host(approved.toString("base64")),
        getStore,
      });
      expect(await check(verifier.verify, approved)).toBe(true);
      expect(getStore).not.toHaveBeenCalled();
      expect(await readFile(storePath, "utf8")).toBe(before);
    });

    it("a key other than the approved one fails even if it matches the pin", async () => {
      const { selectHostKeyVerifier } = await load();
      const store = await storeWithPin();
      const verifier = selectHostKeyVerifier({
        host: host(approved.toString("base64")),
        getStore: () => store,
      });
      expect(await check(verifier.verify, pinned)).toBe(false);
    });

    it("with no approved key, the pin decides", async () => {
      const { selectHostKeyVerifier } = await load();
      const store = await storeWithPin();
      const verifier = selectHostKeyVerifier({ host: host(undefined), getStore: () => store });
      expect(await check(verifier.verify, pinned)).toBe(true);
      expect(await check(verifier.verify, approved)).toBe(false);
      expect(verifier.failure.error?.message).toContain("does not match");
    });
  });

  describe("the ssh2 verifier", () => {
    it("#475: refuses a DSA key on first use, with its own reason, and pins nothing", async () => {
      const { createHostKeyStore, createHostKeyVerifier } = await load();
      const verifier = createHostKeyVerifier({
        hostname: "example.internal",
        port: 22,
        store: createHostKeyStore({ path: storePath }),
      });

      const permitted = await new Promise<boolean>((resolve) => {
        verifier.verify(keyBlob("ssh-dss"), resolve);
      });

      expect(permitted).toBe(false);
      expect(verifier.failure.error?.message).toContain("too weak to trust");
      expect(existsSyncStore(storePath)).toBe(false);
    });

    it("#475: refuses a DSA key that an older version already pinned, leaving the pin", async () => {
      const { createHostKeyStore, createHostKeyVerifier } = await load();
      const store = createHostKeyStore({ path: storePath });
      await store.verifyOrPin({ hostname: "example.internal", port: 22, keyBlob: keyBlob("ssh-dss") });
      const before = await readFile(storePath, "utf8");

      const verifier = createHostKeyVerifier({ hostname: "example.internal", port: 22, store });
      const permitted = await new Promise<boolean>((resolve) => {
        verifier.verify(keyBlob("ssh-dss"), resolve);
      });

      expect(permitted).toBe(false);
      expect(verifier.failure.error?.message).toContain("too weak to trust");
      expect(await readFile(storePath, "utf8")).toBe(before);
    });

    it("#475: still pins an ed25519 key on first use", async () => {
      const { createHostKeyStore, createHostKeyVerifier } = await load();
      const verifier = createHostKeyVerifier({
        hostname: "example.internal",
        port: 22,
        store: createHostKeyStore({ path: storePath }),
      });
      const permitted = await new Promise<boolean>((resolve) => {
        verifier.verify(keyBlob("ssh-ed25519"), resolve);
      });
      expect(permitted).toBe(true);
      expect(await readFile(storePath, "utf8")).toContain("ssh-ed25519");
    });

    it("#475: an explicitly approved key wins, except a DSA key", async () => {
      const { createTrustedHostKeyVerifier } = await load();
      const approvedDsa = keyBlob("ssh-dss");
      const dsa = createTrustedHostKeyVerifier({
        hostname: "example.internal",
        port: 22,
        trustedKey: approvedDsa.toString("base64"),
      });
      expect(dsa.verify(approvedDsa)).toBe(false);
      expect(dsa.failure.error?.message).toContain("too weak to trust");

      const approvedEd = keyBlob("ssh-ed25519");
      const ed = createTrustedHostKeyVerifier({
        hostname: "example.internal",
        port: 22,
        trustedKey: approvedEd.toString("base64"),
      });
      expect(ed.verify(approvedEd)).toBe(true);
      expect(ed.verify(keyBlob("ssh-ed25519", "BBBB"))).toBe(false);
      // A key other than the approved one is refused WITH its reason. The
      // trust-on-first-use path reports the same attack with a reason the user
      // can act on; the approved-key path used to refuse it with no reason at
      // all, and the client rebuilt that as "Internal server error.".
      expect(ed.failure.error?.message).toContain("Host key verification failed");
      expect(ed.failure.error?.message).toContain("example.internal:22");
    });

    it("reports an approved key that changed with a reason the renderer recognises", async () => {
      // The renderer decides whether to retry a failed connect from the
      // message (apps/desktop/src/lib/ssh-error-classifier.ts). A changed host
      // key must never be retried automatically: it is the machine-in-the-
      // middle signal, and the user has to re-approve the replacement key.
      const { createTrustedHostKeyVerifier } = await load();
      const approved = keyBlob("ssh-ed25519");
      const verifier = createTrustedHostKeyVerifier({
        hostname: "example.internal",
        port: 22,
        trustedKey: approved.toString("base64"),
      });

      expect(verifier.verify(keyBlob("ssh-ed25519", "BBBB"))).toBe(false);

      const message = verifier.failure.error?.message ?? "";
      expect(message).toContain("Host key verification failed");
      expect(message).toContain("approved");
      // No credentials were sent, and the message says what to do about it.
      expect(message).toContain("Credentials were not sent");
      expect(message).toContain("re-scan");

      // The message the client receives must still categorise as a changed
      // host key, because that is what keeps the renderer's retry policy from
      // knocking on the door again after a machine-in-the-middle signal.
      const { classifySshError } = await import("../../apps/desktop/src/lib/ssh-error-classifier");
      const { shouldScheduleReconnect } = await import(
        "../../apps/desktop/src/components/terminal/connect-failure-policy"
      );
      const classified = classifySshError(message);
      expect(classified.category).toBe("host_key_mismatch");
      expect(
        shouldScheduleReconnect(classified.category, {
          connectedOnce: true,
          reconnectOnRestore: true,
        }),
      ).toBe(false);
    });

    it("does not put the store's path in the message it refuses with", async () => {
      // #230 is about exactly this: raw `fs` text carries absolute
      // filesystem paths, and it must not reach a client. The store's own
      // failures name the file and the line — that detail stays on the
      // server as the error's cause.
      const { createHostKeyStore, createHostKeyVerifier } = await load();
      const { mkdir, writeFile } = await import("node:fs/promises");
      await mkdir(join(root, "ssh"), { recursive: true });
      await writeFile(storePath, "example.internal ssh-ed25519\n", "utf8");

      const verifier = createHostKeyVerifier({
        hostname: "example.internal",
        port: 22,
        store: createHostKeyStore({ path: storePath }),
      });

      const permitted = await new Promise<boolean>((resolve) => {
        verifier.verify(keyBlob(), resolve);
      });

      expect(permitted).toBe(false);
      const message = verifier.failure.error?.message ?? "";
      expect(message).not.toContain(storePath);
      expect(message).not.toContain(root);
      expect(message).not.toContain("known_hosts");
      // The detail is still on the server.
      expect(String(verifier.failure.error?.cause)).toContain("malformed");
      // The category is "internal", not "host_key_mismatch": the key did not
      // change, the store could not be read. A store that another process
      // holds for a moment should be tried again; a changed key must not be.
      expect(verifier.failure.error?.code).toBe("internal");
    });

    it("keeps terminal control characters out of the message", async () => {
      // xterm.js reads U+009B as a CSI, so a hostname carrying one could
      // colour or clear the terminal over the real error message.
      const { createHostKeyStore, createHostKeyVerifier } = await load();
      const store = createHostKeyStore({ path: storePath });
      const verifier = createHostKeyVerifier({
        hostname: "evil\u009b31mFORGED\u009b0m.internal",
        port: 22,
        store,
      });

      // Pin first, then present a different key so the refusal has a
      // message to carry.
      await new Promise<boolean>((resolve) => {
        verifier.verify(keyBlob(), resolve);
      });
      await new Promise<boolean>((resolve) => {
        verifier.verify(keyBlob("ssh-ed25519", "DIFFERENT"), resolve);
      });

      const message = verifier.failure.error?.message ?? "";
      // The CSI introducer is what makes a terminal act on the rest. The
      // letters that followed it survive as ordinary text, which is inert.
      expect(message).not.toContain("\u009b");
      expect(message).not.toContain("\u001b");
      expect(
        Array.from(message).every((character) => {
          const code = character.codePointAt(0) ?? 0;
          return code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f);
        }),
      ).toBe(true);
      // The label is still readable, so the user can tell which host it was.
      expect(message).toContain("evil");
    });

    it("accepts the first key it sees and refuses a changed one", async () => {
      const { createHostKeyStore, createHostKeyVerifier } = await load();
      const store = createHostKeyStore({ path: storePath });
      const verifier = createHostKeyVerifier({
        hostname: "example.internal",
        port: 2222,
        store,
      });

      const first = await new Promise<boolean>((resolve) => {
        verifier.verify(keyBlob(), resolve);
      });
      expect(first).toBe(true);
      expect(verifier.failure.error).toBeNull();

      const second = await new Promise<boolean>((resolve) => {
        verifier.verify(keyBlob("ssh-ed25519", "DIFFERENT"), resolve);
      });
      expect(second).toBe(false);
      expect(verifier.failure.error?.message).toMatch(/Host key verification failed/);
      expect(verifier.failure.error?.message).toContain("example.internal:2222");
    });

    it("refuses when the store cannot be read", async () => {
      const { createHostKeyVerifier } = await load();
      const brokenStore = {
        async verifyOrPin() {
          throw new Error("the SSH host-key store is malformed");
        },
      };
      const verifier = createHostKeyVerifier({
        hostname: "example.internal",
        port: 22,
        store: brokenStore,
      });

      const permitted = await new Promise<boolean>((resolve) => {
        verifier.verify(keyBlob(), resolve);
      });
      expect(permitted).toBe(false);
      expect(verifier.failure.error?.message).toMatch(/Could not verify the host key/);
    });
  });
});
