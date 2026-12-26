import { drawTerminalsAsText, expect, test } from "./helpers";
import { SESSION_STREAM_EVENT_NAME } from "../../apps/desktop/src/lib/tauri-events";

// #726: one OpenCode conversation, opened through Agent sessions, keeps its
// terminal and its stream while another page is on top.
//
// The Sandbox itself is not here: the native bridge is replaced with a
// disposable IPC stub, so this covers the app's own wiring — input, paste,
// resize, redraw, and the app shortcuts — and says nothing about a live
// OpenCode TUI, a guest or the packaged app.
//
// The page is told it is a Mac, so the app's own shortcuts are the Mac ones.
// The keys below are written out rather than taken from the test host's
// platform, so the same checks run on a Linux CI runner and on a Mac.

interface Resize {
  cols: number;
  rows: number;
}

const conversation = (sessionId: string, title: string, directory: string, branch: string) => ({
  sessionId,
  title,
  directory,
  repository: "owner/project",
  branch,
});

/**
 * A disposable native bridge. It records what the app sends, and lets the
 * test push output back through the session stream.
 */
async function stubSandboxBridge(page: import("@playwright/test").Page) {
  const inputBytes: string[] = [];
  const resizes: Resize[] = [];
  const launchedHosts: Array<Record<string, unknown>> = [];
  let openedStreams = 0;

  await page.exposeFunction("recordTerminalInput", (data: string) => {
    inputBytes.push(data);
  });
  await page.exposeFunction("recordTerminalResize", (size: Resize) => {
    resizes.push(size);
  });
  await page.exposeFunction("recordTerminalLaunch", (host: Record<string, unknown>) => {
    launchedHosts.push(host);
  });
  await page.exposeFunction("recordTerminalStreamOpen", () => {
    openedStreams += 1;
  });

  await page.addInitScript((streamEventName) => {
    Object.defineProperty(navigator, "platform", { value: "MacIntel" });
    const callbacks = new Map<number, (event: unknown) => void>();
    let stream: number | undefined;
    const emit = (frame: object) =>
      callbacks.get(stream ?? -1)?.({
        payload: {
          kind: "message",
          sessionId: "session-fixture",
          streamId: "stream-fixture",
          data: JSON.stringify(frame),
        },
      });
    // The properties are set one by one rather than through a single
    // Object.assign: the reply below is parsed with JSON.parse, and the
    // Semgrep rule javascript.lang.security.insecure-object-assign (a taint
    // rule from JSON.parse to Object.assign) flags an Object.assign that
    // holds that parse. One assignment per property keeps the parse out of
    // an Object.assign argument.
    const stub = window as unknown as Record<string, unknown>;
    stub.emitTerminalOutput = (data: string) => emit({ type: "data", data });
    stub.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    stub.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" } },
      transformCallback(callback: (event: unknown) => void) {
        callbacks.set(callbacks.size + 1, callback);
        return callbacks.size;
      },
      async invoke(
        command: string,
        args?: {
          event?: string;
          handler?: number;
          request?: {
            data?: string;
            host?: Record<string, unknown>;
            payload?: Resize;
          };
        }
      ) {
        switch (command) {
          case "plugin:event|listen":
            if (args?.event === streamEventName) stream = args.handler;
            return args?.handler;
          case "terminal_workspace_protocol_runtime_status":
            return { available: true, protocol: "localShell", message: "Local shell available." };
          case "terminal_workspace_sandbox_installed":
            return true;
          case "terminal_workspace_sandbox_sessions":
            return JSON.parse(sessionStorage.getItem("sandbox-reply") ?? "null");
          case "terminal_workspace_sandbox_waiting":
            return { status: "ok", waiting: [] };
          case "terminal_workspace_create_backend_session":
            await Reflect.get(window, "recordTerminalLaunch")(args?.request?.host ?? {});
            return { ok: true, sessionId: "session-fixture" };
          case "terminal_workspace_resize_backend_session":
            await Reflect.get(window, "recordTerminalResize")(args?.request?.payload ?? { cols: 0, rows: 0 });
            return { ok: true };
          case "terminal_workspace_list_session_forwards":
            return { forwards: [] };
          case "terminal_workspace_open_backend_session_stream":
            await Reflect.get(window, "recordTerminalStreamOpen")();
            emit({ type: "status", state: "connected" });
            return { ok: true, streamId: "stream-fixture" };
          case "terminal_workspace_send_backend_session_stream":
            await Reflect.get(window, "recordTerminalInput")(args?.request?.data ?? "");
            return { ok: true };
          default:
            return { ok: true };
        }
      },
    };
  }, SESSION_STREAM_EVENT_NAME);

  return { inputBytes, launchedHosts, resizes, openedStreams: () => openedStreams };
}

/** Paste through the terminal's own paste event, the way a clipboard does. */
async function pasteIntoTerminal(page: import("@playwright/test").Page, text: string) {
  return page.evaluate((value) => {
    const textarea = document.querySelector(".xterm-helper-textarea");
    if (!textarea) throw new Error("terminal textarea not found");
    const data = new DataTransfer();
    data.setData("text/plain", value);
    const event = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: data,
    });
    textarea.dispatchEvent(event);
    return event.defaultPrevented;
  }, text);
}

test("an OpenCode conversation from Agent sessions keeps its terminal, stream, input and redraw", async ({
  page,
}) => {
  // The terminal draws as text here, so the rows it renders can be counted.
  await drawTerminalsAsText(page);
  const bridge = await stubSandboxBridge(page);
  await page.goto("/hosts");
  await page.evaluate(
    (reply) => sessionStorage.setItem("sandbox-reply", reply),
    JSON.stringify({
      status: "ok",
      opencodeVersion: "2.5.1",
      sessions: [conversation("ses_fix01", "Fix login", "/workspace/a", "main")],
    })
  );

  // The conversation is opened the way a person opens it: from Agent sessions.
  await page.getByRole("button", { name: "Agent sessions" }).click();
  const dialog = page.getByRole("dialog", { name: "Agent sessions" });
  await expect(dialog.getByRole("listitem")).toHaveCount(1);
  await dialog.getByRole("button", { name: "Open: Fix login" }).click();
  await expect(page.getByText("Sandbox · connected")).toBeVisible();

  // It really is that one conversation, not a mock session.
  expect(bridge.launchedHosts).toHaveLength(1);
  expect(bridge.launchedHosts[0]).toMatchObject({
    protocol: "sandbox-session",
    sandboxConversation: { sessionId: "ses_fix01", directory: "/workspace/a" },
  });

  const input = page.locator(".xterm-helper-textarea");
  await expect(input).toHaveCount(1);
  await expect(input).toBeVisible();
  const original = await input.elementHandle();
  await expect.poll(() => bridge.openedStreams()).toBe(1);

  // Leaving Sessions keeps the one terminal and the one stream.
  await page.getByRole("link", { name: /^Hosts —/ }).click();
  await expect(page.getByRole("heading", { name: "Hosts", exact: true })).toBeVisible();
  await expect(input).toBeHidden();
  expect(await original?.evaluate((element) => element.isConnected)).toBe(true);

  // Output that arrives while another page is on top.
  const marker = "opencode-output-while-away";
  await page.evaluate((data) => Reflect.get(window, "emitTerminalOutput")(data), marker);

  await page.getByRole("link", { name: /^Sessions —/ }).click();
  await expect(input).toBeVisible();
  expect(await input.evaluate((element, previous) => element === previous, original)).toBe(true);
  await expect.poll(() => bridge.openedStreams()).toBe(1);

  // The output that arrived while away is drawn in the terminal again.
  await expect(page.locator(".xterm-rows")).toContainText(marker);
  const find = page.getByRole("textbox", { name: "Find in terminal scrollback" });
  await input.press("Meta+f");
  await expect(find).toBeFocused();
  await find.fill(marker);
  await expect(page.getByText("1/1", { exact: true })).toBeVisible();
  await find.press("Escape");

  // A smaller window reaches the session with the terminal's new size.
  await expect.poll(() => bridge.resizes.length).toBeGreaterThan(0);
  const before = bridge.resizes.at(-1)!;
  await expect.poll(() => page.locator(".xterm-rows > div").count()).toBe(before.rows);
  await page.setViewportSize({ width: 1180, height: 720 });
  await expect.poll(() => bridge.resizes.at(-1)?.cols).not.toBe(before.cols);
  const after = bridge.resizes.at(-1)!;
  expect(after.cols).toBeLessThan(before.cols);
  expect(after.rows).toBeLessThan(before.rows);
  // The rows the terminal drew are the rows the resize asked for.
  await expect.poll(() => page.locator(".xterm-rows > div").count()).toBe(after.rows);

  // Arrows and control keys arrive as the bytes a terminal expects.
  await input.focus();
  await expect(input).toBeFocused();
  await input.press("ArrowUp");
  await expect.poll(() => bridge.inputBytes).toEqual(["\x1b[A"]);
  await input.press("ArrowDown");
  await expect.poll(() => bridge.inputBytes).toEqual(["\x1b[A", "\x1b[B"]);
  await input.press("ArrowRight");
  await input.press("ArrowLeft");
  await input.press("Control+c");
  await input.press("Control+d");
  await input.press("Control+u");
  await expect.poll(() => bridge.inputBytes).toEqual([
    "\x1b[A",
    "\x1b[B",
    "\x1b[C",
    "\x1b[D",
    "\x03",
    "\x04",
    "\x15",
  ]);

  // Ctrl+F is a control byte for the session. The app's own find shortcut on a
  // Mac is \u2318F, so the byte goes to the terminal and no search box opens.
  await input.press("Control+f");
  await expect.poll(() => bridge.inputBytes.at(-1)).toBe("\x06");
  await expect(page.getByRole("textbox", { name: "Find in terminal scrollback" })).toHaveCount(0);
  await expect(input).toBeFocused();

  // A paste that could run by itself is shown first, then arrives byte for
  // byte. The terminal writes a pasted line break as a carriage return, and
  // the accented characters are unchanged.
  const pasted = "echo café\nligne déjà vue";
  expect(await pasteIntoTerminal(page, pasted)).toBe(true);
  const confirmation = page.getByRole("dialog", { name: "Paste this text?" });
  await expect(confirmation).toBeVisible();
  expect(await confirmation.getByLabel("Text to paste").textContent()).toBe(pasted);
  await confirmation.getByRole("button", { name: "Paste" }).click();
  await expect(confirmation).toBeHidden();
  await expect.poll(() => bridge.inputBytes.at(-1)).toBe("echo café\rligne déjà vue");
  await expect(input).toBeFocused();

  // The app's own shortcuts. The section shortcut leaves a focused terminal
  // alone: the terminal holds the keyboard, and the app takes a shortcut only
  // from a target it does not own.
  const bytesBeforeShortcuts = bridge.inputBytes.length;
  await input.press("Meta+1");
  await expect(page).toHaveURL(/\/sessions/);
  await expect(input).toBeFocused();

  // ⌘K opens the command palette, even from a focused terminal, and the
  // keystroke itself reaches no session: ⌘K is not a key a terminal program
  // receives.
  await input.press("Meta+k");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  expect(bridge.inputBytes.length).toBe(bytesBeforeShortcuts);

  // Escape closes the palette. The keyboard does not come back to the
  // terminal on its own: the palette's search box took it and closing the
  // palette does not hand it back. The app is not changed here — giving the
  // keyboard back is a separate improvement — so the test clicks the
  // terminal, the way a person would, and types in the same terminal again.
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(input).not.toBeFocused();
  await page.locator(".xterm-screen").click();
  await expect(input).toBeFocused();
  await input.press("z");
  await expect.poll(() => bridge.inputBytes.at(-1)).toBe("z");
});
