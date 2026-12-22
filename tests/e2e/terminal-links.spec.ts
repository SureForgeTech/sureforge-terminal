import { expect, test } from "./helpers";
import { SESSION_STREAM_EVENT_NAME } from "../../apps/desktop/src/lib/tauri-events";

test("a link in terminal output asks first and opens only the address shown", async ({ page }) => {
  await page.addInitScript((streamEventName) => {
    const callbacks = new Map<number, (event: unknown) => void>();
    const opened: unknown[] = [];
    let streamCallback: number | undefined;
    const emit = (frame: object) => {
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
      openedLinks: opened,
      emitTerminalOutput: (data: string) => emit({ type: "data", data }),
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback(callback: (event: unknown) => void) {
          callbacks.set(callbacks.size + 1, callback);
          return callbacks.size;
        },
        async invoke(command: string, args?: { event?: string; handler?: number; request?: unknown }) {
          switch (command) {
            case "plugin:event|listen":
              if (args?.event === streamEventName) streamCallback = args.handler;
              return args?.handler;
            case "terminal_workspace_protocol_runtime_status":
              return { available: true, protocol: "localShell", message: "Local shell available." };
            case "terminal_workspace_create_backend_session":
              return { ok: true, sessionId: "session-fixture" };
            case "terminal_workspace_list_session_forwards":
              return { forwards: [] };
            case "terminal_workspace_open_backend_session_stream":
              emit({ type: "status", state: "connected" });
              return { ok: true, streamId: "stream-fixture" };
            case "terminal_workspace_open_web_link":
              opened.push(args?.request);
              return null;
            default:
              return { ok: true };
          }
        },
      },
    });
  }, SESSION_STREAM_EVENT_NAME);
  await page.goto("/sessions");
  await page.getByRole("button", { name: "Open local terminal", exact: true }).click();
  await expect(page.getByText("localShell · connected")).toBeVisible();

  const osc = (address: string, text: string) => `\u001b]8;;${address}\u0007${text}\u001b]8;;\u0007`;
  await page.evaluate(
    (data) => Reflect.get(window, "emitTerminalOutput")(data),
    `\u001b[2J\u001b[H${osc("https://example.com/real", "https://safe.example")}\r\n${osc("file:///etc/passwd", "open-a-file")}\r\n`
  );
  const opened = () => page.evaluate(() => Reflect.get(window, "openedLinks"));
  const dialog = page.getByRole("dialog", { name: "Open this link?" });
  const clickLink = async (text: string) => {
    const row = page.locator(".xterm-rows > div").filter({ hasText: text });
    await row.hover({ position: { x: 20, y: 6 } });
    await row.click({ position: { x: 22, y: 6 } });
  };

  await clickLink("safe.example");
  await expect(dialog.getByLabel("Link address")).toHaveText("https://example.com/real");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  expect(await opened()).toEqual([]);

  await clickLink("open-a-file");
  await expect(dialog).toBeHidden();

  await clickLink("safe.example");
  await dialog.getByRole("button", { name: "Open in browser" }).click();
  await expect(dialog).toBeHidden();
  expect(await opened()).toEqual([{ address: "https://example.com/real" }]);
});
