import { expect, primaryShortcut, test } from "./helpers";

// Cross-cutting tests that exercise:
//   - Cmd+1..8 section navigation shortcuts.
//   - Theme persistence across reload (zustand persist round trip).

test.describe("section navigation shortcuts", () => {
  test("primary+2 navigates to /sessions", async ({ page }) => {
    await page.goto("/hosts");
    await page.locator("body").click();
    await page.keyboard.press(primaryShortcut("2"));
    await expect(page).toHaveURL(/\/sessions/);
  });

  test("primary+4 navigates to /keys", async ({ page }) => {
    await page.goto("/hosts");
    await page.locator("body").click();
    await page.keyboard.press(primaryShortcut("4"));
    await expect(page).toHaveURL(/\/keys/);
  });
});

test.describe("theme persistence", () => {
  test("Selecting Monokai persists across a page reload", async ({ page }) => {
    await page.goto("/settings");
    const picker = page.getByRole("combobox", { name: "Terminal theme" });
    await picker.selectOption("monokai");
    await expect(picker).toHaveValue("monokai");

    await page.reload();
    await expect(picker).toHaveValue("monokai");
  });
});
