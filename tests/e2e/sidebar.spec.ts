import { capture, expect, test } from "./helpers";

// Every page is reached through the sidebar: open sessions, the tools, and the
// hosts pinned by hand. Searching and grouping hosts is the Hosts page's job.

test.describe("sidebar", () => {
  test("holds sessions, tools and pinned hosts, and nothing else", async ({ page }) => {
    await page.goto("/hosts");
    const sidebar = page.getByRole("complementary", { name: "Workspace sidebar" });
    await expect(sidebar.getByRole("region", { name: "Sessions" })).toBeVisible();
    await expect(sidebar.getByRole("navigation", { name: "Primary" })).toBeVisible();
    const pinned = sidebar.getByRole("region", { name: "Pinned" });
    await expect(pinned.getByRole("button", { name: "Production Gateway" })).toBeVisible();
    await expect(sidebar.getByRole("region")).toHaveCount(2);
    await expect(sidebar.getByRole("searchbox")).toHaveCount(0);
    await capture(page, "sidebar.png");

    // With nothing pinned the section goes away.
    await page.getByRole("button", { name: "Favorite Production Gateway" }).click();
    await expect(pinned).toHaveCount(0);
  });

  test("narrow sidebar keeps a visible icon and accessible name for every route", async ({ page }) => {
    await page.setViewportSize({width: 850, height: 680});
    await page.goto("/hosts");
    const links = page.getByRole("navigation", { name: "Primary" }).getByRole("link");
    await expect(links).toHaveCount(8);
    for (const link of await links.all()) {
      await expect(link).toHaveAccessibleName(/\S/);
      await expect(link.locator("svg")).toBeVisible();
      await expect(link.locator("svg")).toHaveCSS("width", "16px");
    }
  });

  test("clicking each navigation item routes to the corresponding page", async ({ page }) => {
    await page.goto("/hosts");
    const navItems: { label: RegExp; expectedPath: RegExp }[] = [
      { label: /^Sessions/, expectedPath: /\/sessions/ },
      { label: /^Snippets/, expectedPath: /\/snippets/ },
      { label: /^Keys/, expectedPath: /\/keys/ },
      { label: /^Transfers/, expectedPath: /\/transfers/ },
      { label: /^Settings/, expectedPath: /\/settings/ },
      { label: /^Hosts/, expectedPath: /\/hosts/ },
    ];

    for (const item of navItems) {
      // Sidebar nav links are rendered inside an <a>/<NavLink> with the label
      // text. Using getByRole("link") is more stable than text alone.
      const link = page.getByRole("link", { name: item.label });
      await link.first().click();
      await expect(page).toHaveURL(item.expectedPath);
    }
  });

  test("a pinned host opens with one click", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("region", { name: "Pinned" }).getByRole("button", { name: "Production Gateway" }).click();
    await expect(page).toHaveURL(/\/sessions/);
  });
});
