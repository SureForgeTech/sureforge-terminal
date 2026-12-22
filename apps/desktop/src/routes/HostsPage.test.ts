import { describe, expect, it } from "vitest";
import { sampleHosts } from "../types/host";
import type { IdentityRecord } from "../types/identity";
import { findQuickConnectHost, parseQuickConnect } from "./HostsPage";

it("imports successfully", async () => {
  const mod = await import("./HostsPage");
  expect(mod).toBeDefined();
});

describe("parseQuickConnect", () => {
  it("parses user@host with a -p port flag", () => {
    expect(parseQuickConnect("deploy@quick.example.com -p 2200")).toEqual({
      status: "ready",
      target: { username: "deploy", hostname: "quick.example.com", port: "2200" },
    });
  });

  it("accepts an ssh prefix and -p before the destination", () => {
    expect(parseQuickConnect("ssh -p 2200 deploy@quick.example.com")).toEqual({
      status: "ready",
      target: { username: "deploy", hostname: "quick.example.com", port: "2200" },
    });
    expect(parseQuickConnect("ssh deploy@quick.example.com")).toEqual({
      status: "ready",
      target: { username: "deploy", hostname: "quick.example.com", port: "22" },
    });
  });

  it("keeps a typed username and inline port", () => {
    expect(parseQuickConnect("ops@bastion.example.com:2222")).toEqual({
      status: "ready",
      target: { username: "ops", hostname: "bastion.example.com", port: "2222" },
    });
  });

  it("keeps bracketed IPv6 addresses whole with a port", () => {
    expect(parseQuickConnect("ops@[2001:db8::1]:2222")).toEqual({
      status: "ready",
      target: { username: "ops", hostname: "2001:db8::1", port: "2222" },
    });
    expect(parseQuickConnect("ops@2001:db8::1 -p 2200")).toEqual({
      status: "ready",
      target: { username: "ops", hostname: "2001:db8::1", port: "2200" },
    });
  });

  it("does not assume a username for a bare host", () => {
    // Regression: the parser used to fall back to "root", which silently
    // connected as the wrong account. A bare host now yields no username
    // the caller must refuse to connect with.
    expect(parseQuickConnect("bastion.example.com")).toEqual({
      status: "needs-username",
      target: { username: "", hostname: "bastion.example.com", port: "22" },
    });
  });

  it("keeps the username empty when only the @ is typed", () => {
    expect(parseQuickConnect("@bastion.example.com")).toEqual({
      status: "needs-username",
      target: { username: "", hostname: "bastion.example.com", port: "22" },
    });
  });

  it("treats blank input as empty", () => {
    expect(parseQuickConnect("")).toEqual({ status: "empty" });
    expect(parseQuickConnect("   ")).toEqual({ status: "empty" });
  });

  it("rejects invalid ports instead of accepting them", () => {
    for (const input of [
      "deploy@host -p 0",
      "deploy@host -p 65536",
      "deploy@host -p abc",
      "deploy@host:99999",
      "deploy@host:",
      "deploy@host -p",
    ]) {
      expect(parseQuickConnect(input).status).toBe("invalid");
    }
  });

  it("rejects unsupported options and trailing arguments", () => {
    expect(parseQuickConnect("deploy@host -J jump.example.com")).toEqual({
      status: "invalid",
      message:
        'Unsupported option "-J". Quick Connect accepts only -p for the port.',
    });
    expect(parseQuickConnect("deploy@host extra")).toEqual({
      status: "invalid",
      message: 'Unexpected argument "extra". Enter one destination, for example user@host.',
    });
  });

  it("rejects malformed IPv6 addresses", () => {
    expect(parseQuickConnect("deploy@host:22:33").status).toBe("invalid");
    expect(parseQuickConnect("deploy@[not-ipv6]:22").status).toBe("invalid");
    expect(parseQuickConnect("deploy@[dead]:22").status).toBe("invalid");
    expect(parseQuickConnect("deploy@[:::]:22").status).toBe("invalid");
    expect(parseQuickConnect("deploy@[::ffff:192.0.2.1]:22").status).toBe("ready");
  });

  it("rejects unsupported characters in the username", () => {
    expect(parseQuickConnect("ssh://deploy@host").status).toBe("invalid");
    expect(parseQuickConnect("bad/name@host").status).toBe("invalid");
  });

  it("rejects two port forms instead of dropping one", () => {
    expect(parseQuickConnect("deploy@host:2222 -p 2200")).toEqual({
      status: "invalid",
      message: "Port is specified twice (host:port and -p). Use one port form.",
    });
  });

  it("returns a clear error when there is no hostname", () => {
    expect(parseQuickConnect("deploy@")).toEqual({
      status: "invalid",
      message: "Add a hostname after @, for example deploy@example.com.",
    });
    expect(parseQuickConnect("ssh")).toEqual({
      status: "invalid",
      message: "Enter a destination after ssh, for example user@host.",
    });
  });
});

describe("findQuickConnectHost", () => {
  it("reuses an exact saved target and ignores separate profiles", () => {
    const hosts = [
      { ...sampleHosts[0]!, id: "one", hostname: "quick.example.com", username: "deploy", port: 22, authMethod: "password" as const },
      { ...sampleHosts[0]!, id: "two", hostname: "quick.example.com", username: "deploy", port: 2200, authMethod: "privateKey" as const },
      { ...sampleHosts[0]!, id: "three", hostname: "other.example.com", username: "deploy", port: 22, authMethod: "privateKey" as const },
    ];

    const match = findQuickConnectHost(hosts, {
      username: "deploy",
      hostname: "QUICK.example.com",
      port: "22",
    });

    expect(match?.id).toBe("one");
  });

  it("matches the username an identity supplies to the live connection", () => {
    const identity: IdentityRecord = {
      id: "identity-1",
      label: "Deploy",
      username: "newuser",
      authMethod: "privateKey",
      privateKeyPath: "~/.ssh/id_ed25519",
      hasPassphrase: false,
      comment: "",
      source: "imported",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const host = {
      ...sampleHosts[0]!,
      id: "bound",
      hostname: "quick.example.com",
      username: "olduser",
      port: 22,
      identityId: identity.id,
    };

    expect(
      findQuickConnectHost(
        [host],
        { username: "newuser", hostname: "quick.example.com", port: "22" },
        [identity]
      )?.id
    ).toBe("bound");
    expect(
      findQuickConnectHost(
        [host],
        { username: "olduser", hostname: "quick.example.com", port: "22" },
        [identity]
      )
    ).toBeUndefined();
  });

  it("never reuses a saved host of another protocol", () => {
    const sshHost = {
      ...sampleHosts[0]!,
      id: "ssh-one",
      hostname: "quick.example.com",
      username: "deploy",
      port: 22,
      protocol: "ssh" as const,
      authMethod: "password" as const,
    };

    expect(
      findQuickConnectHost(
        [sshHost],
        { username: "deploy", hostname: "quick.example.com", port: "22" },
        [],
        "mosh"
      )
    ).toBeUndefined();
    expect(
      findQuickConnectHost(
        [sshHost],
        { username: "deploy", hostname: "quick.example.com", port: "22" },
        [],
        "ssh"
      )?.id
    ).toBe("ssh-one");
  });

  it("prefers a saved profile with a real sign-in method", () => {
    const hosts = [
      { ...sampleHosts[0]!, id: "manual", hostname: "quick.example.com", username: "deploy", port: 22, authMethod: "none" as const },
      { ...sampleHosts[0]!, id: "real", hostname: "quick.example.com", username: "deploy", port: 22, authMethod: "password" as const },
    ];

    const match = findQuickConnectHost(hosts, {
      username: "deploy",
      hostname: "quick.example.com",
      port: "22",
    });

    expect(match?.id).toBe("real");
  });
});
