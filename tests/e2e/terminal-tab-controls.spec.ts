import { expect, test } from "./helpers";

test("the plus opens another local shell and an inactive tab can be renamed", async ({ page }) => {
  await page.goto("/hosts");
  await page.getByRole("button", { name: "Open local terminal" }).click();
  const tabs = page.getByRole("tablist", { name: "Terminal sessions" });
  const original = tabs.getByRole("tab").first();
  const newTab = tabs.getByRole("tab").nth(1);

  await expect(original).toHaveAttribute("aria-selected", "true");
  const originalTabUrl = page.url();
  await page.getByRole("button", { name: "New local tab" }).click();
  await expect(newTab).toHaveAttribute("aria-selected", "true");
  await expect(newTab).toContainText("Local Shell (2)");
  expect(page.url()).not.toBe(originalTabUrl);

  await original.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename tab" }).click();
  const dialog = page.getByRole("dialog", { name: "Rename tab" });
  await dialog.getByRole("textbox", { name: "Tab name" }).fill("Build notes");
  await dialog.getByRole("button", { name: "Save name" }).click();
  await expect(original).toContainText("Build notes");
  await expect(newTab).toHaveAttribute("aria-selected", "true");

  await newTab.press("F2");
  await dialog.getByRole("textbox", { name: "Tab name" }).fill("Working shell");
  await dialog.getByRole("textbox", { name: "Tab name" }).press("Enter");
  await expect(newTab).toContainText("Working shell");

  await page.reload();
  await expect(tabs.getByRole("tab", { name: /Build notes/ })).toBeVisible();
  await expect(tabs.getByRole("tab", { name: /Working shell/ })).toHaveAttribute("aria-selected", "true");

  const details = page.getByRole("complementary", { name: "Session details" });
  if (!(await details.isVisible())) {
    await page.getByRole("button", { name: "Show session details", exact: true }).click();
  }
  const newQuickConnectTab = tabs.getByRole("tab").nth(2);
  await details.getByRole("button", { name: "New", exact: true }).last().click();
  await expect(newQuickConnectTab).toHaveAttribute("aria-selected", "true");
  await page.reload();
  await expect(newQuickConnectTab).toHaveAttribute("aria-selected", "true");
});

test("20 tabs stay in one row with keyboard access and a searchable list", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto("/sessions");
  await page.getByRole("button", { name: "Open local terminal", exact: true }).click();
  const tabList = page.getByRole("tablist", { name: "Terminal sessions" });
  const tabs = tabList.getByRole("tab");
  const plus = page.getByRole("button", { name: "New local tab" });
  const list = page.getByRole("button", { name: "All tabs" });
  const firstRow = await tabList.boundingBox();
  for (let index = 2; index <= 20; index += 1) {
    await plus.press("Enter");
    await expect(tabs).toHaveCount(index);
  }
  await expect(plus).toBeInViewport();
  await expect(list).toBeInViewport();
  expect((await tabList.boundingBox())!.height).toBeLessThanOrEqual(firstRow!.height + 20);
  await expect(tabs.last()).toBeInViewport({ ratio: 1 });
  await expect(tabList.getByRole("button", { name: "Close Local Shell (20)", exact: true })).toBeInViewport({ ratio: 1 });

  await list.press("Enter");
  const dialog = page.getByRole("dialog", { name: "All tabs" });
  const search = dialog.getByRole("searchbox", { name: "Search tabs" });
  await expect(search).toBeFocused();
  await search.fill("(17)");
  const tabChoice = dialog.getByRole("button", { name: /Local Shell \(17\)/ });
  await expect(dialog.getByRole("status")).toHaveText("1 of 20 tabs");
  await tabChoice.press("Enter");
  const selected = tabs.nth(16);
  await expect(selected).toHaveAttribute("aria-selected", "true");
  await expect(selected).toBeInViewport();
  await expect(list).toBeFocused();

  await selected.press("Shift+F10");
  const menu = page.getByRole("menu", { name: "Tab actions" });
  await expect(menu.getByRole("menuitem", { name: "Rename tab" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "Close tab", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(selected).toBeFocused();

  await selected.press("Home");
  await expect(tabs.first()).toBeFocused();
  await page.reload();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await tabs.first().press("Delete");
  await expect(tabs).toHaveCount(19);
  await expect(tabList.getByRole("tab", { selected: true })).toBeFocused();
});
