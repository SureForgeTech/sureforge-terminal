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
});
