import { expect, test  } from "./helpers";

// Coverage for /settings — every visible panel and the primary toggle for
// each. App and terminal appearance, demo workspace, identities manager,
// workspace backup, and remote sync trust policy.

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

  test("demo state and the action that changes it are clear in both workspaces", async ({ page }) => {
    await page.goto("/settings");
    const banner = page.getByRole("status", { name: "Demo mode" });
    await expect(banner).toContainText("Connections are simulated");
    await expect(page.getByRole("link", { name: "Open demo workspace" })).toHaveCount(0);
    await banner.getByRole("link", { name: "Leave demo" }).click();
    await expect(banner).toHaveCount(0);

    await page.goto("/settings?demo=0");
    await expect(page.getByText("Off in this tab, which uses your own hosts.")).toBeVisible();
    const open = page.getByRole("link", { name: "Open demo workspace" });
    await expect(open).toHaveAttribute("href", "/?demo=1");
    await expect(open).toHaveAccessibleDescription(/^Off in this tab/);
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

  test("at the minimum window size every section link jumps to its heading from the keyboard", async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 600 });
    await page.goto("/settings");
    const navigation = page.getByRole("navigation", { name: "Settings sections" });
    for (const name of ["App appearance", "Terminal appearance", "Behavior", "Connections", "Backup & trust"]) {
      const link = navigation.getByRole("link", { name, exact: true });
      await expect(link).toBeInViewport({ ratio: 1 });
      await link.focus();
      await page.keyboard.press("Enter");
      const heading = page.getByRole("heading", { name, exact: true, level: 2 });
      await expect(heading).toBeFocused();
      await expect(heading).toBeInViewport({ ratio: 1 });
      // The section links stay pinned at the top and must not cover the heading.
      const navigationBox = await navigation.boundingBox();
      const headingBox = await heading.boundingBox();
      expect(headingBox!.y).toBeGreaterThanOrEqual(navigationBox!.y + navigationBox!.height);
    }
  });

  for (const { section, role, control } of [
    { section: "Terminal appearance", role: "combobox", control: "Terminal theme" },
    { section: "Backup & trust", role: "button", control: "Export backup" },
  ] as const) {
    test(`at the minimum window size one jump from the top shows ${control}`, async ({ page }) => {
      await page.setViewportSize({ width: 960, height: 600 });
      await page.goto("/settings");
      const link = page.getByRole("link", { name: section, exact: true });
      await link.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole(role, { name: control, exact: true })).toBeInViewport({ ratio: 1 });
    });
  }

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

  test("Workspace backup: Export + Import buttons present", async ({ page }) => {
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
