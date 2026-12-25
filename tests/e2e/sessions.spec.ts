import { expect, openSessionDetails, primaryShortcut, test } from "./helpers";
import { SESSION_STREAM_EVENT_NAME } from "../../apps/desktop/src/lib/tauri-events";

// Coverage for /sessions: mock session lifecycle, command-history toolbar,
// and the workspace tab strip. Avoids unnecessary terminal interaction
// (the headless xterm in CI is slow + brittle for keystroke-level tests).

test.describe("sessions page", () => {
  test("on Mac shell input and scrollback search work after returning to Sessions", async ({ page }) => {
    // Keep the real xterm and session adapter connected to a disposable IPC stub.
    const inputBytes: string[] = [];
    const dockBadgeCounts: number[] = [];
    await page.exposeFunction("recordDockBadge", (count: number) => dockBadgeCounts.push(count));
    await page.exposeFunction("recordTerminalInput", (data: string) => inputBytes.push(data));
    await page.addInitScript((streamEventName) => {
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
          async invoke(command: string, args?: { event?: string; handler?: number; request?: { data?: string; count?: number } }) {
            switch (command) {
              case "plugin:event|listen":
                if (args?.event === streamEventName) streamCallback = args.handler;
                return args?.handler;
              case "terminal_workspace_set_dock_badge":
                await Reflect.get(window, "recordDockBadge")(args?.request?.count);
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
                await Reflect.get(window, "recordTerminalInput")(args?.request?.data);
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
    const input = page.locator(".xterm-helper-textarea");
    const find = page.getByRole("textbox", { name: "Find in terminal scrollback" });
    await page.getByRole("link", { name: /^Hosts —/ }).click();
    await expect(input).toBeHidden();
    const marker = "local-shell-output-while-away";
    await page.evaluate((data) => Reflect.get(window, "emitTerminalOutput")(data), marker);
    await page.getByRole("link", { name: /^Sessions —/ }).click();

    await expect(input).toBeVisible();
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
    await find.press("Escape");

    await page.getByRole("link", { name: /^Settings —/ }).click();
    await expect(page.getByText("Show how many tabs need you to sign in and agent sessions wait for your answer.")).toBeVisible();
    await page.getByLabel("Enable dock badge").check();
    await page.getByRole("link", { name: /^Sessions —/ }).click();
    await expect(page.getByRole("tab", { name: /Local Shell/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /tab needs sign-in/ })).toHaveCount(0);
    expect(dockBadgeCounts).toEqual([0]);
  });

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

  test("empty automation history explains what it records", async ({ page }) => {
    await page.goto("/sessions");
    const history = page.getByRole("button", { name: "Automation history" });
    await expect(history).toHaveCount(0);
    await page.getByRole("link", { name: /^Runbooks —/ }).click();
    await history.click();
    const dialog = page.getByRole("dialog", { name: "Automation history" });
    await expect(dialog.getByText("No commands have been recorded yet.")).toBeVisible();
    await expect(dialog.getByRole("searchbox")).toHaveCount(0);
    await page.keyboard.press(primaryShortcut("k"));
    await expect(page.getByRole("dialog", { name: "Command palette" })).toBeHidden();
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Dismiss dialog" })).toBeFocused();
    await page.keyboard.press("?");
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(history).toBeFocused();

    await page.keyboard.press(primaryShortcut("k"));
    const palette = page.getByRole("dialog", { name: "Command palette" });
    const query = palette.getByRole("textbox", { name: "Command palette query" });
    await expect(query).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(palette.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Tab");
    await expect(query).toBeFocused();
    await expect(dialog).toBeHidden();
  });

  test("filters a recorded command and saves it as a snippet for reuse", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open", exact: true }).first().click();
    await expect(page.getByText("mock · connected")).toBeVisible();
    await page.getByRole("link", { name: /^Snippets —/ }).click();
    await page.getByRole("button", { name: /^Run in / }).click();
    await expect(page).toHaveURL(/\/sessions/);
    await page.getByRole("link", { name: /^Runbooks —/ }).click();
    const history = page.getByRole("button", { name: "Automation history" });
    await history.click();
    const dialog = page.getByRole("dialog", { name: "Automation history" });
    const search = dialog.getByRole("searchbox", { name: "Search automation history" });
    const save = dialog.getByRole("button", { name: "Save as snippet" });
    await expect(save).toBeVisible();
    await search.fill("nothing-matches");
    await expect(dialog.getByText("No commands match your search.")).toBeVisible();
    await expect(save).toHaveCount(0);
    await search.fill("mock");
    await expect(save).toBeVisible();
    await save.click();
    const editor = page.getByRole("dialog", { name: "Create snippet" });
    await expect(editor.getByRole("textbox", { name: "Command" })).not.toHaveValue("");
    await expect(editor.getByRole("textbox", { name: "Title" })).toBeFocused();
    await page.keyboard.type("Saved from history");
    await editor.getByRole("button", { name: "Create snippet" }).click();
    await expect(editor).toBeHidden();
    await expect(page.getByText("Snippet saved", { exact: true })).toBeVisible();
    await expect(history).toBeFocused();
    await page.getByRole("link", { name: /^Snippets —/ }).click();
    await expect(page.getByText("Saved from history", { exact: true }).first()).toBeVisible();
    await page.getByRole("link", { name: /^Runbooks —/ }).click();
    await history.click();
    await dialog.getByRole("button", { name: /Run command again on/ }).click();
    await expect(page).toHaveURL(/\/sessions\?tabId=/);
    await expect(dialog).toBeHidden();
    await page.getByRole("link", { name: /^Runbooks —/ }).click();
    await history.click();
    await expect(dialog.getByRole("button", { name: "Save as snippet" })).toHaveCount(2);
    await dialog.getByRole("button", { name: "Clear automation history" }).click();
    const dismiss = dialog.getByRole("button", { name: "Dismiss dialog" });
    await expect(dismiss).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dismiss).toBeFocused();
  });

  test("live Quick connect in Sessions refuses a host without sign-in and offers the fix", async ({
    page,
  }) => {
    await page.addInitScript(() => sessionStorage.removeItem("terminal-workspace-demo"));
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Add a host manually" }).click();
    const editor = page.getByRole("dialog", { name: "Add Host" });
    await editor.getByPlaceholder("Production Gateway").fill("Needs Sign-in");
    await editor.getByPlaceholder("bastion.acme.internal").fill("needs-signin.example.com");
    await editor.getByPlaceholder("ops").fill("deploy");
    await editor.getByRole("button", { name: "Create host" }).click();
    await expect(editor).toBeHidden();

    await page.getByRole("button", { name: "Open local terminal" }).click();
    await expect(page).toHaveURL(/\/sessions/);
    await openSessionDetails(page);
    await page.getByRole("button", { name: "Connect to Needs Sign-in" }).click();
    const alert = page.getByRole("alert", { name: "Connection failed" });
    await expect(alert).toContainText(
      "Choose a password or private key for Needs Sign-in before connecting."
    );
    await expect(page.getByRole("tab", { name: "Needs Sign-in" })).toHaveCount(0);
    await expect(alert.getByRole("button", { name: "Open host" })).toBeVisible();
  });

  test("at the minimum desktop size Sessions leaves room for the terminal", async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 600 });
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open" }).first().click();
    await expect(page.getByTestId("terminal-tab-strip")).toBeVisible();
    const details = page.getByRole("complementary", { name: "Session details" });
    await expect(details).toBeHidden();
    await expect(page.getByRole("button", { name: "Automation history" })).toHaveCount(0);
    await expect.poll(async () => {
      return page.locator(".tw-terminal-main").evaluate((element) => element.clientHeight);
    }).toBeGreaterThan(180);
    await openSessionDetails(page);
    await expect(details).toBeVisible();
  });

  test("a terminal that opens or comes to the front takes the keyboard", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open", exact: true }).first().click();
    await expect(page.getByText("mock · connected")).toBeVisible();
    const input = page.locator(".xterm-helper-textarea:visible");
    const tabs = page.getByRole("tablist", { name: "Terminal sessions" }).getByRole("tab");
    await expect(input).toBeFocused();

    await page.getByRole("button", { name: "Duplicate tab", exact: true }).click();
    await expect(tabs).toHaveCount(2);
    await expect(input).toBeFocused();

    await tabs.first().click();
    await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
    await expect(input).toBeFocused();

    // The arrow keys move along the tabs, so there the focus stays on them.
    await tabs.first().press("ArrowRight");
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(tabs.nth(1)).toBeFocused();
  });

  test("the buttons of a split pane can be reached and used from the keyboard", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open", exact: true }).first().click();
    await expect(page.getByText("mock · connected")).toBeVisible();
    await page.getByRole("button", { name: "Add pane" }).click();
    const panes = page.locator(".tw-terminal-pane:visible");
    await expect(panes).toHaveCount(2);
    await expect(panes.nth(1).locator(".xterm-helper-textarea")).toBeFocused();

    const disconnect = panes.first().getByRole("button", { name: "Disconnect" });
    await disconnect.focus();
    await expect(panes.first()).toHaveAttribute("data-active-terminal", "true");
    await expect(disconnect).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(panes.first().getByText("mock · disconnected")).toBeVisible();
  });

  test("a new terminal takes the keyboard from the search field of the one it hides", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open", exact: true }).first().click();
    await expect(page.getByText("mock · connected")).toBeVisible();
    const input = page.locator(".xterm-helper-textarea:visible");
    await input.press(primaryShortcut("f"));
    await expect(page.getByRole("textbox", { name: "Find in terminal scrollback" })).toBeFocused();
    // From the menu or a shortcut, focus is still in the field at this point.
    await page.getByRole("button", { name: "Duplicate tab", exact: true }).dispatchEvent("click");
    await expect(page.getByRole("tab")).toHaveCount(2);
    await expect(input).toBeFocused();
  });

  test("the terminal gets nearly all of the height", async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open", exact: true }).first().click();
    await expect(page.getByText("mock · connected")).toBeVisible();
    await page.getByRole("button", { name: "Dismiss first-run tour" }).click({ timeout: 1_000 }).catch(() => {
      // The tour already left with the first navigation.
    });
    const top = await page.locator(".xterm-screen").evaluate((element) => element.getBoundingClientRect().top);
    const mainTop = await page.getByRole("main").evaluate((element) => element.getBoundingClientRect().top);
    expect(top - mainTop).toBeLessThan(130);
  });

  test("the terminal fills the available pane", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open" }).first().click();
    await expect(page).toHaveURL(/\/sessions/);
    await expect(page.getByRole("tablist", { name: "Terminal sessions" }).getByRole("tab")).toHaveCount(1);
    await expect(page.getByLabel("Search automation history")).toBeHidden();
    const pane = page.locator(".tw-terminal-pane");
    await expect.poll(async () => {
      const bottom = await pane.evaluate((element) => element.getBoundingClientRect().bottom);
      const frameBottom = await page.locator(".tw-terminal-main").evaluate((element) => element.getBoundingClientRect().bottom);
      return Math.abs(frameBottom - bottom);
    }).toBeLessThan(24);
  });
});
