// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { parseTerminalLink } from "../../lib/terminal-link";
import { LinkConfirmation } from "./LinkConfirmation";

const invoke = vi.fn();

function show(address: string) {
  Object.assign(window, { __TAURI_INTERNALS__: { invoke } });
  const link = parseTerminalLink(address);
  if (!link) throw new Error("expected a web address");
  const onClose = vi.fn();
  render(<LinkConfirmation link={link} onClose={onClose} />);
  return onClose;
}

afterEach(() => {
  cleanup();
  invoke.mockReset();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

it("shows the site and full address, and Cancel opens nothing", () => {
  const onClose = show("https://bank.example@evil.example/login");
  expect(screen.getByText("evil.example").tagName).toBe("STRONG");
  expect(screen.getByLabelText("Link address").textContent).toBe("https://bank.example@evil.example/login");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalled();
});

it("opens exactly the address shown", async () => {
  invoke.mockResolvedValue(undefined);
  const onClose = show("https://example.com/a b");
  fireEvent.click(screen.getByRole("button", { name: "Open in browser" }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenCalledExactlyOnceWith("terminal_workspace_open_web_link", {
    request: { address: "https://example.com/a%20b" },
  });
});

it("stays open and says so when the link cannot be opened", async () => {
  invoke.mockRejectedValue(new Error("refused"));
  const onClose = show("https://example.com/");
  fireEvent.click(screen.getByRole("button", { name: "Open in browser" }));
  expect((await screen.findByRole("alert")).textContent).toContain("could not be opened");
  expect(onClose).not.toHaveBeenCalled();
});

it.each(["file:///etc/passwd", "javascript:alert(1)", "terminal-workspace://open", "ssh://host", "not a link", ""])(
  "refuses %j",
  (text) => expect(parseTerminalLink(text)).toBeNull()
);

it("shows a look-alike host name in its plain form", () => {
  expect(parseTerminalLink("https://ex\u0430mple.com/")?.host).toMatch(/^xn--/);
});
