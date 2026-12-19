// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandPaletteDialog } from "./CommandPaletteDialog";

describe("CommandPaletteDialog", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders with dialog role, aria-modal, and accessible name (#506)", () => {
    const mockProps = {
      paletteQuery: "",
      setPaletteQuery: vi.fn(),
      paletteRows: [],
      paletteSelectedIndex: 0,
      setPaletteSelectedIndex: vi.fn(),
      inputRef: { current: null },
    } satisfies ComponentProps<typeof CommandPaletteDialog>;

    render(
      <MemoryRouter>
        <CommandPaletteDialog {...mockProps} />
      </MemoryRouter>
    );

    const dialog = screen.getByRole("dialog", { name: "Find or go to…" });
    expect(dialog).toBeDefined();
    expect(dialog.getAttribute("aria-modal")).toBe("true");
  });
});
