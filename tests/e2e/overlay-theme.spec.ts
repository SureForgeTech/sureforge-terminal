import { expect, test } from "./helpers";

for (const [appearance, surface, foreground] of [
  ["light", "rgb(243, 244, 246)", "rgb(32, 36, 44)"],
  ["dark", "rgb(33, 35, 40)", "rgb(230, 232, 237)"],
] as const) {
  test(`search, dialogs, and terminal menus use the ${appearance} app appearance`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 600 });
    await page.emulateMedia({ colorScheme: appearance });
    await page.goto("/hosts");
    await expect(page.locator("html")).toHaveAttribute("data-app-theme", appearance);

    const checkPanel = async (panel: import("@playwright/test").Locator) => {
      await expect(panel).toBeVisible();
      await expect(panel).toHaveCSS("background-color", surface);
      await expect(panel).toHaveCSS("color", foreground);
      await expect(panel).toHaveCSS("color-scheme", appearance);
    };

    await page.getByRole("button", { name: /Command Palette|Find or go to/ }).click();
    const palette = page.getByRole("dialog", { name: /Command palette|Find or go to/i });
    await checkPanel(palette);
    const query = palette.getByRole("textbox");
    await expect(query).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Add host" }).click();
    const addHost = page.getByRole("dialog", { name: "Add Host" });
    await checkPanel(addHost);
    await expect(addHost.getByRole("button", { name: "Create host" })).toBeInViewport();
    await addHost.getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("button", { name: /^Delete Production Gateway$/ }).click();
    const confirmation = page.getByRole("dialog", { name: "Delete host" });
    await checkPanel(confirmation);
    const destructive = confirmation.getByRole("button", { name: /Delete/ });
    await expect(destructive).toHaveCSS("background-color", "rgb(180, 35, 67)");
    await expect(destructive).toHaveCSS("color", "rgb(255, 255, 255)");
    await confirmation.getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("button", { name: "Open", exact: true }).first().click();
    await expect(page.getByText("mock · connected")).toBeVisible();
    const tab = page.getByRole("tablist", { name: "Terminal sessions" }).getByRole("tab").first();
    await tab.dispatchEvent("contextmenu", { clientX: 350, clientY: 145 });
    await checkPanel(page.getByRole("menu", { name: "Tab actions" }));
    await page.keyboard.press("Escape");
    await page.locator(".xterm").click({ button: "right", position: { x: 70, y: 55 } });
    await checkPanel(page.getByRole("menu", { name: "Terminal actions" }));
  });
}
