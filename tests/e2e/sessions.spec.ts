import { expect, primaryShortcut, test } from "./helpers";
import { SESSION_STREAM_EVENT_NAME } from "../../apps/desktop/src/lib/tauri-events";

// Coverage for /sessions: mock session lifecycle, command-history toolbar,
// and the workspace tab strip. Avoids unnecessary terminal interaction
// (the headless xterm in CI is slow + brittle for keystroke-level tests).

test.describe("sessions page", () => {
  for (const source of ["local shell", "Sandbox OpenCode"] as const) {
    test(`on Mac ${source} input and scrollback search work after returning to Sessions`, async ({ page }) => {
      const sandbox = source === "Sandbox OpenCode";
      // Keep the real xterm and session adapter connected to a disposable IPC stub.
      const inputBytes: string[] = [];
      const launchProtocols: string[] = [];
      const resizeRequests: { cols: number; rows: number }[] = [];
      await page.exposeFunction("recordTerminalInput", (data: string) => inputBytes.push(data));
      await page.exposeFunction("recordTerminalLaunch", (protocol: string) => launchProtocols.push(protocol));
      await page.exposeFunction("recordTerminalResize", (size: { cols: number; rows: number }) => resizeRequests.push(size));
      await page.addInitScript(({ streamEventName, sandbox }) => {
        if (sandbox) sessionStorage.setItem("terminal-workspace-demo", "0");
        Object.defineProperty(navigator, "platform", { value: "MacIntel" });
        const callbacks = new Map<number, (event: unknown) => void>();
        let streamCallback: number | undefined;
        const emitStreamFrame = (frame: { type: "status"; state: string } | { type: "data"; data: string }) => {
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
            async invoke(command: string, args?: {
              event?: string;
              handler?: number;
              request?: { data?: string; host?: { protocol: string }; payload?: { cols: number; rows: number } };
            }) {
              switch (command) {
                case "plugin:event|listen":
                  if (args?.event === streamEventName) streamCallback = args.handler;
                  return args?.handler;
                case "terminal_workspace_protocol_runtime_status":
                  return { available: true, protocol: "localShell", message: "Local shell available." };
                case "terminal_workspace_create_backend_session":
                  await Reflect.get(window, "recordTerminalLaunch")(args?.request?.host?.protocol);
                  return { ok: true, sessionId: "session-fixture" };
                case "terminal_workspace_resize_backend_session":
                  await Reflect.get(window, "recordTerminalResize")(args?.request?.payload);
                  return { ok: true };
                case "terminal_workspace_persistence_read_store":
                  return null;
                case "terminal_workspace_persistence_read_deletions":
                  return [];
                case "terminal_workspace_list_session_forwards":
                  return { forwards: [] };
                case "terminal_workspace_open_backend_session_stream":
                  emitStreamFrame({ type: "status", state: "connected" });
                  return { ok: true, streamId: "stream-fixture" };
                case "terminal_workspace_send_backend_session_stream":
                  await Reflect.get(window, "recordTerminalInput")(args?.request?.data);
                  return { ok: true };
                default:
                  return { ok: true };
              }
            },
          },
        });
      }, { streamEventName: SESSION_STREAM_EVENT_NAME, sandbox });
      await page.goto("/sessions");
      await page.getByRole("button", { name: sandbox ? "OpenCode" : "Open local terminal", exact: true }).click();
      await expect(page.getByText(sandbox ? "Sandbox · connected" : "localShell · connected")).toBeVisible();
      await expect.poll(() => launchProtocols).toEqual([sandbox ? "sandbox-open" : "localShell"]);
      const input = page.locator(".xterm-helper-textarea");
      const find = page.getByRole("textbox", { name: "Find in terminal scrollback" });
      const originalInput = await input.elementHandle();
      await page.getByRole("link", { name: /^Hosts —/ }).click();
      await expect(input).toBeHidden();
      const marker = "session-output-while-away";
      await page.evaluate((data) => Reflect.get(window, "emitTerminalOutput")(data), marker);
      await page.getByRole("link", { name: /^Sessions —/ }).click();

      await expect(input).toBeVisible();
      expect(await input.evaluate((element, original) => element === original, originalInput)).toBe(true);
      if (sandbox) {
        await expect.poll(() => resizeRequests.length).toBeGreaterThan(0);
        const originalColumns = resizeRequests.at(-1)?.cols;
        await page.setViewportSize({ width: 1120, height: 760 });
        await expect.poll(() => resizeRequests.at(-1)?.cols).not.toBe(originalColumns);
      }
      await input.focus();
      await expect(input).toBeFocused();
      await input.press("Control+f");
      await expect.poll(() => inputBytes).toEqual(["\x06"]);
      await expect(find).toBeHidden();
      await expect(input).toBeFocused();

      await input.press("Meta+f");
      await expect(find).toBeFocused();
      await find.fill(marker);
      await expect(page.getByText("1/1", { exact: true })).toBeVisible();
      expect(inputBytes).toEqual(["\x06"]);
      if (sandbox) {
        await find.press("Escape");
        await input.evaluate((element) => {
          const clipboardData = new DataTransfer();
          clipboardData.setData("text/plain", "fixture paste café");
          element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
        });
        await expect.poll(() => inputBytes.join("")).toBe("\x06fixture paste café");
        expect(launchProtocols).toEqual(["sandbox-open"]);
      }
    });
  }

  test("opens a mock session from the hosts inventory", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open" }).first().click();
    await expect(page).toHaveURL(/\/sessions/);
    await expect(page.getByText("mock · connected")).toBeVisible();
    await expect(page.getByTestId("terminal-tab-strip")).toBeVisible();
  });

  test("switching tabs preserves the original terminal buffer", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open", exact: true }).first().click();
    await expect(page.getByText("mock · connected")).toBeVisible();
    const tabs = page.getByRole("tablist", { name: "Terminal sessions" }).getByRole("tab");
    const visibleInput = page.locator(".xterm-helper-textarea:visible");
    const firstDraft = "draft-in-first-terminal";
    const secondDraft = "draft-in-second-terminal";
    await visibleInput.pressSequentially(firstDraft);

    const expectMarker = async (marker: string) => {
      await visibleInput.press(primaryShortcut("f"));
      const find = page.getByRole("textbox", { name: "Find in terminal scrollback" });
      await find.fill(marker);
      await expect(page.getByText("1/1", { exact: true })).toBeVisible();
      await find.press("Escape");
    };

    await expectMarker(firstDraft);
    await page.getByRole("button", { name: "Duplicate tab", exact: true }).click();
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
    await visibleInput.pressSequentially(secondDraft);
    await tabs.first().click();
    await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
    await expectMarker(firstDraft);
    await tabs.nth(1).click();
    await expectMarker(secondDraft);
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(tabs).toHaveCount(1);
    await expect(page.locator(".xterm-helper-textarea")).toHaveCount(1);
  });

  test("leaving Sessions preserves the running terminal and its screen", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open", exact: true }).first().click();
    await expect(page.getByText("mock · connected")).toBeVisible();

    const input = page.locator(".xterm-helper-textarea");
    const original = await input.elementHandle();
    const draft = "draft-before-leaving-sessions";
    await input.pressSequentially(draft);

    await page.getByRole("link", { name: /^Hosts —/ }).click();
    await expect(page.getByRole("heading", { name: "Hosts", exact: true })).toBeVisible();
    await expect(input).toBeHidden();
    expect(await original?.evaluate((element) => element.isConnected)).toBe(true);
    await page.getByRole("link", { name: /^Settings —/ }).click();
    await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
    await expect(input).toBeHidden();

    await page.getByRole("link", { name: /^Sessions —/ }).click();
    await expect(page.getByText("mock · connected")).toBeVisible();
    expect(await input.evaluate((element, previous) => element === previous, original)).toBe(true);
    await expect(input).toBeFocused();
    await page.keyboard.press(primaryShortcut("3"));
    await expect(page).toHaveURL(/\/sessions/);
    await page.keyboard.press(primaryShortcut("f"));
    const find = page.getByRole("textbox", { name: "Find in terminal scrollback" });
    await find.fill(draft);
    await expect(page.getByText("1/1", { exact: true })).toBeVisible();
  });

  test("returning to Sessions leaves focus in an open command palette", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open", exact: true }).first().click();
    await expect(page.getByText("mock · connected")).toBeVisible();
    await page.getByRole("link", { name: /^Hosts —/ }).click();
    await page.getByRole("button", { name: /Command Palette/ }).click();
    const query = page.getByPlaceholder(/Search hosts, sessions, snippets/i);
    await expect(query).toBeFocused();

    await page.goBack();
    await expect(page).toHaveURL(/\/sessions/);
    await expect(query).toBeFocused();
    await page.keyboard.type("hosts");
    await expect(query).toHaveValue("hosts");

    await page.keyboard.press("Escape");
    await expect(query).toBeHidden();
    await expect(page.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
    await page.keyboard.press(primaryShortcut("3"));
    await expect(page).toHaveURL(/\/sessions/);
  });

  test("closing the keyboard shortcuts dialog restores the returning terminal", async ({ page }) => {
    await page.goto("/hosts");
    const open = page.getByRole("button", { name: "Open", exact: true }).first();
    await open.click();
    await expect(page.getByText("mock · connected")).toBeVisible();
    await page.getByRole("link", { name: /^Hosts —/ }).click();
    await open.focus();
    await page.keyboard.press("?");
    const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await expect(dialog).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(/\/sessions/);
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
  });

  test("browser history focuses the tab named in the Sessions URL", async ({ page }) => {
    await page.goto("/hosts");
    const open = (name: string) => page.getByRole("listitem").filter({ hasText: name })
      .getByRole("button", { name: "Open", exact: true });
    const sessions = page.getByRole("tablist", { name: "Terminal sessions" });

    await open("Billing API").click();
    await expect(sessions.getByRole("tab", { name: /Billing API/ })).toHaveAttribute("aria-selected", "true");
    await page.getByRole("link", { name: /^Hosts —/ }).click();
    await open("Production Gateway").click();
    await expect(sessions.getByRole("tab", { name: /Production Gateway/ })).toHaveAttribute("aria-selected", "true");

    await page.goBack();
    await expect(page).toHaveURL(/\/hosts/);
    await page.goBack();
    await expect(sessions.getByRole("tab", { name: /Billing API/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tabpanel").getByRole("textbox", { name: "Terminal input" })).toBeFocused();
  });

  test("Command history toolbar renders the search field and Clear button", async ({ page }) => {
    await page.goto("/sessions");
    await expect(page.getByLabel("Search command history")).toBeHidden();
    await page.getByText("Command history", { exact: true }).click();
    const search = page.getByLabel("Search command history");
    await expect(search).toBeVisible();
    const clear = page.getByLabel("Clear saved command history");
    await expect(clear).toBeVisible();
    // With no history yet, Clear is disabled.
    await expect(clear).toBeDisabled();
  });

  test("Search command history takes input without crashing", async ({ page }) => {
    await page.goto("/sessions");
    await expect(page.getByLabel("Search command history")).toBeHidden();
    await page.getByText("Command history", { exact: true }).click();
    const search = page.getByLabel("Search command history");
    await search.fill("nothing-matches");
    await expect(search).toHaveValue("nothing-matches");
  });

  test("Empty state copy renders when no command history exists", async ({ page }) => {
    await page.goto("/sessions");
    await page.getByText("Command history", { exact: true }).click();
    await expect(
      page.getByText(/No saved commands yet/i)
    ).toBeVisible();
  });

  test("at the minimum desktop size history leaves room for the terminal", async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 600 });
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open" }).first().click();
    await expect(page.getByTestId("terminal-tab-strip")).toBeVisible();
    const details = page.getByRole("complementary", { name: "Session details" });
    await expect(details).toBeHidden();
    await page.getByText("Command history", { exact: true }).click();
    await expect(page.getByLabel("Search command history")).toBeVisible();
    await expect.poll(async () => {
      return page.locator(".tw-terminal-main").evaluate((element) => element.clientHeight);
    }).toBeGreaterThan(180);
    await page.getByRole("button", { name: "Show session details" }).click();
    await expect(details).toBeVisible();
  });

  test("the terminal fills the available pane when history is closed", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open" }).first().click();
    await expect(page).toHaveURL(/\/sessions/);
    await expect(page.getByRole("tablist", { name: "Terminal sessions" }).getByRole("tab")).toHaveCount(1);
    await expect(page.getByText(/1 pane · .* split/)).toBeVisible();
    await expect(page.getByLabel("Search command history")).toBeHidden();
    const pane = page.locator(".tw-terminal-pane");
    await expect.poll(async () => {
      const bottom = await pane.evaluate((element) => element.getBoundingClientRect().bottom);
      const frameBottom = await page.locator(".tw-terminal-main").evaluate((element) => element.getBoundingClientRect().bottom);
      return Math.abs(frameBottom - bottom);
    }).toBeLessThan(24);
  });
});
