// #490: the environment variables the app shipped under, and the current
// names added alongside them.
//
// The `TERMSNIP_*` names are a public surface — a user configures the
// backend port, the auth token and the state directory through them — so the
// legacy spelling has to keep working. The `TERM_WORKSPACE_*` spelling is
// the current one and wins when both are set, so a user who migrates their
// environment does not silently keep the old value.

import { describe, expect, it } from "vitest";

import { envWithLegacyAlias } from "../../apps/desktop/server/env-aliases.mjs";

describe("environment variable aliases", () => {
  it("reads the legacy name when it is the only one set", () => {
    expect(
      envWithLegacyAlias({ TERMSNIP_BACKEND_PORT: "8790" }, "TERM_WORKSPACE_BACKEND_PORT", "TERMSNIP_BACKEND_PORT")
    ).toBe("8790");
  });

  it("reads the current name when it is the only one set", () => {
    expect(
      envWithLegacyAlias(
        { TERM_WORKSPACE_BACKEND_PORT: "9000" },
        "TERM_WORKSPACE_BACKEND_PORT",
        "TERMSNIP_BACKEND_PORT"
      )
    ).toBe("9000");
  });

  it("prefers the current name when both are set", () => {
    expect(
      envWithLegacyAlias(
        { TERM_WORKSPACE_BACKEND_PORT: "9000", TERMSNIP_BACKEND_PORT: "8790" },
        "TERM_WORKSPACE_BACKEND_PORT",
        "TERMSNIP_BACKEND_PORT"
      )
    ).toBe("9000");
  });

  it("reports nothing when neither is set", () => {
    expect(
      envWithLegacyAlias({}, "TERM_WORKSPACE_BACKEND_PORT", "TERMSNIP_BACKEND_PORT")
    ).toBeUndefined();
  });

  it("treats a blank value as unset, so the legacy name still shows through", () => {
    // A blank value in .env is a placeholder, not an override (see
    // scripts/load-env.sh), so it must not shadow the name that does carry
    // a value.
    expect(
      envWithLegacyAlias(
        { TERM_WORKSPACE_BACKEND_PORT: "", TERMSNIP_BACKEND_PORT: "8790" },
        "TERM_WORKSPACE_BACKEND_PORT",
        "TERMSNIP_BACKEND_PORT"
      )
    ).toBe("8790");
  });

  it("does not read a variable that is not a string", () => {
    expect(
      envWithLegacyAlias(
        { TERM_WORKSPACE_BACKEND_PORT: 8790, TERMSNIP_BACKEND_PORT: "8790" },
        "TERM_WORKSPACE_BACKEND_PORT",
        "TERMSNIP_BACKEND_PORT"
      )
    ).toBe("8790");
  });
});
