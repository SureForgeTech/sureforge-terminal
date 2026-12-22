import { expect, test } from "./helpers";

// #755: a paste that could run by itself is shown before it reaches the
// session. The demo workspace's mock shell has no bracketed paste, so a
// multi-line paste is exactly the risky shape.

async function openTerminal(page: import("@playwright/test").Page) {
  await page.goto("/hosts");
  await page.getByRole("button", { name: "Open", exact: true }).first().click();
  await expect(page.getByTestId("terminal-tab-strip")).toBeVisible();
}

async function dispatchPaste(page: import("@playwright/test").Page, text: string) {
  return page.evaluate((value) => {
    const textarea = document.querySelector(".xterm-helper-textarea");
    if (!textarea) {
      throw new Error("terminal textarea not found");
    }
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

test.describe("paste guard", () => {
  test("a multi-line paste is confirmed before it is sent", async ({ page }) => {
    await openTerminal(page);

    const prevented = await dispatchPaste(page, "echo one\necho two");
    expect(prevented).toBe(true);

    const dialog = page.getByRole("dialog", { name: "Paste this text?" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("bracketed paste");
    await expect(dialog).toContainText("2 lines, 17 characters");
    await expect(dialog.getByLabel("Text to paste")).toHaveText("echo one\necho two");

    // Cancel sends nothing and closes the dialog.
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    // Confirming closes it too, and sends the held text.
    await dispatchPaste(page, "echo one\necho two");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Paste" }).click();
    await expect(dialog).toBeHidden();
  });

  test("a single-line paste goes straight through", async ({ page }) => {
    await openTerminal(page);

    const prevented = await dispatchPaste(page, "git status");
    expect(prevented).toBe(false);
    await expect(page.getByRole("dialog", { name: "Paste this text?" })).toHaveCount(0);
  });

  test("with the setting off, the same paste is not interrupted", async ({ page }) => {
    await openTerminal(page);
    await page.getByRole("link", { name: /^Settings —/ }).click();
    await page.getByRole("checkbox", { name: "Ask before a paste that could run by itself" }).uncheck();
    await page.getByRole("link", { name: /^Sessions —/ }).click();

    const prevented = await dispatchPaste(page, "echo one\necho two");
    expect(prevented).toBe(false);
    await expect(page.getByRole("dialog", { name: "Paste this text?" })).toHaveCount(0);
  });
});
