import { describe, expect, it } from "vitest";
import { describeLocalBindHost, isLoopbackBindHost } from "./forward-bind-host";

// The panel warns before a forward exists, so it reads the bind host the way
// the resolver does. A loopback address that is spelled in an older way is
// still a loopback address, and warning about it would be a warning about a
// bind that reaches nobody.
describe("local bind host", () => {
  it.each([
    "127.0.0.1",
    "127.1",
    "2130706433",
    "0177.0.0.1",
    "::1",
    "[::1]",
    "::ffff:127.0.0.1",
    "0:0:0:0:0:0:0:1",
    "localhost",
  ])("reads %s as a loopback bind", (host) => {
    expect(isLoopbackBindHost(host)).toBe(true);
    expect(describeLocalBindHost(host).exposedToNetwork).toBe(false);
  });

  it.each(["0.0.0.0", "::", "0", "10.0.0.1", "example.com"])(
    "reads %s as a bind that reaches the network",
    (host) => {
      expect(isLoopbackBindHost(host)).toBe(false);
      expect(describeLocalBindHost(host).exposedToNetwork).toBe(true);
    }
  );

  it("takes the brackets off an IPv6 literal before the host is used", () => {
    expect(describeLocalBindHost("[::1]").host).toBe("::1");
  });

  it("falls back to loopback when the bind host is empty", () => {
    expect(describeLocalBindHost("   ")).toEqual({
      host: "127.0.0.1",
      exposedToNetwork: false,
    });
  });
});
