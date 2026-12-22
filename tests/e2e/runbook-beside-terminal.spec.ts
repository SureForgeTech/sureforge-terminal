import { expect, test } from "./helpers";

test("keeps terminal output visible while advancing a runbook", async ({ page }) => {
  await page.goto("/hosts");
  await page.getByRole("button", { name: "Open", exact: true }).first().click();
  await expect(page.getByText("mock · connected")).toBeVisible();
  await page.getByRole("link", { name: /^Runbooks —/ }).click();
  await page.getByLabel("Name", { exact: true }).fill("Check the session");
  await page.getByRole("button", { name: "Add step", exact: true }).click();
  await page.getByRole("textbox", { name: "Step 1" }).fill("pwd");
  await page.getByRole("button", { name: "Add step", exact: true }).click();
  await page.getByRole("textbox", { name: "Step 2" }).fill("whoami");
  await page.getByRole("button", { name: "Create runbook" }).click();
  await page.getByRole("link", { name: "Open beside terminal" }).click();

  const runbook = page.getByRole("region", { name: "Runbook beside terminal" });
  const terminal = page.locator(".xterm-helper-textarea");
  await expect(runbook).toContainText("pwd");
  await expect(terminal).toBeVisible();
  await runbook.getByRole("button", { name: "Run next step" }).click();
  await expect(runbook.getByRole("status")).toContainText("Queued step 1");
  await expect(runbook).toContainText("whoami");
  await runbook.getByRole("button", { name: "Close runbook" }).click();
  await expect(runbook).toBeHidden();
  await expect(terminal).toBeVisible();
});

test("steps through a runbook by keyboard across two open sessions", async ({ page }) => {
  await page.goto("/runbooks");
  await page.getByLabel("Name", { exact: true }).fill("Two sessions");
  for (const [index, command] of ["pwd", "whoami"].entries()) {
    await page.getByRole("button", { name: "Add step", exact: true }).press("Enter");
    await page.getByRole("textbox", { name: `Step ${index + 1}` }).fill(command);
  }
  await page.getByRole("button", { name: "Create runbook" }).press("Enter");
  await page.getByRole("link", { name: "Go to Hosts" }).press("Enter");
  await page.getByRole("button", { name: "Open", exact: true }).first().click();
  await expect(page.getByText("mock · connected")).toBeVisible();
  await page.getByRole("button", { name: "Duplicate tab" }).click();
  await expect(page.getByRole("tab")).toHaveCount(2);

  await page.getByRole("link", { name: /^Runbooks —/ }).press("Enter");
  await page.getByRole("link", { name: "Open beside terminal" }).press("Enter");
  const runbook = page.getByRole("region", { name: "Runbook beside terminal" });
  await expect(runbook).toBeFocused();
  await runbook.getByRole("button", { name: "Run next step" }).press("Enter");
  await expect(runbook.getByRole("status")).toContainText("Queued step 1");

  // Switching from the sidebar rewrites the address; the runbook stays open.
  const sidebarSessions = page.locator("aside button").filter({ hasText: /connected/i });
  await expect(sidebarSessions).toHaveCount(2);
  await sidebarSessions.first().press("Enter");
  await expect(page.getByRole("tab").first()).toHaveAttribute("aria-selected", "true");
  await expect(page).not.toHaveURL(/runbook=/);
  await expect(runbook).toContainText("Step 2 of 2");
  const visibleOutput = page.locator(".xterm-rows:visible");
  await expect(visibleOutput).toHaveCount(1);
  await expect(visibleOutput).not.toContainText("pwd");

  await runbook.getByRole("button", { name: "Run next step" }).press("Enter");
  await expect(runbook).toContainText("All steps were queued");
  await expect(runbook).toBeFocused();
  await expect(visibleOutput).toContainText("whoami");
  await page.getByRole("tab").nth(1).click();
  await expect(visibleOutput).toContainText("pwd");
  await expect(visibleOutput).not.toContainText("whoami");
  await runbook.getByRole("button", { name: "Close runbook" }).press("Enter");
  await expect(runbook).toBeHidden();
});
