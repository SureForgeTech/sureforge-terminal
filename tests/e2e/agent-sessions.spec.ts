import { expect, openSessionDetails, test } from "./helpers";
import { SESSION_STREAM_EVENT_NAME } from "../../apps/desktop/src/lib/tauri-events";

const conversation = (sessionId: string, title: string, directory: string | null, branch: string | null) => ({
  sessionId,
  title,
  directory,
  repository: branch ? "owner/project" : null,
  branch,
});

async function stubSandbox(page: import("@playwright/test").Page) {
  await page.addInitScript((streamEventName) => {
    const callbacks = new Map<number, (event: unknown) => void>();
    const created: unknown[] = [];
    let stream: number | undefined;
    const emit = (frame: object) =>
      callbacks.get(stream ?? -1)?.({
        payload: { kind: "message", sessionId: "fixture", streamId: "fixture", data: JSON.stringify(frame) },
      });
    const storedReply = () => JSON.parse(sessionStorage.getItem("sandbox-reply") ?? "null");
    const storedWaiting = () => JSON.parse(sessionStorage.getItem("sandbox-waiting") ?? "[]");
    Object.assign(window, {
      createdConnections: created,
      failSession: (message: string) => emit({ type: "error", message }),
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback(callback: (event: unknown) => void) {
          callbacks.set(callbacks.size + 1, callback);
          return callbacks.size;
        },
        async invoke(command: string, args?: { event?: string; handler?: number; request?: { host?: unknown } }) {
          switch (command) {
            case "plugin:event|listen":
              if (args?.event === streamEventName) stream = args.handler;
              return args?.handler;
            case "terminal_workspace_protocol_runtime_status":
              return { available: true, protocol: "localShell", message: "Local shell available." };
            case "terminal_workspace_sandbox_installed":
              return true;
            case "terminal_workspace_sandbox_sessions":
              return storedReply();
            case "terminal_workspace_sandbox_waiting":
              return { status: "ok", waiting: storedWaiting() };
            case "terminal_workspace_create_backend_session":
              created.push(args?.request?.host);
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

const setReply = (page: import("@playwright/test").Page, reply: object) =>
  page.evaluate((value) => sessionStorage.setItem("sandbox-reply", value), JSON.stringify(reply));
const opened = (page: import("@playwright/test").Page) =>
  page.evaluate(() =>
    (Reflect.get(window, "createdConnections") as Array<{ sandboxConversation?: unknown }>).map((host) => host.sandboxConversation)
  );

test("opens one exact conversation and resumes the right one after a restart", async ({ page }) => {
  await stubSandbox(page);
  await page.goto("/hosts");
  await setReply(page, {
    status: "ok",
    opencodeVersion: "2.5.1",
    sessions: [
      conversation("ses_first1", "Fix login", "/workspace/a", "main"),
      conversation("ses_second", "Add export", "/workspace/b", "export"),
      conversation("ses_third3", "", null, null),
    ],
  });

  const dialog = page.getByRole("dialog", { name: "Agent sessions" });
  const openList = () => page.getByRole("button", { name: "Agent sessions" }).click();
  await openList();
  await expect(dialog.getByRole("listitem")).toHaveCount(3);
  await expect(dialog.getByText("owner/project · export")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Open: Untitled conversation" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Open: Fix login" }).click();
  await expect(page.getByText("Sandbox · connected")).toBeVisible();
  await openSessionDetails(page);
  await expect(page.getByRole("region", { name: "Sandbox workspace" })).toContainText("OpenCode 2.5.1");

  await openList();
  await dialog.getByRole("button", { name: "Open: Add export" }).click();
  await expect(page.getByRole("tab")).toHaveCount(2);
  await openList();
  await expect(dialog.getByRole("button", { name: "Go to tab: Fix login" })).toBeVisible();
  await page.keyboard.press("Escape");
  expect(await opened(page)).toEqual([
    { sessionId: "ses_first1", directory: "/workspace/a" },
    { sessionId: "ses_second", directory: "/workspace/b" },
  ]);

  // A restart keeps both tabs but opens nothing until the person resumes one.
  await page.waitForTimeout(500);
  await page.reload();
  await expect(page.getByRole("tab")).toHaveCount(2);
  await page.getByRole("tab", { name: /Fix login/ }).click();
  expect(await opened(page)).toEqual([]);
  await page.locator("section:visible").getByRole("button", { name: "Resume" }).click();
  await expect(page.getByText("Sandbox · connected")).toBeVisible();
  expect(await opened(page)).toEqual([{ sessionId: "ses_first1", directory: "/workspace/a" }]);

  // The Sandbox now reports another folder for it.
  await setReply(page, {
    status: "ok",
    opencodeVersion: "2.5.1",
    sessions: [conversation("ses_first1", "Fix login", "/workspace/c", "main")],
  });
  await openList();
  await expect(dialog.getByText("/workspace/c")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "Sandbox workspace" })).toContainText("now reports another folder");
});

test("a conversation that moved can be opened again from the list", async ({ page }) => {
  await stubSandbox(page);
  await page.goto("/hosts");
  const reply = (directory: string) => ({
    status: "ok",
    opencodeVersion: "2.5.1",
    sessions: [conversation("ses_first1", "Fix login", directory, "main")],
  });
  await setReply(page, reply("/workspace/a"));
  const dialog = page.getByRole("dialog", { name: "Agent sessions" });
  await page.getByRole("button", { name: "Agent sessions" }).click();
  await dialog.getByRole("button", { name: "Open: Fix login" }).click();
  await expect(page.getByText("Sandbox · connected")).toBeVisible();

  await page.evaluate(() => Reflect.get(window, "failSession")("It now belongs to a different folder."));
  await expect(page.getByRole("alert").filter({ hasText: "different folder" }).first()).toBeVisible();
  await setReply(page, reply("/workspace/c"));
  await page.getByRole("button", { name: "Agent sessions" }).click();
  await dialog.getByRole("button", { name: "Open: Fix login" }).click();
  await expect(page.getByText("Sandbox · connected")).toBeVisible();
  await expect(page.getByRole("tab")).toHaveCount(1);
  expect(await opened(page)).toEqual([
    { sessionId: "ses_first1", directory: "/workspace/a" },
    { sessionId: "ses_first1", directory: "/workspace/c" },
  ]);
});

test("explains a Sandbox that cannot answer", async ({ page }) => {
  await stubSandbox(page);
  await page.goto("/hosts");
  await setReply(page, { status: "outdated", opencodeVersion: null, sessions: [] });
  await page.getByRole("button", { name: "Agent sessions" }).click();
  await expect(page.getByRole("dialog", { name: "Agent sessions" }).getByRole("alert")).toContainText("Update Sandbox");
});

test("a waiting conversation is named and opened directly, and clears once answered", async ({ page }) => {
  await stubSandbox(page);
  await page.goto("/hosts");
  await setReply(page, {
    status: "ok",
    opencodeVersion: "2.5.1",
    sessions: [
      conversation("ses_busy01", "Busy run", "/workspace/a", "main"),
      conversation("ses_done01", "Finished run", "/workspace/b", "done"),
      conversation("ses_wait01", "Fix login", "/workspace/c", "login"),
    ],
  });
  const setWaiting = (waiting: object[]) =>
    page.evaluate((value) => sessionStorage.setItem("sandbox-waiting", value), JSON.stringify(waiting));
  await setWaiting([{ sessionId: "ses_wait01", kind: "permission" }]);

  await page.getByRole("button", { name: "Agent sessions" }).click();
  const dialog = page.getByRole("dialog", { name: "Agent sessions" });
  await expect(dialog.getByRole("listitem").first()).toContainText("It needs your permission");
  await expect(dialog.getByText(/^It /)).toHaveCount(1);
  await dialog.getByRole("button", { name: "Open: Busy run" }).click();
  await expect(page.getByText("Sandbox · connected")).toBeVisible();

  await page.getByRole("button", { name: "Fix login needs your permission" }).click();
  await expect(page.getByRole("tab", { name: /Fix login/ })).toHaveAttribute("aria-selected", "true");
  expect(await opened(page)).toEqual([
    { sessionId: "ses_busy01", directory: "/workspace/a" },
    { sessionId: "ses_wait01", directory: "/workspace/c" },
  ]);

  await setWaiting([]);
  await expect(page.getByRole("button", { name: "Fix login needs your permission" })).toBeHidden({ timeout: 25_000 });
});

test("the notice keeps clear of the header buttons in the smallest window", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await stubSandbox(page);
  await page.goto("/hosts");
  await setReply(page, {
    status: "ok",
    opencodeVersion: "2.5.1",
    sessions: [conversation("ses_wait01", "Investigate the failing authentication workflow ".repeat(3), "/workspace/c", "login")],
  });
  await page.evaluate(
    (value) => sessionStorage.setItem("sandbox-waiting", value),
    JSON.stringify([{ sessionId: "ses_wait01", kind: "permission" }])
  );
  await page.getByRole("button", { name: "Agent sessions" }).click();
  await page.getByRole("dialog", { name: "Agent sessions" }).getByRole("button", { name: /^Open: Investigate/ }).click();
  const notice = page.getByRole("button", { name: /needs your permission$/ });
  await expect(notice).toBeVisible();

  const fits = async () => {
    const [left, right] = [await notice.boundingBox(), await page.getByRole("button", { name: "Focus terminal" }).boundingBox()];
    return Boolean(left && right && left.x + left.width <= right.x);
  };
  const reasonShown = async () => {
    const [outer, reason] = [await notice.boundingBox(), await notice.getByText("needs your permission").boundingBox()];
    return Boolean(outer && reason && reason.x + reason.width <= outer.x + outer.width);
  };
  expect(await fits()).toBe(true);
  expect(await reasonShown()).toBe(true);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sessions");

  // The widest sidebar leaves the least room.
  const box = await page.getByRole("separator", { name: /sidebar/i }).boundingBox();
  if (!box) throw new Error("no sidebar handle");
  await page.mouse.move(box.x + box.width / 2, 300);
  await page.mouse.down();
  await page.mouse.move(700, 300, { steps: 4 });
  await page.mouse.up();
  expect(await fits()).toBe(true);
  expect(await reasonShown()).toBe(true);
});
