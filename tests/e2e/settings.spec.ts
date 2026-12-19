import { expect, test  } from "./helpers";

// Coverage for /settings — every visible panel and the primary toggle for
// each. Workspace preferences, terminal theme, runtime mode, identities
// manager, local config bundle, and remote sync trust policy.

test.describe("settings page", () => {
  test("page heading + every panel header renders", async ({ page }) => {
    await page.goto("/settings");
    await expect(page.getByRole("heading", { name: "Settings" }).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: "App appearance", exact: true })).toBeVisible();
    await expect(page.getByText("Terminal theme", { exact: true })).toBeVisible();
    await expect(page.getByText("Reusable identities", { exact: true })).toBeVisible();
    await expect(page.getByText("Back up or restore your workspace", { exact: true })).toBeVisible();
    await expect(page.getByText("Remote sync trust policy", { exact: true })).toBeVisible();
  });

  test("Workspace density toggle exposes Compact + Comfortable", async ({ page }) => {
    await page.goto("/settings");
    await expect(page.getByRole("button", { name: "Compact" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Comfortable" })).toBeVisible();
    // Click Comfortable then back to Compact — both should work as toggles.
    await page.getByRole("button", { name: "Comfortable" }).click();
    await page.getByRole("button", { name: "Compact" }).click();
  });

  test("Section shortcuts switch can be toggled", async ({ page }) => {
    await page.goto("/settings");
    const toggle = page.getByRole("checkbox", { name: "Section shortcuts" });
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await expect(toggle).not.toBeChecked();
  });

  test("Runtime mode toggle is present", async ({ page }) => {
    await page.goto("/settings");
    await expect(page.getByRole("status", { name: "Demo mode" })).toBeVisible();
  });

  test("Terminal theme picker exposes the auto + named themes", async ({ page }) => {
    await page.goto("/settings");
    const picker = page.getByRole("combobox", { name: "Terminal theme" });
    await expect(picker).toBeVisible();
    await expect(picker.locator("option")).toHaveText([
      "Auto (match system)", "Slate Emerald", "Graphite", "Solarized Dark", "Solarized Light",
      "Monokai", "Nord", "High Contrast Light",
    ]);
  });

  test("Graphite updates the terminal preview and survives a reload", async ({ page }) => {
    await page.goto("/settings");
    const picker = page.getByRole("combobox", { name: "Terminal theme" });
    await expect(picker).toHaveValue("graphite");
    await picker.selectOption("slate-emerald");
    await page.reload();
    await expect(picker).toHaveValue("slate-emerald");
    await picker.selectOption("graphite");
    const preview = page.getByLabel("Terminal font and theme preview");
    await expect(preview).toHaveCSS("background-color", "rgb(23, 25, 29)");
    await page.reload();
    await expect(picker).toHaveValue("graphite");
    await expect(preview).toHaveCSS("color", "rgb(229, 232, 239)");
  });

  test("Settings section links focus their destination", async ({ page }) => {
    await page.goto("/settings");
    await page.setViewportSize({ width: 960, height: 600 });
    const appearance = page.getByRole("link", { name: "Terminal appearance" });
    await appearance.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Terminal appearance" })).toBeFocused();
    const backup = page.getByRole("link", { name: "Backup & trust" });
    await backup.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Backup & trust" })).toBeFocused();
  });

  test("Identities panel: Add identity opens the inline editor", async ({ page }) => {
    await page.goto("/settings");
    await page.getByRole("button", { name: "Add identity" }).click();
    await expect(page.getByText(/New identity/i)).toBeVisible();
    // Form requires Label + Username + key path. Submitting it empty must not
    // create anything: it shows what is missing and keeps the editor open.
    const createBtn = page.getByRole("button", { name: "Create identity" });
    await expect(createBtn).toBeEnabled();
    await createBtn.click();
    await expect(page.getByText("A label is required.")).toBeVisible();
    await expect(page.getByText("A username is required.")).toBeVisible();
    await expect(page.getByText("A private key path is required.")).toBeVisible();
    await expect(page.getByLabel("Identity label")).toBeFocused();
    await expect(page.getByText(/New identity/i)).toBeVisible();
    // Cancel out without persisting.
    await page.getByRole("button", { name: "Cancel" }).click();
  });

  test("Identities panel: list renders the seeded entries", async ({ page }) => {
    await page.goto("/settings");
    // Seeded sample identities include "Deploy Shared Key (deploy)" and the
    // "MacBook Pro ED25519 (ops)" labels.
    await expect(page.getByText(/MacBook Pro ED25519/).first()).toBeVisible();
  });

  test("Back up or restore your workspace: Export + Import buttons present", async ({ page }) => {
    await page.goto("/settings");
    await expect(page.getByRole("button", { name: "Export backup" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Import backup" })).toBeVisible();
  });

  test("Remote sync trust policy: Export + Import + toggle visible", async ({ page }) => {
    await page.goto("/settings");
    await expect(page.getByRole("button", { name: "Export trust policy" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Import trust policy" })).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Allow unknown keys|Require trusted keys/ })
    ).toBeVisible();
  });

  test("Trusted key editor accepts an input pair", async ({ page }) => {
    await page.goto("/settings");
    const keyIdInput = page.getByPlaceholder("wrap-key-1");
    await keyIdInput.fill("test-key-id");
    await expect(keyIdInput).toHaveValue("test-key-id");
    // Reset form so we don't bleed.
    await page.getByRole("button", { name: "Reset form" }).click();
    await expect(keyIdInput).toHaveValue("");
  });
});
