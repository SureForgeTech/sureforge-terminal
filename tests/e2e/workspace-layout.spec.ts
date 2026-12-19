import { expect, test } from "./helpers";

const sizes = [
  { width: 960, height: 600 },
  { width: 1400, height: 900 },
];

for (const size of sizes) {
  test.describe(`workspace at ${size.width} × ${size.height}`, () => {
    test.use({ viewport: size });

    for (const density of ["Compact", "Comfortable"]) {
      test(`host rows remain readable and stationary in ${density.toLowerCase()} density`, async ({ page }) => {
        await page.goto("/settings");
        await page.getByRole("button", { name: density.toLowerCase(), exact: true }).click();
        await page.getByRole("link", { name: /^Hosts —/ }).click();

        const inventory = page.getByRole("list", { name: "Host inventory" });
        const rows = inventory.getByRole("listitem");
        const billing = rows.filter({ hasText: "Billing API" });
        const details = billing.getByRole("button", { name: /Billing API.*billing-api/ });
        const favorite = billing.getByRole("button", { name: "Favorite Billing API" });
        await expect(rows).toHaveCount(4);
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(inventory.getByText(/@billing-api-02\.use1\.internal:2222$/)).toBeInViewport();
        await expect(rows.filter({ hasText: "Production Gateway" })).toBeInViewport({ ratio: 1 });
        expect(await inventory.evaluate((list) => list.scrollWidth)).toBe(await inventory.evaluate((list) => list.clientWidth));
        expect(await details.evaluate((button) =>
          Array.from(button.querySelectorAll("[title]")).every((label) => label.clientWidth >= label.scrollWidth)
        )).toBe(true);

        const before = await Promise.all((await rows.all()).map((row) => row.boundingBox()));
        const detailsBefore = await details.boundingBox();
        await favorite.hover();
        expect(await details.boundingBox()).toEqual(detailsBefore);
        await favorite.click();
        await expect(favorite).toHaveAttribute("aria-pressed", "true");
        expect(await details.boundingBox()).toEqual(detailsBefore);
        expect(await Promise.all((await rows.all()).map((row) => row.boundingBox()))).toEqual(before);

        await details.focus();
        await page.keyboard.press("Enter");
        await expect(page.getByRole("dialog", { name: "Billing API" })).toBeVisible();
        expect(await Promise.all((await rows.all()).map((row) => row.boundingBox()))).toEqual(before);
        await page.keyboard.press("Escape");
        await expect(details).toBeFocused();
        expect(await details.boundingBox()).toEqual(detailsBefore);
      });
    }

    test("switching tabs and opening session tools keeps the terminal frame stationary", async ({ page }) => {
      await page.goto("/hosts");
      const inventory = page.getByRole("list", { name: "Host inventory" });
      await inventory.getByRole("listitem").filter({ hasText: "Billing API" })
        .getByRole("button", { name: "Open", exact: true }).click();
      await page.getByRole("link", { name: /^Hosts —/ }).click();
      await inventory.getByRole("listitem").filter({ hasText: "Production Gateway" })
        .getByRole("button", { name: "Open", exact: true }).click();

      const tabs = page.getByRole("tablist", { name: "Terminal sessions" });
      const billing = tabs.getByRole("tab", { name: /Billing API/ });
      const production = tabs.getByRole("tab", { name: /Production Gateway/ });
      await expect(production).toHaveAttribute("aria-selected", "true");
      const frame = page.getByRole("tabpanel");
      const before = await frame.boundingBox();
      const tabBefore = await production.boundingBox();
      await billing.hover();
      expect(await production.boundingBox()).toEqual(tabBefore);
      await billing.click();
      await expect(billing).toHaveAttribute("aria-selected", "true");
      expect(await frame.boundingBox()).toEqual(before);
      expect(await production.boundingBox()).toEqual(tabBefore);
      await billing.press("End");
      await expect(production).toBeFocused();
      await expect(production).toHaveAttribute("aria-selected", "true");
      expect(await frame.boundingBox()).toEqual(before);

      const history = page.getByText("Command history", { exact: true });
      await history.click();
      await expect(page.getByRole("searchbox", { name: "Search command history" })).toBeVisible();
      expect(await frame.boundingBox()).toEqual(before);
      await history.click();

      if (size.width === 960) {
        await page.getByRole("button", { name: "Session details", exact: true }).click();
        await expect(page.getByRole("complementary", { name: "Session details" })).toBeVisible();
        expect(await frame.boundingBox()).toEqual(before);
        await page.getByRole("button", { name: "Close details" }).click();
        expect(await frame.boundingBox()).toEqual(before);
      }
    });
  });
}

test("the left and right rails collapse independently and keep the terminal mounted", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/hosts");
  await page.getByRole("listitem").filter({ hasText: "Billing API" })
    .getByRole("button", { name: "Open", exact: true }).click();

  const sidebar = page.getByRole("complementary", { name: "Workspace sidebar" });
  const sidebarToggle = page.getByRole("button", { name: "Sidebar", exact: true });
  const details = page.getByRole("complementary", { name: "Session details" });
  const detailsToggle = page.getByRole("button", { name: "Session details", exact: true });
  const terminal = page.getByRole("tabpanel");
  const before = (await terminal.boundingBox())!.width;
  const terminalInput = terminal.locator(".xterm-helper-textarea");
  await expect(page.getByText("mock · connected")).toBeVisible();
  const originalTerminal = await terminalInput.elementHandle();
  await expect(sidebarToggle).toHaveAttribute("aria-expanded", "true");
  await expect(detailsToggle).toHaveAttribute("aria-expanded", "true");

  await sidebarToggle.click();
  await expect(sidebar).toBeHidden();
  await expect(details).toBeVisible();
  const withLeftCollapsed = (await terminal.boundingBox())!.width;
  expect(withLeftCollapsed).toBeGreaterThan(before);

  await detailsToggle.focus();
  await page.keyboard.press("Enter");
  await expect(detailsToggle).toHaveAttribute("aria-expanded", "false");
  await expect(details).toBeHidden();
  expect((await terminal.boundingBox())!.width).toBeGreaterThan(withLeftCollapsed);
  expect(await terminalInput.evaluate((element, original) => element === original, originalTerminal)).toBe(true);

  await page.reload();
  await expect(sidebarToggle).toHaveAttribute("aria-expanded", "false");
  await expect(detailsToggle).toHaveAttribute("aria-expanded", "false");
  await expect(sidebar).toBeHidden();
  await expect(details).toBeHidden();

  await sidebarToggle.click();
  await detailsToggle.click();
  await expect(sidebar).toBeVisible();
  await expect(details).toBeVisible();
  await expect(page.getByText("mock · connected")).toBeVisible();
});
