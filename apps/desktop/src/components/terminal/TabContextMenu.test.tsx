// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TabContextMenu, type TabContextMenuPayload } from "./TabContextMenu";

afterEach(cleanup);

function menu(payload: TabContextMenuPayload | null, onClose = vi.fn()) {
  const ignore = vi.fn();
  return (
    <>
      <textarea aria-label="Terminal" />
      <TabContextMenu
        payload={payload}
        onClose={onClose}
        onCloseTab={ignore}
        onCloseOthers={ignore}
        onCloseToRight={ignore}
        onDuplicate={ignore}
      />
    </>
  );
}

const open = { tabId: "tab", x: 10, y: 10 };

it("takes the keyboard while it is open and gives it back", () => {
  const { rerender } = render(menu(null));
  const terminal = screen.getByLabelText("Terminal");
  terminal.focus();
  rerender(menu(open));
  expect(document.activeElement?.textContent).toBe("Close");
  rerender(menu(null));
  expect(document.activeElement).toBe(terminal);
});

it("moves with the arrow keys and closes with Escape or Tab", () => {
  const onClose = vi.fn();
  render(menu(open, onClose));
  const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });
  press("ArrowDown");
  expect(document.activeElement?.textContent).toBe("Close others");
  press("End");
  expect(document.activeElement?.textContent).toBe("Duplicate");
  press("ArrowDown");
  expect(document.activeElement?.textContent).toBe("Close");
  press("ArrowUp");
  expect(document.activeElement?.textContent).toBe("Duplicate");
  expect(onClose).not.toHaveBeenCalled();
  press("Escape");
  expect(onClose).toHaveBeenCalledTimes(1);
  press("Tab");
  expect(onClose).toHaveBeenCalledTimes(2);
});
