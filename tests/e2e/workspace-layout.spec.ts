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

      const history = page.getByRole("button", { name: "Command history" });
      await history.click();
      await expect(page.getByRole("dialog", { name: "Command history" })).toBeVisible();
      expect(await frame.boundingBox()).toEqual(before);
      await page.keyboard.press("Escape");
      await expect(history).toBeFocused();

      if (size.width === 960) {
        await page.getByRole("button", { name: "Show session details", exact: true }).click();
        await expect(page.getByRole("complementary", { name: "Session details" })).toBeVisible();
        expect(await frame.boundingBox()).toEqual(before);
        await page.getByRole("button", { name: "Hide session details" }).click();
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
  const hideSidebar = sidebar.getByRole("button", { name: "Hide sidebar" });
  const showSidebar = page.getByRole("button", { name: "Show sidebar" });
  const details = page.getByRole("complementary", { name: "Session details" });
  const hideDetails = details.getByRole("button", { name: "Hide session details" });
  const showDetails = page.getByRole("button", { name: "Show session details" });
  const terminal = page.getByRole("tabpanel");
  const before = (await terminal.boundingBox())!.width;
  const terminalInput = terminal.locator(".xterm-helper-textarea");
  await expect(page.getByText("mock · connected")).toBeVisible();
  const originalTerminal = await terminalInput.elementHandle();
  await expect(hideSidebar).toHaveAttribute("aria-expanded", "true");
  await expect(hideDetails).toHaveAttribute("aria-expanded", "true");

  await hideSidebar.click();
  await expect(showSidebar).toBeFocused();
  await expect(sidebar).toBeHidden();
  await expect(details).toBeVisible();
  const withLeftCollapsed = (await terminal.boundingBox())!.width;
  expect(withLeftCollapsed).toBeGreaterThan(before);

  await hideDetails.focus();
  await page.keyboard.press("Enter");
  await expect(showDetails).toHaveAttribute("aria-expanded", "false");
  await expect(details).toBeHidden();
  expect((await terminal.boundingBox())!.width).toBeGreaterThan(withLeftCollapsed);
  expect(await terminalInput.evaluate((element, original) => element === original, originalTerminal)).toBe(true);

  await page.reload();
  await expect(showSidebar).toHaveAttribute("aria-expanded", "false");
  await expect(showDetails).toHaveAttribute("aria-expanded", "false");
  await expect(sidebar).toBeHidden();
  await expect(details).toBeHidden();

  await showSidebar.click();
  await showDetails.click();
  await expect(sidebar).toBeVisible();
  await expect(details).toBeVisible();
  await expect(page.getByText("mock · connected")).toBeVisible();
});

test("both panels resize and focus mode keeps the same terminal open", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/hosts");
  await page.getByRole("listitem").filter({ hasText: "Billing API" })
    .getByRole("button", { name: "Open", exact: true }).click();
  const left = page.getByRole("complementary", { name: "Workspace sidebar" });
  const right = page.getByRole("complementary", { name: "Session details" });
  const leftHandle = page.getByRole("separator", { name: "Resize sidebar" });
  const rightHandle = page.getByRole("separator", { name: "Resize session details" });
  const input = page.getByRole("tabpanel").locator(".xterm-helper-textarea");
  await expect(page.getByText("mock · connected")).toBeVisible();
  const original = await input.elementHandle();

  const leftBefore = (await left.boundingBox())!.width;
  const leftDivider = (await leftHandle.boundingBox())!;
  const pointerX = leftDivider.x + leftDivider.width / 2;
  await page.mouse.move(pointerX, leftDivider.y + leftDivider.height / 2);
  await page.mouse.down();
  await page.mouse.move(pointerX + 32, leftDivider.y + leftDivider.height / 2);
  await page.mouse.up();
  await expect.poll(async () => (await left.boundingBox())!.width).toBe(leftBefore + 32);

  const rightBefore = (await right.boundingBox())!.width;
  await rightHandle.press("Shift+ArrowLeft");
  await expect.poll(async () => (await right.boundingBox())!.width).toBe(rightBefore + 32);

  await page.getByRole("button", { name: "Focus terminal" }).click();
  await expect(left).toBeHidden();
  await expect(right).toBeHidden();
  expect(await input.evaluate((node, previous) => node === previous, original)).toBe(true);
  await page.getByRole("button", { name: "Exit focus" }).click();
  await expect(left).toBeVisible();
  await expect(right).toBeVisible();

  await page.reload();
  await expect.poll(async () => (await left.boundingBox())!.width).toBe(leftBefore + 32);
  await expect.poll(async () => (await right.boundingBox())!.width).toBe(rightBefore + 32);
});

test("both panels remain draggable at the minimum Mac window width", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 720 });
  await page.goto("/hosts");
  await page.getByRole("listitem").filter({ hasText: "Billing API" })
    .getByRole("button", { name: "Open", exact: true }).click();
  const left = page.getByRole("complementary", { name: "Workspace sidebar" });
  const right = page.getByRole("complementary", { name: "Session details" });

  // Open the overlay first, then drag each edge where it meets the workspace.
  await page.getByRole("button", { name: "Show session details" }).click();
  for (const { panel, name, delta } of [
    { panel: left, name: "Resize sidebar", delta: 24 },
    { panel: right, name: "Resize session details", delta: -24 },
  ]) {
    const before = (await panel.boundingBox())!.width;
    const handle = page.getByRole("separator", { name });
    const box = (await handle.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + delta, y);
    await page.mouse.up();
    await expect.poll(async () => (await panel.boundingBox())!.width).toBe(before + 24);
  }

  await page.getByRole("button", { name: "Focus terminal" }).click();
  await expect(left).toBeHidden();
  await expect(right).toBeHidden();
  await page.getByRole("button", { name: "Exit focus" }).click();
  await expect(left).toBeVisible();
  await expect(right).toBeVisible();

  await page.setViewportSize({ width: 1200, height: 600 });
  await page.getByRole("separator", { name: "Resize sidebar" }).press("End");
  await page.getByRole("separator", { name: "Resize session details" }).press("End");
  await expect(page.getByRole("tabpanel").getByRole("heading", { name: "Billing API" }).first()).toBeVisible();
});

test("closing the last terminal in focus mode restores the sidebar", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/hosts");
  const sidebar = page.getByRole("complementary", { name: "Workspace sidebar" });
  const openHost = page.getByRole("listitem").filter({ hasText: "Billing API" })
    .getByRole("button", { name: "Open", exact: true });

  await openHost.click();
  await page.getByRole("button", { name: "Focus terminal" }).click();
  await expect(sidebar).toBeHidden();
  await page.getByRole("tabpanel").getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByText("No active terminal sessions")).toBeVisible();
  await expect(sidebar).toBeVisible();

  await sidebar.getByRole("link", { name: /^Hosts/ }).click();
  await openHost.click();
  await expect(page.getByRole("button", { name: "Focus terminal" })).toBeVisible();
  await expect(sidebar).toBeVisible();
});
