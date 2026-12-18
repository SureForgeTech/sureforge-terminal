import { expect, test  } from "./helpers";

// Coverage for /sessions: mock session lifecycle, command-history toolbar,
// and the workspace tab strip. Avoids unnecessary terminal interaction
// (the headless xterm in CI is slow + brittle for keystroke-level tests).

test.describe("sessions page", () => {
  test("on Mac Control-F stays in the shell and Command-F opens scrollback search", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "platform", { value: "MacIntel" });
    });
    await page.goto("/sessions");
    await page.getByRole("button", { name: "Open local terminal", exact: true }).click();
    const input = page.locator(".xterm-helper-textarea");
    const find = page.getByRole("textbox", { name: "Find in terminal scrollback" });
    await input.focus();
    await input.press("Control+f");
    await expect(find).toBeHidden();
    await expect(input).toBeFocused();

    await input.press("Meta+f");
    await expect(find).toBeFocused();
  });

  test("opens a mock session from the hosts inventory", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Open" }).first().click();
    await expect(page).toHaveURL(/\/sessions/);
    await expect(page.getByText("mock · connected")).toBeVisible();
    await expect(page.getByTestId("terminal-tab-strip")).toBeVisible();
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
    await page.getByRole("button", { name: "Session details" }).click();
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
