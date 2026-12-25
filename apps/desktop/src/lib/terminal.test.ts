import { expect, it } from "vitest";

it("introduces a simulated session as one", async () => {
  const { buildTerminalIntro } = await import("./terminal");
  const lines = buildTerminalIntro(
    { hostname: "demo.example.com", label: "Demo", port: 22, protocol: "ssh", username: "demo" },
    true,
    { demoModeEnabled: true }
  );
  expect(lines.join("\n")).toContain("demo transport ready");
});
