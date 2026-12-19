import { expect, primaryShortcut, test } from "./helpers";

test.describe("Find or go to", () => {
  test("opens from the header and from the keyboard", async ({ page }) => {
    await page.goto("/hosts");
    const headerButton = page.getByRole("button", { name: /Find or go to/ });
    const dialog = page.getByRole("dialog", { name: "Find or go to…" });
    const search = dialog.getByRole("textbox", { name: "Search destinations" });
    await headerButton.click();
    await expect(search).toBeFocused();
    await search.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(headerButton).toBeFocused();
    await page.keyboard.press(primaryShortcut("k"));
    await expect(search).toBeFocused();
  });

  test("Enter goes to the closest matching page, host, and open tab", async ({ page }) => {
    await page.goto("/sessions");
    const search = page.getByRole("textbox", { name: "Search destinations" });
    const openSearch = page.getByRole("button", { name: /Find or go to/ });
    await openSearch.click();
    await search.fill("settings");
    await search.press("Enter");
    await expect(page).toHaveURL(/\/settings$/);

    await openSearch.click();
    await search.fill("billing api");
    await search.press("Enter");
    await expect(page).toHaveURL(/\/hosts\?details=/);
    await page.getByRole("dialog", { name: /Billing API/ }).getByRole("button", { name: "Dismiss dialog" }).click();

    await openSearch.click();
    await search.fill("billing api");
    await page.getByRole("button", { name: "Connect Billing API" }).click();
    await expect(page).toHaveURL(/\/sessions\?tabId=/);
    await expect(page.getByText("mock · connected")).toBeVisible();
    const terminalInput = page.getByRole("tabpanel").getByRole("textbox", { name: "Terminal input" });
    await terminalInput.press(primaryShortcut("k"));
    await expect(search).toBeFocused();
    await search.press("Escape");
    await expect(terminalInput).toBeFocused();

    await page.getByRole("link", { name: /^Hosts —/ }).click();
    await openSearch.click();
    await search.fill("billing api");
    await search.press("Enter");
    await expect(page).toHaveURL(/\/sessions\?tabId=/);
    await expect(page.getByRole("tab", { name: /Billing API/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tablist").getByRole("tab")).toHaveCount(1);

    await openSearch.click();
    await search.fill("production gateway");
    await page.getByRole("button", { name: "Connect Production Gateway" }).click();
    const billing = page.getByRole("tab", { name: /Billing API/ });
    const production = page.getByRole("tab", { name: /Production Gateway/ });
    await expect(production).toHaveAttribute("aria-selected", "true");
    await openSearch.click();
    await search.fill("billing api");
    await search.press("Enter");
    await expect(billing).toHaveAttribute("aria-selected", "true");
    await production.click();
    await openSearch.click();
    await search.fill("billing api");
    await search.press("Enter");
    await expect(billing).toHaveAttribute("aria-selected", "true");
  });

  test("arrow keys move between results and Enter only opens a destination", async ({ page }) => {
    await page.goto("/sessions");
    await page.getByRole("button", { name: /Find or go to/ }).click();
    const dialog = page.getByRole("dialog", { name: "Find or go to…" });
    const search = dialog.getByRole("textbox", { name: "Search destinations" });
    await search.press("ArrowDown");
    const status = dialog.getByRole("status");
    await expect(status).toContainText("Selected Sessions, Page");
    await search.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/\/sessions$/);
  });

  test("opens a specific snippet without running it and runs only through its Run button", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open", exact: true }).first().click();
    await expect(page.getByText("mock · connected")).toBeVisible();
    const openSearch = page.getByRole("button", { name: /Find or go to/ });
    const search = page.getByRole("textbox", { name: "Search destinations" });
    await openSearch.click();
    await search.fill("Disk usage scan");
    await search.press("Enter");
    await expect(page).toHaveURL(/\/snippets\?id=/);
    await expect(page.getByRole("heading", { name: "Disk usage scan" })).toBeFocused();

    const showHistory = async () => {
      await page.getByRole("link", { name: /^Runbooks —/ }).click();
      await page.getByRole("button", { name: "Automation history" }).click();
      return page.getByRole("dialog", { name: "Automation history" });
    };
    await expect((await showHistory()).getByText("No commands have been recorded yet.")).toBeVisible();
    await page.keyboard.press("Escape");

    await openSearch.click();
    await search.fill("Disk usage scan");
    const run = page.getByRole("button", { name: "Run Disk usage scan", exact: true });
    await run.press("Enter");
    await expect(page).toHaveURL(/\/sessions\?tabId=/);
    await expect((await showHistory()).getByRole("button", { name: "Save as snippet" })).toHaveCount(1);
  });
});
