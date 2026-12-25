import { capture, expect, test } from "./helpers";

// Comprehensive coverage for /hosts: every primary button on the page,
// the filter bar, the editor flow, the delete confirm, and the SSH config
// import dialog. Replaces the slim original spec which only verified
// seeded text.

test.describe("hosts page", () => {
  test("seeded hosts render with names and addresses", async ({ page }) => {
    await page.goto("/hosts");
    await expect(page.getByText("Production Gateway").first()).toBeVisible();
    await expect(page.getByText("Billing API").first()).toBeVisible();
    const production = page.getByRole("list", { name: "Host inventory" })
      .getByRole("button", { name: /Production Gateway.*bastion/ });
    await expect(production).toContainText("bastion.acme.internal");
  });

  test("clicking the Billing API row reveals the trusted-key state", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("list", { name: "Host inventory" })
      .getByRole("button", { name: /Billing API.*billing-api/ }).click();
    const details = page.getByRole("dialog", { name: "Billing API" });
    await expect(details.getByText("Deploy Shared Key")).toBeVisible();
    await expect(details.getByText(/ssh-ed25519 · trusted/i)).toBeVisible();
  });

  test("toolbar exposes Add host, Import SSH config, Reset filters", async ({ page }) => {
    await page.goto("/hosts");
    await expect(page.getByRole("button", { name: "Add host" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Import SSH config" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Reset filters" })).toBeVisible();
  });

  test("Add host opens the editor modal with empty fields", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Add host" }).click();
    await expect(page.getByRole("heading", { name: "Add Host" })).toBeVisible();
    // Required fields are present.
    await expect(page.getByText("Label", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Protocol", { exact: true }).first()).toBeVisible();
    // Cancel closes the modal without persisting.
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("heading", { name: "Add Host" })).toHaveCount(0);
  });

  test("Add host: filling required fields enables Create host and persists", async ({ page }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Add host" }).click();

    // The HostEditor labels its fields via wrapping <label> elements
    // containing a <span>. We address the inputs by placeholder text
    // which is more stable than implicit-label resolution.
    await page.getByPlaceholder("Production Gateway").fill("E2E Test Host");
    await page.getByPlaceholder("bastion.acme.internal").fill("e2e.example.com");
    await page.getByPlaceholder("ops").fill("e2e-user");

    const createButton = page.getByRole("button", { name: "Create host" });
    await expect(createButton).toBeEnabled();
    await createButton.click();

    // The editor closes, the new host appears in the list, and the save
    // is confirmed in place — the modal closing alone used to be the only
    // feedback that anything happened.
    await expect(page.getByRole("heading", { name: "Add Host" })).toHaveCount(0);
    await expect(page.getByText("E2E Test Host").first()).toBeVisible();
    const confirmation = page.getByRole("status", { name: "Host save confirmation" });
    await expect(confirmation).toBeVisible();
    await expect(confirmation).toContainText("E2E Test Host");
    await confirmation.getByRole("button", { name: "Dismiss save confirmation" }).click();
    await expect(confirmation).toHaveCount(0);
  });

  test("Add host: an invalid form submits nothing and explains why (form-validation regression guard)", async ({
    page,
  }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Add host" }).click();
    const submit = page.getByRole("button", { name: "Create host" });
    // Submitting is available so an attempt can explain what is missing,
    // but it must never save an invalid host.
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(page.getByRole("heading", { name: "Add Host" })).toBeVisible();
    await expect(page.getByText("A label is required.")).toBeVisible();
    await expect(page.getByText("A hostname is required.")).toBeVisible();
    // A username is required for SSH too: no "root" is assumed anywhere.
    await expect(page.getByText("A username is required.")).toBeVisible();
    await expect(page.getByPlaceholder("Production Gateway")).toBeFocused();

    await page.getByPlaceholder("Production Gateway").fill("L");
    await page.getByPlaceholder("bastion.acme.internal").fill("h");
    await page.getByPlaceholder("ops").fill("u");
    await expect(page.getByText(/fields still need attention/)).toHaveCount(0);
  });

  test("Edit existing host shows the populated form", async ({ page }) => {
    await page.goto("/hosts");
    // Scope to <main> — the sidebar Pinned section also renders buttons
    // with the host label, which would win .first() otherwise.
    await page.getByRole("main").getByRole("button", { name: /Billing API/ }).first().click();
    const editButtons = page.getByRole("button", { name: /^Edit$/ });
    await editButtons.first().click();
    await expect(page.getByRole("heading", { name: /Edit / })).toBeVisible();
    // Cancel out so we don't mutate state.
    await page.getByRole("button", { name: "Cancel" }).click();
  });

  test("the search box narrows the list by name, address and group", async ({ page }) => {
    await page.goto("/hosts");
    const search = page.getByRole("searchbox", { name: "Search hosts" });
    const rows = page.getByRole("list", { name: "Host inventory" }).getByRole("listitem");
    await expect(rows).toHaveCount(4);
    for (const words of ["billing", "billing-api-02"]) {
      await search.fill(words);
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText("Billing API");
    }
    await search.fill("acme / production");
    await expect(rows.filter({ hasText: "Production Gateway" })).toHaveCount(1);
    await expect(rows.filter({ hasText: "Edge Router" })).toHaveCount(0);
    await search.fill("");
    await expect(rows).toHaveCount(4);
  });

  test("a group can be renamed and removed, and a host moved to another group", async ({ page }) => {
    await page.goto("/hosts");
    const filter = page.getByRole("combobox", { name: "Filter by group" });
    const rows = page.getByRole("list", { name: "Host inventory" }).getByRole("listitem");
    await expect(page.getByRole("button", { name: "Rename group" })).toHaveCount(0);

    await filter.selectOption("Acme / Production");
    const grouped = await rows.count();
    await capture(page, "hosts-group.png");
    await page.getByRole("button", { name: "Rename group" }).click();
    const name = page.getByRole("dialog", { name: "Rename group" }).getByRole("textbox", { name: "Group name" });
    await expect(name).toBeFocused();
    // "all" is a name like any other, not the "All groups" choice.
    await name.fill("all");
    await name.press("Enter");
    await expect(rows).toHaveCount(grouped);
    await page.getByRole("button", { name: "Rename group" }).click();
    await name.fill("Acme / Live");
    await name.press("Enter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(filter).toHaveValue("Acme / Live");
    await expect(rows).toHaveCount(grouped);
    await expect(filter.locator("option", { hasText: "Acme / Production" })).toHaveCount(0);

    await page.getByRole("button", { name: "Remove group" }).click();
    await page.getByRole("dialog", { name: "Remove group" }).getByRole("button", { name: "Remove group" }).click();
    await expect(filter.locator("option:checked")).toHaveText("All groups");
    await expect(filter).toBeFocused();
    await expect(rows).toHaveCount(4);
    await filter.selectOption({ label: "No group" });
    await expect(rows).toHaveCount(grouped);
    await expect(page.getByRole("button", { name: "Rename group" })).toHaveCount(0);

    await rows.filter({ hasText: "Production Gateway" }).getByRole("button", { name: "Edit" }).click();
    const editor = page.getByRole("dialog", { name: /^Edit / });
    const advanced = editor.getByRole("button", { name: /advanced settings/ });
    if ((await advanced.getAttribute("aria-expanded")) !== "true") {
      await advanced.click();
    }
    await editor.getByRole("combobox", { name: "Group" }).fill("Night shift");
    await editor.getByRole("button", { name: "Save changes" }).click();
    await filter.selectOption("Night shift");
    await expect(rows).toHaveCount(1);
  });

  test("Reset filters clears the search query", async ({ page }) => {
    await page.goto("/hosts");
    const search = page.getByRole("searchbox", { name: "Search hosts" });
    await search.fill("billing");
    await expect(search).toHaveValue("billing");
    await page.getByRole("button", { name: "Reset filters" }).click();
    await expect(search).toHaveValue("");
  });

  test("Import SSH config opens a file chooser and accepts a parsed file", async ({ page }) => {
    await page.goto("/hosts");

    const sshConfig = `Host imported-host
  HostName imported.example.com
  User deploy
  Port 2200
`;

    const fileChooserPromise = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Import SSH config" }).click();
    const fileChooser = await fileChooserPromise;
    await fileChooser.setFiles({
      name: "ssh-config-test",
      mimeType: "text/plain",
      buffer: Buffer.from(sshConfig, "utf-8"),
    });

    // The import summary modal renders after the parser runs.
    await expect(page.getByRole("heading", { name: /SSH config import/i })).toBeVisible();
    await expect(page.getByText("imported-host").first()).toBeVisible();
    // Close the summary modal so it doesn't bleed into other tests.
    await page.getByRole("button", { name: "Close" }).click();
  });

  test("Import SSH config expands a glob Include into multiple hosts", async ({ page }) => {
    await page.goto("/hosts");

    // A config whose only directive is a glob Include. In demo mode the glob
    // resolver returns two seeded fragments, so the import should bring in
    // both — proving #93 glob expansion end to end.
    const sshConfig = "Include conf.d/*\n";

    const fileChooserPromise = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Import SSH config" }).click();
    const fileChooser = await fileChooserPromise;
    await fileChooser.setFiles({
      name: "ssh-config-glob",
      mimeType: "text/plain",
      buffer: Buffer.from(sshConfig, "utf-8"),
    });

    await expect(page.getByRole("heading", { name: /SSH config import/i })).toBeVisible();
    await expect(page.getByText("demo-staging").first()).toBeVisible();
    await expect(page.getByText("demo-prod").first()).toBeVisible();
    await page.getByRole("button", { name: "Close" }).click();
  });

  test("quick-connect bar enables Connect only for a parseable target with a username", async ({
    page,
  }) => {
    await page.goto("/hosts");
    const quickConnect = page.getByLabel("Quick connect");
    await expect(quickConnect).toBeVisible();
    await expect(page.locator("#quick-connect-format")).toContainText(
      "user@host, user@host:port, or ssh user@host -p port"
    );
    // Empty input → Connect is disabled.
    const connect = page.getByRole("button", { name: "Connect" });
    await expect(connect).toBeDisabled();
    // A bare host parses but carries no username — quick connect assumes
    // no default user (never "root"), so Connect stays disabled and the
    // inline hint explains what is missing.
    await quickConnect.fill("quick.example.com");
    await expect(connect).toBeDisabled();
    const hint = page.locator("#quick-connect-username-hint");
    await expect(hint).toBeVisible();
    // A typed `[user@]host[:port]` / `ssh ... -p` target enables Connect.
    await quickConnect.fill("deploy@quick.example.com -p 2200");
    await expect(connect).toBeEnabled();
    await expect(hint).toHaveCount(0);
    // Invalid ports and unsupported options explain the problem inline and
    // block submission.
    await quickConnect.fill("deploy@quick.example.com -p 70000");
    await expect(connect).toBeDisabled();
    await expect(page.locator("#quick-connect-error")).toContainText(
      "Port 70000 must be between 1 and 65535."
    );
    await quickConnect.fill("deploy@quick.example.com -J bastion.example.com");
    await expect(connect).toBeDisabled();
    await expect(page.locator("#quick-connect-error")).toContainText(
      'Unsupported option "-J"'
    );
    // Clearing it disables Connect again.
    await quickConnect.fill("   ");
    await expect(connect).toBeDisabled();
  });

  test("live quick connect asks for a sign-in choice and saves nothing until submitted", async ({
    page,
  }) => {
    await page.addInitScript(() => sessionStorage.removeItem("terminal-workspace-demo"));
    await page.goto("/hosts");
    const quickConnect = page.getByLabel("Quick connect");
    await quickConnect.fill("deploy@quick.example.com -p 2222");
    await page.getByRole("button", { name: "Connect" }).click();

    const editor = page.getByRole("dialog", { name: "Add Host" });
    await expect(editor).toBeVisible();
    await expect(editor.getByPlaceholder("bastion.acme.internal")).toHaveValue(
      "quick.example.com"
    );
    await expect(editor.getByPlaceholder("ops")).toHaveValue("deploy");
    await expect(editor.getByRole("combobox", { name: /^Auth method/ })).toHaveValue("none");
    // The sign-in error waits for interaction, then names the field.
    await expect(editor.getByText("Choose how to sign in: Password or Private key.")).toHaveCount(0);
    await editor.getByRole("combobox", { name: /^Auth method/ }).selectOption("privateKey");
    await expect(editor.getByText("Add the private key path for this host.")).toBeVisible();
    // Submitting without the key path keeps the editor open and saves nothing.
    await editor.getByRole("button", { name: "Create host" }).click();
    await expect(editor).toBeVisible();
    await expect(quickConnect).toHaveValue("deploy@quick.example.com -p 2222");

    await editor.getByRole("button", { name: "Cancel" }).click();
    await expect(editor).toBeHidden();
    await expect(page.getByText("deploy@quick.example.com")).toHaveCount(0);
    await expect(quickConnect).toHaveValue("deploy@quick.example.com -p 2222");
  });

  test("demo quick connect preserves input on rejection and never duplicates a saved host", async ({
    page,
  }) => {
    await page.goto("/hosts");
    const quickConnect = page.getByLabel("Quick connect");
    const target = "deploy@dupe.example.com -p 2200";
    await quickConnect.fill(target);
    const connect = page.getByRole("button", { name: "Connect", exact: true });
    await connect.click();

    // Rejecting the host key is a failure: keep the typed target and save nothing.
    const prompt = page.getByRole("dialog", { name: "Trust deploy@dupe.example.com?" });
    await expect(prompt).toBeVisible();
    await prompt.getByRole("button", { name: "Reject" }).click();
    await expect(prompt).toBeHidden();
    await expect(quickConnect).toHaveValue(target);
    const inventory = page.getByRole("list", { name: "Host inventory" });
    await expect(inventory.getByText("deploy@dupe.example.com", { exact: true })).toHaveCount(0);

    // Retrying and trusting saves the target once and opens its session.
    await connect.click();
    await prompt.getByRole("button", { name: "Trust this key" }).click();
    await expect(page).toHaveURL(/\/sessions\?tabId=/);

    // A second attempt reuses the saved host instead of creating a duplicate.
    await page.getByRole("link", { name: /^Hosts —/ }).click();
    await quickConnect.fill(target);
    await connect.click();
    await expect(page).toHaveURL(/\/sessions\?tabId=/);
    await page.getByRole("link", { name: /^Hosts —/ }).click();
    await expect(inventory.getByText("deploy@dupe.example.com", { exact: true })).toHaveCount(1);
  });

  test("live quick connect does not save a host when the host-key scan fails", async ({
    page,
  }) => {
    await page.addInitScript(() => sessionStorage.removeItem("terminal-workspace-demo"));
    await page.route("**/api/backend/known-hosts/scan", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: '{"entries":[]}',
      })
    );
    await page.goto("/hosts");
    const quickConnect = page.getByLabel("Quick connect");
    const target = "deploy@unreachable.example.com -p 2222";
    await quickConnect.fill(target);
    await page.getByRole("button", { name: "Connect", exact: true }).click();

    const editor = page.getByRole("dialog", { name: "Add Host" });
    await expect(editor).toBeVisible();
    await editor.getByRole("combobox", { name: /^Auth method/ }).selectOption("password");
    await editor.getByRole("button", { name: "Create host" }).click();

    const alert = page.getByRole("alert", { name: "Connection failed" });
    await expect(alert).toContainText(
      "unreachable.example.com:2222 returned no host keys to trust."
    );
    // The editor stays open with the entered sign-in details, and no host
    // was added to the inventory.
    await expect(editor).toBeVisible();
    await expect(editor.getByRole("combobox", { name: /^Auth method/ })).toHaveValue("password");
    await expect(editor.getByRole("button", { name: "Create host" })).toBeEnabled();
    await expect(page.getByRole("list", { name: "Host inventory" })).toHaveCount(0);
    await expect(quickConnect).toHaveValue(target);
    await expect(alert.getByRole("button", { name: "Open host" })).toHaveCount(0);
  });

  test("live quick connect draft onto a saved host keeps that host's metadata", async ({
    page,
  }) => {
    await page.addInitScript(() => sessionStorage.removeItem("terminal-workspace-demo"));
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Add a host manually" }).click();
    const add = page.getByRole("dialog", { name: "Add Host" });
    await add.getByPlaceholder("Production Gateway").fill("Existing Host");
    await add.getByPlaceholder("bastion.acme.internal").fill("existing.example.com");
    await add.getByPlaceholder("ops").fill("deploy");
    await add.getByRole("button", { name: "Show advanced settings" }).click();
    await add.getByPlaceholder("Acme / Production").fill("Acme / Production");
    await add.getByRole("button", { name: "Create host" }).click();
    await expect(add).toBeHidden();

    const quickConnect = page.getByLabel("Quick connect");
    await quickConnect.fill("deploy@draft.example.com");
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    const draft = page.getByRole("dialog", { name: "Add Host" });
    await expect(draft.getByPlaceholder("bastion.acme.internal")).toHaveValue(
      "draft.example.com"
    );
    await draft.getByPlaceholder("bastion.acme.internal").fill("existing.example.com");
    await draft.getByRole("combobox", { name: /^Auth method/ }).selectOption("password");
    await draft.getByRole("button", { name: "Create host" }).click();

    // The target is already saved, so the draft hands off to that host's
    // editor instead of overwriting it with empty-form defaults.
    const edit = page.getByRole("dialog", { name: "Edit Existing Host" });
    await expect(edit).toBeVisible();
    await expect(edit.getByRole("combobox", { name: /^Auth method/ })).toHaveValue("none");
    await edit.getByRole("button", { name: "Show advanced settings" }).click();
    await expect(edit.getByPlaceholder("Acme / Production")).toHaveValue(
      "Acme / Production"
    );
    await edit.getByRole("button", { name: "Cancel" }).click();
    await expect(edit).toBeHidden();

    const inventory = page.getByRole("list", { name: "Host inventory" });
    await expect(
      inventory.getByText("deploy@existing.example.com:22", { exact: true })
    ).toHaveCount(1);
    await expect(inventory.getByText(/draft\.example\.com/)).toHaveCount(0);
    await expect(quickConnect).toHaveValue("deploy@draft.example.com");
  });

  test("live saved host without a sign-in method offers a way to fix it", async ({ page }) => {
    await page.addInitScript(() => sessionStorage.removeItem("terminal-workspace-demo"));
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Add a host manually" }).click();
    const editor = page.getByRole("dialog", { name: "Add Host" });
    await editor.getByPlaceholder("Production Gateway").fill("Needs Sign-in");
    await editor.getByPlaceholder("bastion.acme.internal").fill("needs-signin.example.com");
    await editor.getByPlaceholder("ops").fill("deploy");
    await editor.getByRole("button", { name: "Create host" }).click();
    await expect(editor).toBeHidden();

    await page.getByRole("main").getByRole("button", { name: "Open", exact: true }).click();
    const alert = page.getByRole("alert", { name: "Connection failed" });
    await expect(alert).toContainText(
      "Choose a password or private key for Needs Sign-in before connecting."
    );
    await alert.getByRole("button", { name: "Open host" }).click();
    const edit = page.getByRole("dialog", { name: "Edit Needs Sign-in" });
    await expect(edit).toBeVisible();
    await expect(edit.getByRole("combobox", { name: /^Auth method/ })).toHaveValue("none");
  });

  test("Add host: advanced settings hide behind the disclosure and keep typed values", async ({
    page,
  }) => {
    await page.goto("/hosts");
    await page.getByRole("button", { name: "Add host" }).click();
    await expect(page.getByRole("heading", { name: "Add Host" })).toBeVisible();

    // Collapsed by default: advanced-only fields are not visible while
    // the everyday connection fields are.
    const disclosure = page.getByRole("button", { name: "Show advanced settings" });
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await expect(disclosure).toHaveAttribute("aria-controls", "host-editor-advanced");
    await expect(page.getByPlaceholder("Production Gateway")).toBeVisible();
    await expect(page.getByPlaceholder("Acme / Production")).not.toBeVisible();

    await disclosure.click();
    const hide = page.getByRole("button", { name: "Hide advanced settings" });
    await expect(hide).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByPlaceholder("Acme / Production")).toBeVisible();

    // Values typed while expanded survive collapsing and re-expanding —
    // the disclosure only toggles visibility, never the form state.
    await page.getByPlaceholder("Acme / Production").fill("Kept Group");
    await hide.click();
    await expect(page.getByRole("button", { name: "Show advanced settings" })).toBeVisible();
    await page.getByRole("button", { name: "Show advanced settings" }).click();
    await expect(page.getByPlaceholder("Acme / Production")).toHaveValue("Kept Group");

    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("heading", { name: "Add Host" })).toHaveCount(0);
  });
});
