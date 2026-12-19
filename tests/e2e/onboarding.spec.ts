import { expect, test } from "./helpers";

// Cold-start onboarding bundle: T01 sidebar Local terminal +
// T02 WelcomePanel + T03 ImportSshCallout + T04 demo-mode toggle +
// T05 FirstRunTour.
//
async function openLiveWorkspace(page: import("@playwright/test").Page) {
  await page.goto("/hosts?demo=0");
}

test.describe("T01: sidebar Local terminal quick-launch", () => {
  test("clicking Local terminal opens a session", async ({ page }) => {
    await page.goto("/hosts");
    const localBtn = page.getByRole("button", { name: "Open local terminal" });
    await expect(localBtn).toBeVisible();
    await localBtn.click();
    await expect(page).toHaveURL(/\/sessions/);
  });

  test("clicking Local terminal twice reuses the existing tab", async ({ page }) => {
    await page.goto("/hosts");
    const localBtn = page.getByRole("button", { name: "Open local terminal" });
    await localBtn.click();
    await expect(page).toHaveURL(/\/sessions\?tabId=/);
    const firstUrl = page.url();
    // Click again from the sidebar — should focus the same tab, not
    // open a new one. URL stays on the same tabId.
    await localBtn.click();
    await expect(page).toHaveURL(/\/sessions\?tabId=/);
    expect(page.url()).toBe(firstUrl);
  });
});

test.describe("T02: cold-start WelcomePanel", () => {
  test("renders the welcome region when inventory is empty", async ({ page }) => {
    await openLiveWorkspace(page);
    await expect(page.getByRole("region", { name: "Welcome to Terminal Workspace" })).toBeVisible();
    // All four CTAs are present.
    await expect(page.getByRole("button", { name: /Import ~\/.ssh\/config/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Add a host manually/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Open a local terminal/ })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open demo workspace" })).toBeVisible();
  });

  test("Add host CTA opens the editor", async ({ page }) => {
    await openLiveWorkspace(page);
    await page.getByRole("button", { name: /Add a host manually/ }).click();
    await expect(page.getByRole("heading", { name: "Add Host" })).toBeVisible();
    // Cancel out so we don't pollute next test's state.
    await page.getByRole("button", { name: "Cancel" }).click();
  });
});

test("keeps demo inventory and sessions out of the live workspace", async ({ page }) => {
  await openLiveWorkspace(page);
  await expect(page.getByText("Your inventory is empty")).toBeVisible();
  await page.context().route("**/api/backend/status", (route) => route.fulfill({ json: { ok: true } }));
  const demoPromise = page.waitForEvent("popup");
  await page.getByRole("link", { name: "Open demo workspace" }).click();
  const demo = await demoPromise;
  await expect(demo.getByRole("status", { name: "Demo mode" })).toBeVisible();
  await expect(demo.getByText("Production Gateway").first()).toBeVisible();
  await demo.getByRole("button", { name: "Open", exact: true }).first().click();
  await expect(demo.getByText("mock · connected")).toBeVisible();

  await demo.getByRole("link", { name: /^Settings/ }).click();
  await expect(demo.getByRole("button", { name: "Export config" })).toBeDisabled();
  await demo.getByRole("link", { name: "Leave demo" }).click();
  await expect(demo.getByText("Your inventory is empty")).toBeVisible();
  await expect(demo.getByRole("status", { name: "Demo mode" })).toHaveCount(0);
  await expect(page.getByText("Your inventory is empty")).toBeVisible();
});

test.describe("T03: ImportSshCallout banner", () => {
  test("renders once when inventory has hosts and the user hasn't dismissed it", async ({
    page,
  }) => {
    // Default state has seeded hosts (demoModeEnabled = true) and the
    // app-store starts with sawImportCallout = false — so the callout
    // should appear on first /hosts visit.
    await page.goto("/hosts");
    const callout = page.getByRole("status", { name: "Import SSH config callout" });
    await expect(callout).toBeVisible();
  });

  test("dismissing the callout persists across reload", async ({ page }) => {
    await page.goto("/hosts");
    const callout = page.getByRole("status", { name: "Import SSH config callout" });
    await expect(callout).toBeVisible();
    await page.getByRole("button", { name: "Dismiss import callout" }).click();
    await expect(callout).toHaveCount(0);
    // Reload — the dismissal is persisted.
    await page.reload();
    await expect(page.getByRole("status", { name: "Import SSH config callout" })).toHaveCount(0);
  });
});

test.describe("T05: FirstRunTour", () => {
  test("renders on first run and dismissing it persists across reload", async ({ page }) => {
    await openLiveWorkspace(page);
    const tour = page.getByRole("status", { name: "First-run tour" });
    await expect(tour).toBeVisible();
    // Spot-check the documented shortcuts appear.
    await expect(page.getByRole("button", { name: "All keyboard shortcuts" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Jump anywhere" })).toBeVisible();
    // Dismiss it.
    await page.getByRole("button", { name: "Dismiss first-run tour" }).click();
    await expect(tour).toHaveCount(0);
    // Persists across reload.
    await page.reload();
    await expect(page.getByRole("status", { name: "First-run tour" })).toHaveCount(0);
  });

  test("clicking 'All keyboard shortcuts' inside the tour opens the cheatsheet", async ({ page }) => {
    await openLiveWorkspace(page);
    await page.getByRole("button", { name: "All keyboard shortcuts" }).click();
    await expect(page.getByRole("heading", { name: "Keyboard shortcuts" })).toBeVisible();
  });
});
