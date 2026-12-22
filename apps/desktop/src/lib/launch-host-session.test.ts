import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launchHostSession } from "./launch-host-session";
import type { HostRecord } from "../types/host";
import { reportConnectError, useConnectErrorStore } from "../store/connect-error-store";

// M07 / #89: regression test for the per-host mutex. Two rapid
// launchHostSession calls for the same host id used to spawn two
// parallel ensureTrustedHostKey flows (duplicate trust prompts +
// possible duplicate known-hosts entries). The mutex returns the same
// Promise for both.

vi.mock("./ensure-trusted-host-key", () => ({
  ensureTrustedHostKey: vi.fn(),
}));

vi.mock("../store/hosts-store", () => ({
  useHostsStore: {
    getState: () => ({
      markConnected: vi.fn(),
    }),
  },
}));

const { duplicateSessionMock, openSessionMock } = vi.hoisted(() => ({
  duplicateSessionMock: vi.fn(() => "tab-new"),
  openSessionMock: vi.fn(() => "tab-123"),
}));

vi.mock("../store/sessions-store", () => ({
  useSessionsStore: {
    getState: () => ({
      duplicateSession: duplicateSessionMock,
      openSession: openSessionMock,
    }),
  },
}));

// `reportConnectError` is the store's reporting entry point and the only thing
// that refuses an empty message. The spy calls through, so the store state
// assertions below still describe real behaviour — it exists so the routing is
// pinned: a change that called `setConnectError` directly would publish a
// blank banner, and nothing else in the suite would notice.
vi.mock("../store/connect-error-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../store/connect-error-store")>();
  return { ...actual, reportConnectError: vi.fn(actual.reportConnectError) };
});

import { ensureTrustedHostKey } from "./ensure-trusted-host-key";

function host(id: string): HostRecord {
  return {
    id,
    label: `host-${id}`,
    protocol: "ssh",
    hostname: `${id}.example.com`,
    username: "u",
    port: 22,
    authMethod: "password",
    privateKeyPath: "",
    group: "",
    tags: [],
    note: "",
    favorite: false,
    keyLabel: "",
    hostKeyPolicy: "allowUnknown",
    agentForwarding: false,
    environment: {},
    jumpHostId: undefined,
    sftpRoot: "",
    snippetCount: 0,
    forwardingCount: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

describe("launchHostSession per-host mutex (M07)", () => {
  beforeEach(() => {
    vi.mocked(ensureTrustedHostKey).mockReset();
    useConnectErrorStore.getState().clearConnectError();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("deduplicates concurrent calls for the same host id", async () => {
    let resolveTrust: (value: { ok: true }) => void = () => undefined;
    vi.mocked(ensureTrustedHostKey).mockImplementation(
      () => new Promise((resolve) => (resolveTrust = resolve as typeof resolveTrust))
    );

    const promiseA = launchHostSession(host("a"));
    const promiseB = launchHostSession(host("a"));

    // Both calls should see the same in-flight promise — only one
    // ensureTrustedHostKey invocation.
    expect(ensureTrustedHostKey).toHaveBeenCalledTimes(1);

    resolveTrust({ ok: true });
    const [a, b] = await Promise.all([promiseA, promiseB]);

    expect(a).toEqual(b);
    expect(a.ok).toBe(true);
  });

  it("does not deduplicate calls for different host ids", async () => {
    vi.mocked(ensureTrustedHostKey).mockResolvedValue({ ok: true });

    await Promise.all([
      launchHostSession(host("a")),
      launchHostSession(host("b")),
    ]);

    expect(ensureTrustedHostKey).toHaveBeenCalledTimes(2);
  });

  it("clears the mutex after completion so a second legitimate call goes through", async () => {
    vi.mocked(ensureTrustedHostKey).mockResolvedValue({ ok: true });

    await launchHostSession(host("a"));
    await launchHostSession(host("a"));

    expect(ensureTrustedHostKey).toHaveBeenCalledTimes(2);
  });

  it("saves a draft quick-connect host only after the host key is trusted", async () => {
    const persistHost = vi.fn((draft: HostRecord) => ({ ...draft, id: "saved-host" }));
    vi.mocked(ensureTrustedHostKey).mockResolvedValueOnce({ ok: false, reason: "scan-failed" });

    const rejected = await launchHostSession(host("a"), { persistHost });
    expect(rejected.ok).toBe(false);
    expect(persistHost).not.toHaveBeenCalled();

    vi.mocked(ensureTrustedHostKey).mockResolvedValueOnce({ ok: true });
    const accepted = await launchHostSession(host("a"), { persistHost });
    expect(accepted.ok).toBe(true);
    expect(persistHost).toHaveBeenCalledTimes(1);
  });

  it("opens a fresh tab only after trust when newTab is requested", async () => {
    vi.mocked(ensureTrustedHostKey).mockResolvedValue({ ok: true });
    duplicateSessionMock.mockClear();

    const result = await launchHostSession(host("a"), { newTab: true });

    expect(result).toEqual({ ok: true, tabId: "tab-new" });
    expect(duplicateSessionMock).toHaveBeenCalledTimes(1);
    expect(openSessionMock).not.toHaveBeenCalled();
  });

  it("honors a newTab request that joins an ordinary in-flight launch", async () => {
    // Quick connect Connect followed by New while the trust scan is pending:
    // the mutex used to hand the second caller the ordinary launch's promise,
    // silently dropping `newTab`, so "New" reused the host's existing tab.
    vi.mocked(ensureTrustedHostKey).mockResolvedValue({ ok: true });
    let resolveTrust: (value: { ok: true }) => void = () => undefined;
    vi.mocked(ensureTrustedHostKey).mockImplementationOnce(
      () => new Promise((resolve) => (resolveTrust = resolve as typeof resolveTrust))
    );
    duplicateSessionMock.mockClear();
    openSessionMock.mockClear();

    const ordinary = launchHostSession(host("a"));
    const joining = launchHostSession(host("a"), { newTab: true });

    // The trust scan itself stays deduplicated: one prompt for one host.
    expect(ensureTrustedHostKey).toHaveBeenCalledTimes(1);

    resolveTrust({ ok: true });
    const [first, second] = await Promise.all([ordinary, joining]);

    expect(first).toEqual({ ok: true, tabId: "tab-123" });
    // After the shared launch succeeds the host key is already trusted, so the
    // fresh-tab request runs its own (prompt-free) launch and opens a new tab.
    expect(second).toEqual({ ok: true, tabId: "tab-new" });
    expect(openSessionMock).toHaveBeenCalledTimes(1);
    expect(duplicateSessionMock).toHaveBeenCalledTimes(1);
  });

  it("returns the shared failure to a newTab joiner without opening any tab", async () => {
    // The joiner must see the in-flight launch's own result when it fails: no
    // retry loop, no tab opened, no second scan.
    vi.mocked(ensureTrustedHostKey).mockResolvedValue({ ok: true });
    let resolveTrust: (value: { ok: true } | { ok: false; reason: string }) => void =
      () => undefined;
    vi.mocked(ensureTrustedHostKey).mockImplementationOnce(
      () => new Promise((resolve) => (resolveTrust = resolve as typeof resolveTrust))
    );
    duplicateSessionMock.mockClear();
    openSessionMock.mockClear();

    const ordinary = launchHostSession(host("a"));
    const joining = launchHostSession(host("a"), { newTab: true });
    expect(ensureTrustedHostKey).toHaveBeenCalledTimes(1);

    resolveTrust({ ok: false, reason: "scan-failed" });
    const [first, second] = await Promise.all([ordinary, joining]);

    expect(first.ok).toBe(false);
    expect(second).toEqual(first);
    expect(openSessionMock).not.toHaveBeenCalled();
    expect(duplicateSessionMock).not.toHaveBeenCalled();
  });

  it("persists once when a draft caller with newTab joins an in-flight launch", async () => {
    // persistHost callers keep join semantics: the draft is saved by the
    // in-flight launch exactly once, and the joiner shares its result instead
    // of running a second launch that could persist twice.
    vi.mocked(ensureTrustedHostKey).mockResolvedValue({ ok: true });
    let resolveTrust: (value: { ok: true }) => void = () => undefined;
    vi.mocked(ensureTrustedHostKey).mockImplementationOnce(
      () => new Promise((resolve) => (resolveTrust = resolve as typeof resolveTrust))
    );
    const persistHost = vi.fn((draft: HostRecord) => ({ ...draft, id: "saved-host" }));
    duplicateSessionMock.mockClear();
    openSessionMock.mockClear();

    const first = launchHostSession(host("a"), { persistHost });
    const second = launchHostSession(host("a"), { persistHost, newTab: true });
    expect(ensureTrustedHostKey).toHaveBeenCalledTimes(1);

    resolveTrust({ ok: true });
    const [r1, r2] = await Promise.all([first, second]);

    expect(r1).toEqual({ ok: true, tabId: "tab-123" });
    expect(r2).toEqual(r1);
    expect(persistHost).toHaveBeenCalledTimes(1);
    expect(openSessionMock).toHaveBeenCalledTimes(1);
    expect(duplicateSessionMock).not.toHaveBeenCalled();
  });

  it("clears the mutex when ensureTrustedHostKey rejects", async () => {
    // A throwing trust scan used to reject out of launchHostSession. None of
    // the call sites have a try/catch, so that surfaced as an unhandled
    // rejection with nothing on screen. It now resolves with ok=false and
    // publishes the failure — see the "failure reporting" suite below.
    vi.mocked(ensureTrustedHostKey).mockRejectedValueOnce(new Error("network"));
    const failed = await launchHostSession(host("a"));
    expect(failed.ok).toBe(false);
    expect(failed.reason).toBe("trust-scan-threw");

    // Next call should not be blocked by the stuck mutex.
    vi.mocked(ensureTrustedHostKey).mockResolvedValueOnce({ ok: true });
    const result = await launchHostSession(host("a"));
    expect(result.ok).toBe(true);
  });
});

// Every connect entry point — hosts page, quick-connect, sidebar, command
// palette, welcome panel — funnels through launchHostSession. Publishing the
// failure here is what guarantees the user sees WHY the connect failed;
// previously the message was computed and then dropped into a console.warn,
// so an unreachable host produced no on-screen output at all.
describe("launchHostSession failure reporting", () => {
  beforeEach(() => {
    vi.mocked(ensureTrustedHostKey).mockReset();
    useConnectErrorStore.getState().clearConnectError();
  });

  it("refuses an SSH host with no sign-in method and offers to fix it", async () => {
    vi.mocked(ensureTrustedHostKey).mockResolvedValue({ ok: true });
    await launchHostSession({ ...host("a"), authMethod: "none" });

    expect(ensureTrustedHostKey).not.toHaveBeenCalled();
    expect(useConnectErrorStore.getState().message).toBe(
      "Choose a password or private key for host-a before connecting."
    );
    expect(useConnectErrorStore.getState().action).toEqual({
      label: "Open host",
      href: "/hosts?edit=a",
    });
  });

  it("does not offer an edit action for an unsaved draft host", async () => {
    vi.mocked(ensureTrustedHostKey).mockResolvedValue({
      ok: false,
      reason: "scan-empty",
    });

    await launchHostSession(host("a"), { persistHost: vi.fn((draft) => draft) });

    expect(useConnectErrorStore.getState().message).toBe(
      "a.example.com:22 returned no host keys to trust."
    );
    expect(useConnectErrorStore.getState().action).toBeNull();
  });

  it("publishes a scan failure to the connect-error store", async () => {
    vi.mocked(ensureTrustedHostKey).mockResolvedValue({
      ok: false,
      reason: "scan-failed",
    });

    const result = await launchHostSession(host("a"));

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("scan-failed");
    expect(useConnectErrorStore.getState().message).toBe(
      "Could not scan a.example.com:22. Check that the host is reachable and try again."
    );
    expect(useConnectErrorStore.getState().tone).toBe("error");
  });

  it("publishes a rejected fingerprint as a warning, not an error", async () => {
    vi.mocked(ensureTrustedHostKey).mockResolvedValue({
      ok: false,
      reason: "user-rejected",
    });

    const result = await launchHostSession(host("a"));

    expect(result.reason).toBe("user-rejected-fingerprint");
    expect(useConnectErrorStore.getState().tone).toBe("warning");
    expect(useConnectErrorStore.getState().message).toContain("Connection cancelled");
  });

  it("publishes a thrown trust scan instead of rejecting", async () => {
    vi.mocked(ensureTrustedHostKey).mockRejectedValue(new Error("network"));

    const result = await launchHostSession(host("a"));

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("trust-scan-threw");
    expect(useConnectErrorStore.getState().message).toContain("Could not reach");
    expect(useConnectErrorStore.getState().tone).toBe("error");
  });

  it("clears a stale failure once a connect succeeds", async () => {
    vi.mocked(ensureTrustedHostKey).mockResolvedValue({ ok: false, reason: "scan-failed" });
    await launchHostSession(host("a"));
    expect(useConnectErrorStore.getState().message).not.toBeNull();

    vi.mocked(ensureTrustedHostKey).mockResolvedValue({ ok: true });
    await launchHostSession(host("b"));

    expect(useConnectErrorStore.getState().message).toBeNull();
  });

  it("routes every failure mode through the store's reporting entry point", async () => {
    // The routing itself is the contract: `reportConnectError` is the entry
    // point that refuses an empty message, so a change that called
    // `setConnectError` directly from production would render a blank banner.
    // Nothing else in the suite distinguishes the two, so every branch that
    // reports a failure is pinned here.
    const cases: Array<{
      setup: () => void;
      message: string;
      tone: "error" | "warning";
      /** The action the banner offers, when the failure needs one. */
      action?: { label: string; href: string };
    }> = [
      {
        setup: () => vi.mocked(ensureTrustedHostKey).mockRejectedValue(new Error("network down")),
        message: "Could not reach a.example.com:22. Check that the host is reachable and try again.",
        tone: "error",
      },
      {
        setup: () =>
          vi.mocked(ensureTrustedHostKey).mockResolvedValue({ ok: false, reason: "user-rejected" }),
        message: "Connection cancelled — host key for host-a was not trusted.",
        tone: "warning",
      },
      {
        setup: () =>
          vi.mocked(ensureTrustedHostKey).mockResolvedValue({ ok: false, reason: "scan-failed" }),
        message: "Could not scan a.example.com:22. Check that the host is reachable and try again.",
        tone: "error",
        action: { label: "Open host", href: "/hosts?edit=a" },
      },
      {
        setup: () =>
          vi.mocked(ensureTrustedHostKey).mockResolvedValue({ ok: false, reason: "scan-empty" }),
        message: "a.example.com:22 returned no host keys to trust.",
        tone: "error",
        action: { label: "Open host", href: "/hosts?edit=a" },
      },
      {
        setup: () =>
          vi.mocked(ensureTrustedHostKey).mockResolvedValue({
            ok: false,
            reason: "user-non-interactive",
          }),
        message:
          "Could not prompt for the host key of host-a. Open the host from the Hosts page to approve it.",
        tone: "error",
        // The user has to approve a key on the host: the banner takes them
        // there rather than only naming the problem.
        action: { label: "Open host", href: "/hosts?edit=a" },
      },
      {
        // The defensive fall-through for a reason ensureTrustedHostKey does
        // not produce; it still has to report through the same entry point.
        setup: () =>
          vi.mocked(ensureTrustedHostKey).mockResolvedValue({
            ok: false,
            reason: "policy-allows-unknown",
          }),
        message: "Connection cancelled.",
        tone: "warning",
      },
    ];

    for (const { setup, message, tone, action } of cases) {
      vi.mocked(reportConnectError).mockClear();
      setup();

      await launchHostSession(host("a"));

      expect(reportConnectError).toHaveBeenCalledTimes(1);
      expect(reportConnectError).toHaveBeenCalledWith(message, tone, action ?? null);
    }
  });
});
