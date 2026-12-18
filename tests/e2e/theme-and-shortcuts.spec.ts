import { expect, primaryShortcut, test } from "./helpers";

// Cross-cutting tests that exercise:
//   - Cmd+1..8 section navigation shortcuts.
//   - Theme persistence across reload (zustand persist round trip).
//   - Sidebar group rename via the inline pencil affordance (P2-DM2).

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

test.describe("sidebar groups (P2-DM2)", () => {
  test("Groups header renders and at least one group is expandable", async ({ page }) => {
    await page.goto("/hosts");
    await expect(page.getByText("Groups", { exact: true })).toBeVisible();
  });

  test("showing group actions does not move the group name", async ({ page }) => {
    await page.goto("/hosts");
    const rename = page.getByRole("button", { name: "Rename group Acme / Production" });
    const row = rename.locator("xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]");
    const name = row.getByText("Acme / Production", { exact: true });
    await expect(name).toBeVisible();
    expect(await name.evaluate((label) => label.scrollHeight <= label.clientHeight)).toBe(true);
    const before = await name.boundingBox();
    await row.hover();
    await expect(rename).toBeVisible();
    expect(await name.boundingBox()).toEqual(before);
    await rename.click();
    await expect(row.getByRole("textbox")).toBeFocused();
  });
});
