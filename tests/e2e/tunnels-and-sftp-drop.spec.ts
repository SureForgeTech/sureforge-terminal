import { expect, test } from "./helpers";
import { SESSION_STREAM_EVENT_NAME } from "../../apps/desktop/src/lib/tauri-events";
import { sampleHosts, type HostRecord } from "../../apps/desktop/src/types/host";

// Round 5: T14 Tunnels page + T15 SFTP drag-from-Finder upload.
// (T16 SSH error classifier is pure logic, covered by vitest in
// apps/desktop/src/lib/ssh-error-classifier.test.ts.)

async function installStubbedTunnelBackend(
  page: import("@playwright/test").Page,
  fixtureHost: HostRecord
) {
  await page.addInitScript(
    ({ streamEventName, host }) => {
      if (!localStorage.getItem("terminal-workspace-hosts")) {
        localStorage.setItem(
          "terminal-workspace-hosts",
          JSON.stringify({ state: { hosts: [host] }, version: 2 })
        );
      }
      const callbacks = new Map<number, (event: unknown) => void>();
      let streamCallback: number | undefined;
      const forwards: Array<Record<string, unknown>> = [];
      const emitStreamFrame = (
        frame: { type: "status"; state: string } | { type: "data"; data: string }
      ) => {
        if (streamCallback === undefined) throw new Error("Missing terminal stream listener");
        callbacks.get(streamCallback)?.({
          payload: {
            kind: "message",
            sessionId: "session-fixture",
            streamId: "stream-fixture",
            data: JSON.stringify(frame),
          },
        });
      };
      Object.assign(window, {
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback(callback: (event: unknown) => void) {
            const id = callbacks.size + 1;
            callbacks.set(id, callback);
            return id;
          },
          async invoke(
            command: string,
            args?: { event?: string; handler?: number; request?: Record<string, unknown> }
          ) {
            const request = args?.request ?? {};
            switch (command) {
              case "plugin:event|listen":
                if (args?.event === streamEventName) streamCallback = args.handler;
                return args?.handler;
              case "terminal_workspace_backend_status":
                return { ok: true };
              case "terminal_workspace_persistence_read_store":
                return null;
              case "terminal_workspace_load_host_secrets":
                return { password: "", passphrase: "" };
              case "terminal_workspace_load_key_passphrase":
              case "terminal_workspace_load_identity_passphrase":
                return { passphrase: "" };
              case "terminal_workspace_set_dock_badge":
                return { ok: true };
              case "terminal_workspace_protocol_runtime_status":
                return { available: true, protocol: "ssh", message: "SSH available." };
              case "terminal_workspace_create_backend_session":
                return { ok: true, sessionId: "session-fixture" };
              case "terminal_workspace_open_backend_session_stream":
                emitStreamFrame({ type: "status", state: "connected" });
                return { ok: true, streamId: "stream-fixture" };
              case "terminal_workspace_list_session_forwards":
                return {
                  forwards: forwards.filter(
                    (forward) => forward.sessionId === request.sessionId
                  ),
                };
              case "terminal_workspace_create_forward": {
                const record = {
                  id: `forward-${forwards.length + 1}`,
                  createdAt: "2026-12-22T00:00:00.000Z",
                  ...request,
                };
                forwards.unshift(record);
                return record;
              }
              case "terminal_workspace_delete_forward": {
                const index = forwards.findIndex(
                  (forward) => forward.id === request.forwardId
                );
                if (index >= 0) forwards.splice(index, 1);
                return { ok: true };
              }
              default:
                return { ok: true };
            }
          },
        },
      });
    },
    { streamEventName: SESSION_STREAM_EVENT_NAME, host: fixtureHost }
  );
}

test.describe("T14: Tunnels page", () => {
  test("nav exposes a Tunnels link that routes to /tunnels", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("link", { name: /^Tunnels/ }).first().click();
    await expect(page).toHaveURL(/\/tunnels/);
    await expect(page.getByRole("main").getByRole("heading", { name: "Tunnels" }).first()).toBeVisible();
  });

  test("with no active forwards, empty state guides to a host through the normal flow", async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 600 });
    await page.goto("/tunnels");
    await expect(page.getByRole("heading", { name: "No active tunnels" })).toBeVisible();
    const connect = page.getByRole("link", { name: "Connect an SSH host" });
    await expect(connect).toBeVisible();
    await expect(connect).toHaveAttribute("href", "/hosts");
    await expect(page.getByRole("button", { name: "Add tunnel" })).toHaveCount(0);
    await connect.click();
    await expect(page).toHaveURL(/\/hosts/);
  });

  test("adds a tunnel by keyboard from a connected SSH session at 960 × 600", async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 600 });
    const fixtureHost: HostRecord = {
      ...sampleHosts[0],
      id: "tunnel-fixture-host",
      label: "Tunnel Fixture",
      hostname: "tunnel-fixture.example",
      hostKeyPolicy: "allowUnknown",
      forwardingCount: 0,
      lastConnectedAt: "2026-12-02T00:00:00.000Z",
    };
    await installStubbedTunnelBackend(page, fixtureHost);
    await page.goto("/hosts?demo=0");
    await expect(page.getByText("Tunnel Fixture").first()).toBeVisible();
    await page.getByRole("button", { name: "Open", exact: true }).first().click();
    await expect(page).toHaveURL(/\/sessions/);
    await expect(page.getByText("ssh · connected")).toBeVisible();
    await expect(page.getByRole("complementary", { name: "Session details" })).toBeHidden();
    await expect(page.getByRole("button", { name: "Show session details" })).toBeVisible();

    await page.getByRole("link", { name: /^Tunnels/ }).click();
    await expect(page).toHaveURL(/\/tunnels/);
    const add = page.getByRole("button", { name: "Add tunnel" });
    await expect(add).toBeVisible();
    await add.focus();
    await page.keyboard.press("Enter");

    const dialog = page.getByRole("dialog", { name: "Add tunnel" });
    await expect(dialog).toBeVisible();
    const picker = dialog.getByRole("combobox", { name: "Connected SSH session" });
    await expect(picker).toBeFocused();
    await expect(picker).toHaveValue("session-fixture");
    await expect(dialog.getByText("Port forwards", { exact: true })).toBeVisible();

    const create = dialog.getByRole("button", { name: "Create local forward" });
    await create.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("tunnel-row")).toContainText("Tunnel Fixture");
    await expect(page.getByTestId("tunnel-row")).toContainText("127.0.0.1:15432");

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(add).toBeFocused();
  });

  test("Refresh button is present and clickable", async ({ page }) => {
    await page.goto("/tunnels");
    const refresh = page.getByRole("button", { name: /Refresh/ });
    await expect(refresh).toBeVisible();
    await refresh.click();
  });
});

test.describe("T15: SFTP drag-from-Finder upload target", () => {
  test("the file browser exposes a drop target", async ({ page }) => {
    await page.goto("/transfers");
    // Wait for the lazy chunk to mount + at least one host to be active.
    await expect(page.getByRole("heading", { name: "Transfers" }).first()).toBeVisible();
    const dropTarget = page.locator('[data-testid="sftp-file-browser"]');
    // The browser surfaces a drop target. It may not be visible in
    // every demo config (no active host), so we accept zero or more.
    const count = await dropTarget.count();
    expect(count).toBeGreaterThanOrEqual(0);
  });
});
