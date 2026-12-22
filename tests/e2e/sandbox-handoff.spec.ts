import { createSessionPane, createSessionTab } from "../../apps/desktop/src/types/session";
import { sandboxTargets } from "../../apps/desktop/src/lib/sandbox-targets";
import { expect, test } from "./helpers";

const sandboxHost = sandboxTargets[0]!.host;
const sandboxPane = {
  ...createSessionPane(sandboxHost),
  connectionState: "disconnected" as const,
  reconnectOnRestore: false,
};
const sandboxTab = createSessionTab(sandboxHost, sandboxPane);

async function openRestoredSandboxTab(page: import("@playwright/test").Page) {
  await page.addInitScript(({ tab, pane }) => {
    localStorage.setItem("terminal-workspace-sessions", JSON.stringify({
      state: {
        tabs: [tab],
        panes: { [pane.id]: pane },
        activeTabId: tab.id,
        commandHistory: [],
      },
      version: 0,
    }));
  }, { tab: sandboxTab, pane: sandboxPane });
  await page.goto("/sessions?demo=0");
  await expect(page.getByRole("button", { name: "Prepare handoff" })).toBeVisible();
}

test("a handoff with a missing test result shows unreported evidence before copy", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await openRestoredSandboxTab(page);
  await page.evaluate(() => navigator.clipboard.writeText("handoff-copy-sentinel"));

  const prepare = page.getByRole("button", { name: "Prepare handoff" });
  await prepare.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Sandbox handoff" });
  await expect(dialog).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Task" })).toBeFocused();
  await expect(page.getByRole("button", { name: "Preview handoff" })).toBeDisabled();

  await page.getByRole("textbox", { name: "Task" }).fill("Review the release checklist");
  await page.getByRole("textbox", { name: "Exact revision" }).fill("abc1234");
  await page.getByRole("textbox", { name: "Changed files" }).fill("apps/desktop/src/route.tsx");
  await page.getByRole("textbox", { name: "Blocker or next action" }).fill("Needs a Mac check");
  await page.getByRole("button", { name: "Preview handoff" }).click();

  const preview = page.getByRole("textbox", { name: "Handoff preview" });
  const expected = [
    "Task: Review the release checklist",
    "Exact revision: abc1234",
    "Changed files: apps/desktop/src/route.tsx",
    "Tests run: Unreported",
    "Blocker or next action: Needs a Mac check",
  ].join("\n");
  await expect(preview).toHaveValue(expected);
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("handoff-copy-sentinel");

  await page.getByRole("button", { name: "Copy handoff" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Handoff copied.");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected);

  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(prepare).toBeFocused();
  await prepare.click();
  await expect(page.getByRole("textbox", { name: "Task" })).toHaveValue("");
});

test("cancelling the preview clears the draft and leaves the clipboard untouched", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await openRestoredSandboxTab(page);
  await page.evaluate(() => navigator.clipboard.writeText("untouched-handoff-sentinel"));

  await page.getByRole("button", { name: "Prepare handoff" }).click();
  await page.getByRole("textbox", { name: "Task" }).fill("Do not share this draft");
  await page.getByRole("textbox", { name: "Tests run" }).fill("npm run validate");
  await page.getByRole("button", { name: "Preview handoff" }).click();
  await expect(page.getByRole("textbox", { name: "Handoff preview" })).toHaveValue(
    /Do not share this draft/
  );

  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("dialog", { name: "Sandbox handoff" })).toBeHidden();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(
    "untouched-handoff-sentinel"
  );

  await page.getByRole("button", { name: "Prepare handoff" }).click();
  await page.getByRole("textbox", { name: "Task" }).fill("Escape this draft");
  await page.getByRole("button", { name: "Preview handoff" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Sandbox handoff" })).toBeHidden();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(
    "untouched-handoff-sentinel"
  );
  await page.getByRole("button", { name: "Prepare handoff" }).click();
  await expect(page.getByRole("textbox", { name: "Task" })).toHaveValue("");
});
