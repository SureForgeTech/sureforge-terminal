import { expect, primaryShortcut, test } from "./helpers";
import { SESSION_STREAM_EVENT_NAME } from "../../apps/desktop/src/lib/tauri-events";

// #756: command marks from the shell (OSC 133) drive jump navigation and a
// failure mark. The disposable IPC stub keeps the real xterm and session
// adapter, so the marks travel the same path as live output.

async function openStubbedTerminal(page: import("@playwright/test").Page) {
  await page.addInitScript((streamEventName) => {
    Object.defineProperty(navigator, "platform", { value: "MacIntel" });
    const callbacks = new Map<number, (event: unknown) => void>();
    let streamCallback: number | undefined;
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
      emitTerminalOutput: (data: string) => emitStreamFrame({ type: "data", data }),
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
          args?: { event?: string; handler?: number; request?: { data?: string; count?: number } }
        ) {
          switch (command) {
            case "plugin:event|listen":
              if (args?.event === streamEventName) streamCallback = args.handler;
              return args?.handler;
            case "terminal_workspace_set_dock_badge":
              return { ok: true };
            case "terminal_workspace_protocol_runtime_status":
              return { available: true, protocol: "localShell", message: "Local shell available." };
            case "terminal_workspace_create_backend_session":
              return { ok: true, sessionId: "session-fixture" };
            case "terminal_workspace_list_session_forwards":
              return { forwards: [] };
            case "terminal_workspace_open_backend_session_stream":
              emitStreamFrame({ type: "status", state: "connected" });
              return { ok: true, streamId: "stream-fixture" };
            case "terminal_workspace_send_backend_session_stream":
              return { ok: true };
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
}

const mark = (directive: string) => `\u001b]133;${directive}\u0007`;

test("a failed command gets a labelled margin mark", async ({ page }) => {
  await openStubbedTerminal(page);
  const emit = (data: string) =>
    page.evaluate((value) => Reflect.get(window, "emitTerminalOutput")(value), data);

  await emit(`${mark("A")}prompt$ ${mark("B")}false\r\n`);
  await emit(mark("C"));
  await emit(mark("D;1"));

  await expect(page.getByLabel("Command failed with exit code 1")).toBeVisible();

  // A successful command is not marked.
  await emit(`${mark("A")}prompt$ ${mark("B")}true\r\n${mark("C")}${mark("D;0")}`);
  await expect(page.getByLabel(/^Command failed/)).toHaveCount(1);
});

test("the previous and next command jumps are on the keyboard and the menu", async ({
  page,
}) => {
  await openStubbedTerminal(page);
  const emit = (data: string) =>
    page.evaluate((value) => Reflect.get(window, "emitTerminalOutput")(value), data);

  await emit(`${mark("A")}prompt$ ${mark("B")}first\r\n${mark("C")}`);
  await emit(Array.from({ length: 80 }, (_, index) => `line ${index}\r\n`).join(""));
  await emit(`${mark("D;0")}${mark("A")}prompt$ ${mark("B")}second\r\n${mark("C")}`);
  await emit(Array.from({ length: 80 }, () => "more\r\n").join(""));
  await emit(`${mark("D;0")}${mark("A")}prompt$ `);

  const viewport = page.locator(".xterm-viewport");
  const scrollTop = () => viewport.evaluate((element) => element.scrollTop);
  const atBottom = () =>
    viewport.evaluate((element) => element.scrollTop >= element.scrollHeight - element.clientHeight - 1);
  // Wait for the queued output to render AND to stop growing: while a write
  // is still being parsed the terminal snaps back to the bottom, which would
  // undo a jump made in the middle of it.
  await expect.poll(atBottom).toBe(true);
  let lastHeight = -1;
  await expect
    .poll(
      async () => {
        const height = await viewport.evaluate((element) => element.scrollHeight);
        const stable = height === lastHeight;
        lastHeight = height;
        return stable;
      },
      { intervals: [300], timeout: 10_000 }
    )
    .toBe(true);
  const { top, max } = await viewport.evaluate((element) => ({
    top: element.scrollTop,
    max: element.scrollHeight - element.clientHeight,
  }));
  expect(max).toBeGreaterThan(0);
  // Start from the bottom, so "moved up" below means the jump did it.
  expect(top).toBe(max);

  const input = page.locator(".xterm-helper-textarea");
  await input.focus();
  // The marks are parsed from the queued writes, so a press can arrive
  // before the first record exists. Repeating the jump inside the poll is
  // safe (it keeps moving up) and removes that race.
  await expect
    .poll(async () => {
      await input.press(primaryShortcut("ArrowUp"));
      return scrollTop();
    })
    .toBeLessThan(max);

  await expect
    .poll(async () => {
      await input.press(primaryShortcut("ArrowDown"));
      return scrollTop();
    })
    .toBe(max);

  // The same jumps are in the terminal's right-click menu.
  await page.locator(".xterm-screen").click({ button: "right" });
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: "Previous command" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Next command" })).toBeVisible();
});
