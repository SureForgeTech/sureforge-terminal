import { expect, test } from "./helpers";

// Round 6: T17 notifications + T18 dock badge + T19 auto-update + T20
// app-shell theme. All four ship as Settings toggles that persist
// across reload. The actual native integrations (notification API,
// dock badge, updater) are no-ops in browser preview; the UI surface
// is what we cover here.

test.describe("T20: app-shell theme toggle", () => {
  test("the theme picker exposes system / light / dark options", async ({ page }) => {
    await page.goto("/settings");
    const group = page.getByRole("radiogroup", { name: "App shell theme" });
    await expect(group).toBeVisible();
    for (const option of ["system", "light", "dark"] as const) {
      await expect(group.getByText(option, { exact: true })).toBeVisible();
    }
  });

  test("selecting Light updates the data-app-theme attribute on <html>", async ({ page }) => {
    await page.goto("/settings");
    await page.getByRole("radiogroup", { name: "App shell theme" }).getByText("light", { exact: true }).click();
    const theme = await page.evaluate(() => document.documentElement.dataset.appTheme);
    expect(theme).toBe("light");
  });

  test("arrow keys change the selected app appearance", async ({ page }) => {
    await page.goto("/settings");
    const systemOption = page.getByRole("radio", { name: "App shell theme system" });
    await systemOption.focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("radio", { name: "App shell theme light" })).toBeChecked();
    await expect(page.locator("html")).toHaveAttribute("data-app-theme", "light");
  });

  test("selecting Dark updates the data-app-theme attribute on <html>", async ({ page }) => {
    await page.goto("/settings");
    await page.getByRole("radiogroup", { name: "App shell theme" }).getByText("dark", { exact: true }).click();
    const theme = await page.evaluate(() => document.documentElement.dataset.appTheme);
    expect(theme).toBe("dark");
  });

  test("native light chrome keeps the sidebar and Settings opaque and readable", async ({ page }) => {
    await page.goto("/settings");
    await page.getByRole("radiogroup", { name: "App shell theme" }).getByText("light", { exact: true }).click();
    await expect(page.locator(".tw-sidebar")).toHaveCSS("background-color", "rgb(243, 244, 246)");
    await expect(page.locator(".tw-workspace-header")).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(page.locator(".tw-workspace-panel")).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(page.getByText("Workspace density", { exact: true })).toHaveCSS("color", "rgb(32, 36, 44)");

    await page.getByRole("link", { name: /^Hosts/ }).click();
    await expect(page.locator(".tw-workspace-panel")).toHaveCSS("background-color", "rgb(27, 29, 33)");
  });

  test("the theme choice persists across reload", async ({ page }) => {
    await page.goto("/settings");
    await page.getByRole("radiogroup", { name: "App shell theme" }).getByText("light", { exact: true }).click();
    await page.reload();
    const theme = await page.evaluate(() => document.documentElement.dataset.appTheme);
    expect(theme).toBe("light");
    // The radio in Settings reflects the persisted choice.
    await expect(
      page.getByRole("radio", { name: "App shell theme light" })
    ).toBeChecked();
  });
});

test.describe("T17/T18/T19: OS-integration toggles", () => {
  test("Settings exposes Native notifications + Dock badge + Update check toggles", async ({
    page,
  }) => {
    await page.goto("/settings");
    await expect(page.getByLabel("Enable native notifications")).toBeVisible();
    await expect(page.getByLabel("Enable dock badge")).toBeVisible();
    await expect(page.getByLabel("Check for updates on launch")).toBeVisible();
  });

  test("#753: Offline mode disables update controls and persists", async ({ page }) => {
    await page.goto("/settings");
    const offline = page.getByLabel("Offline mode");
    const update = page.getByLabel("Check for updates on launch");
    const check = page.getByRole("button", { name: "Check for updates" });

    await expect(offline).toBeVisible();
    await expect(offline).not.toBeChecked();
    await offline.check();
    await expect(check).toBeDisabled();
    await expect(update).toBeDisabled();

    await page.reload();
    await expect(offline).toBeChecked();
    await expect(check).toBeDisabled();
    await expect(update).toBeDisabled();

    await offline.uncheck();
    await expect(check).toBeEnabled();
    await expect(update).toBeEnabled();
  });

  test("Toggling each one persists across reload", async ({ page }) => {
    await page.goto("/settings");
    // All three default false in browser preview.
    const notif = page.getByLabel("Enable native notifications");
    const dock = page.getByLabel("Enable dock badge");
    const update = page.getByLabel("Check for updates on launch");
    await expect(notif).not.toBeChecked();
    await expect(dock).not.toBeChecked();
    await expect(update).not.toBeChecked();

    await notif.check();
    await dock.check();
    await update.check();

    await page.reload();

    await expect(page.getByLabel("Enable native notifications")).toBeChecked();
    await expect(page.getByLabel("Enable dock badge")).toBeChecked();
    await expect(page.getByLabel("Check for updates on launch")).toBeChecked();
  });
});
