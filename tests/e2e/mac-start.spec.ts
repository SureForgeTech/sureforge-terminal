import { capture, expect, test } from "./helpers";
import { SESSION_STREAM_EVENT_NAME } from "../../apps/desktop/src/lib/tauri-events";

// The Mac app starts at a shell prompt and draws terminals with the graphics
// chip. A disposable IPC stub stands in for the native side; the terminal, its
// renderer and the session adapter are the real ones.

// Chromium only offers WebGL without a graphics chip when it is asked to.
test.use({ launchOptions: { args: ["--enable-unsafe-swiftshader"] } });

async function stubMacApp(page: import("@playwright/test").Page) {
  await page.addInitScript((streamEventName) => {
    sessionStorage.setItem("terminal-workspace-demo", "0");
    const callbacks = new Map<number, (event: unknown) => void>();
    const created: unknown[] = [];
    let stream: number | undefined;
    const emit = (frame: object) =>
      callbacks.get(stream ?? -1)?.({
        payload: { kind: "message", sessionId: "fixture", streamId: "fixture", data: JSON.stringify(frame) },
      });
    Object.assign(window, {
      createdSessions: created,
      emitTerminalOutput: (data: string) => emit({ type: "data", data }),
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback(callback: (event: unknown) => void) {
          callbacks.set(callbacks.size + 1, callback);
          return callbacks.size;
        },
        async invoke(command: string, args?: { event?: string; handler?: number; request?: { store?: string; payload?: string } }) {
          const savedStore = `native-store:${args?.request?.store}`;
          switch (command) {
            case "terminal_workspace_persistence_read_store":
              return localStorage.getItem(savedStore);
            case "terminal_workspace_persistence_write_store":
              localStorage.setItem(savedStore, args?.request?.payload ?? "");
              return undefined;
            case "plugin:event|listen":
              if (args?.event === streamEventName) stream = args.handler;
              return args?.handler;
            case "terminal_workspace_protocol_runtime_status":
              return { available: true, protocol: "localShell", message: "Local shell available." };
            case "terminal_workspace_create_backend_session":
              created.push(args?.request);
              return { ok: true, sessionId: "fixture" };
            case "terminal_workspace_list_session_forwards":
              return { forwards: [] };
            case "terminal_workspace_open_backend_session_stream":
              emit({ type: "status", state: "connected" });
              return { ok: true, streamId: "fixture" };
            default:
              return { ok: true };
          }
        },
      },
    });
  }, SESSION_STREAM_EVENT_NAME);
}

const createdCount = (page: import("@playwright/test").Page) =>
  page.evaluate(() => (Reflect.get(window, "createdSessions") as unknown[]).length);

test("starts at a shell prompt that takes the keyboard, with nothing printed above it", async ({ page }) => {
  await stubMacApp(page);
  await page.goto("/");
  await expect(page.getByText("localShell · connected")).toBeVisible();
  await expect(page).toHaveURL(/\/sessions/);
  await expect(page.getByRole("tab")).toHaveCount(1);
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  expect(await createdCount(page)).toBe(1);

  await expect(page.getByText("Terminal Workspace session for")).toHaveCount(0);
  await page.evaluate(() =>
    Reflect.get(window, "emitTerminalOutput")("\u001b[32m~/work\u001b[0m $ ls\r\nREADME.md  src  tests\r\n\u001b[32m~/work\u001b[0m $ ")
  );
  await capture(page, "mac-start.png");

  // Starting again brings the same tab back instead of adding another.
  await page.goto("/");
  await expect(page.getByText("localShell · connected")).toBeVisible();
  await expect(page.getByRole("tab")).toHaveCount(1);
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();

  // The tab menu takes the keyboard from the terminal and gives it back.
  await page.getByRole("tab").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Close", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu", { name: "Tab actions" })).toHaveCount(0);
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();

  // A tab opened from the menu takes the keyboard like any other new tab.
  await page.getByRole("tab").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Duplicate" }).click();
  await expect(page.getByRole("tab")).toHaveCount(2);
  await expect(page.locator("[data-active-terminal] .xterm-helper-textarea")).toBeFocused();
});

test("starts on the host list when that is what the person chose", async ({ page }) => {
  await stubMacApp(page);
  await page.addInitScript(() => {
    localStorage.setItem("terminal-workspace-app", JSON.stringify({ state: { openTerminalOnLaunch: false }, version: 6 }));
  });
  await page.goto("/");
  await expect(page).toHaveURL(/\/hosts/);
  await expect(page.getByRole("tab")).toHaveCount(0);
  expect(await createdCount(page)).toBe(0);
});

test("draws on a canvas and falls back to page text when the graphics context is lost", async ({ page }) => {
  await stubMacApp(page);
  await page.goto("/");
  await expect(page.getByText("localShell · connected")).toBeVisible();
  const canvases = page.locator(".xterm-screen > canvas");
  const rows = page.locator(".xterm-rows");
  await expect(canvases).not.toHaveCount(0);
  await expect(rows).toHaveCount(0);

  await page.evaluate(() => Reflect.get(window, "emitTerminalOutput")("drawn-before-the-loss\r\n"));
  const lost = await canvases.evaluateAll((elements) =>
    elements.some((element) => {
      const extension = (element as HTMLCanvasElement).getContext("webgl2")?.getExtension("WEBGL_lose_context");
      extension?.loseContext();
      return Boolean(extension);
    })
  );
  expect(lost).toBe(true);

  // The renderer waits three seconds for the context to come back.
  await expect(rows).toContainText("drawn-before-the-loss", { timeout: 10_000 });
  await expect(canvases).toHaveCount(0);
  await page.evaluate(() => Reflect.get(window, "emitTerminalOutput")("still-working\r\n"));
  await expect(rows).toContainText("still-working");
});

test("a hidden terminal gives its canvas up and gets it back", async ({ page }) => {
  await stubMacApp(page);
  await page.goto("/");
  await expect(page.getByText("localShell · connected")).toBeVisible();
  const canvases = page.locator(".xterm-screen > canvas");
  await expect(canvases).not.toHaveCount(0);
  await page.getByRole("link", { name: /^Hosts —/ }).click();
  await expect(canvases).toHaveCount(0);
  await page.getByRole("link", { name: /^Sessions —/ }).click();
  await expect(canvases).not.toHaveCount(0);
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
});
