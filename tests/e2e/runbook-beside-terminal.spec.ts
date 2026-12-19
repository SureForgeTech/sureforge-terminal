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
