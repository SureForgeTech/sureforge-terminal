import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { backendEnv } from "./backend-env.helper";

// The browser backend's key routes answered every failure with the same
// sentence: "Internal server error." The user could not tell "the key is
// already there" from "the path is wrong" from "ssh-keygen failed", and could
// not tell what to change.
//
// The native shell answers the same failures with a typed refusal the
// renderer turns into a sentence. These tests pin that shape on the wire:
// a reason beside the message, and a status that says what kind of failure
// it was.

const TOKEN = "t".repeat(48);
let backend: ChildProcess;
let baseUrl = "";
let workDir = "";

async function freePort() {
  return new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "tw-key-failures-"));
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  backend = spawn(process.execPath, ["apps/desktop/server/backend.mjs"], {
    env: backendEnv({
      HOME: workDir,
      TERMSNIP_BACKEND_PORT: String(port),
      TERMSNIP_BACKEND_TOKEN: TOKEN,
      TERMSNIP_STATE_DIR: join(workDir, "state"),
    }),
    stdio: "ignore",
  });
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      await fetch(`${baseUrl}/api/backend/status`);
      break;
    } catch {
      if (Date.now() > deadline) {
        throw new Error("backend did not start");
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}, 30_000);

afterAll(() => {
  backend?.kill("SIGTERM");
  rmSync(workDir, { recursive: true, force: true });
});

async function post(path: string, body: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Termsnip-Token": TOKEN },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json()) as { error?: string; reason?: string; path?: string },
  };
}

describe("browser backend key failures", () => {
  it("names the key that is already there instead of a generic failure", async () => {
    const path = join(workDir, "id_ed25519");
    writeFileSync(path, "not-a-real-key");

    const result = await post("/api/backend/keys/generate", {
      comment: "test",
      passphrase: "",
      path,
      type: "ed25519",
    });

    expect(result.status).toBe(409);
    expect(result.body.error).not.toBe("Internal server error.");
    expect(result.body.reason).toBe("path-already-exists");
    expect(result.body.path).toBe(path);
  });

  it("names a key path that is not there instead of a generic failure", async () => {
    const path = join(workDir, "missing_key");

    const result = await post("/api/backend/keys/inspect", { path });

    expect(result.status).toBe(404);
    expect(result.body.error).not.toBe("Internal server error.");
    expect(result.body.reason).toBe("private-key-unreadable");
    expect(result.body.path).toBe(path);
  });

  it("asks for a key path when the inspection carries none", async () => {
    // No path to name, so the sentence leaves the path out rather than
    // saying "at undefined".
    const result = await post("/api/backend/keys/inspect", {});

    expect(result.status).toBe(400);
    expect(result.body.error).not.toBe("Internal server error.");
    expect(result.body.reason).toBe("path-required");
  });

  it("names an unsupported key type instead of a generic failure", async () => {
    // The native shell answers a key type it cannot generate with
    // "unsupported-key-type"; the browser backend rewrote it to
    // "worker-failed", so a wrong request was reported as a server fault.
    const result = await post("/api/backend/keys/generate", {
      comment: "test",
      passphrase: "",
      path: join(workDir, "unsupported_key"),
      type: "dsa",
    });

    expect(result.status).toBe(400);
    expect(result.body.error).not.toBe("Internal server error.");
    expect(result.body.reason).toBe("unsupported-key-type");
  });

  it("asks for a key path when the request carries none", async () => {
    const result = await post("/api/backend/keys/generate", {
      comment: "test",
      passphrase: "",
      path: "",
      type: "ed25519",
    });

    expect(result.status).toBe(400);
    expect(result.body.error).not.toBe("Internal server error.");
    expect(result.body.reason).toBe("path-required");
  });
});
