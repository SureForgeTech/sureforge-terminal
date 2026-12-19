import { useEffect, useId, useRef } from "react";
import { useLocation } from "react-router-dom";
import { formatPrimaryShortcut } from "../../lib/shortcuts";
import { cn } from "../../lib/utils";
import { useAppStore } from "../../store/app-store";
import type { useCommandPaletteRows } from "./use-command-palette-rows";

type CommandPaletteDialogProps = Omit<ReturnType<typeof useCommandPaletteRows>, "activeSessionTab">;

export function CommandPaletteDialog({
  paletteQuery,
  setPaletteQuery,
  setPaletteSelectedIndex,
  inputRef,
  paletteRows,
  paletteSelectedIndex,
}: CommandPaletteDialogProps) {
  const closePalette = useAppStore((state) => state.closeCommandPalette);
  const location = useLocation();
  const openingLocation = useRef(location.key);
  const previousFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && activeElement !== inputRef.current) {
      previousFocus.current = activeElement;
    }
    inputRef.current?.focus();
  }, [inputRef]);

  const dismiss = () => {
    closePalette();
    if (location.key === openingLocation.current) previousFocus.current?.focus();
  };

  const helpId = useId();
  const selectedRow = paletteRows[Math.min(paletteSelectedIndex, paletteRows.length - 1)];
  const selectedRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedRow?.key]);

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-slate-950/70 px-6 py-[min(12vh,5rem)] backdrop-blur-xs">
      <button type="button" className="absolute inset-0" aria-label="Close search" tabIndex={-1} onClick={dismiss} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Find or go to…"
        onKeyDown={(event) => {
          if (event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.stopPropagation();
            dismiss();
            return;
          }
          if (event.key !== "Tab") return;
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
            "input, button:not([disabled])",
          ));
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (event.shiftKey ? event.target === first : event.target === last) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
          }
        }}
        className="relative z-10 flex max-h-full w-full max-w-2xl flex-col rounded-[24px] border border-slate-700/70 bg-slate-900 p-4 shadow-2xl shadow-slate-950/70"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-slate-100">Find or go to…</h2>
          <kbd className="text-xs text-slate-300">{formatPrimaryShortcut("k")}</kbd>
        </div>
        <input
          ref={inputRef}
          value={paletteQuery}
          aria-label="Search destinations"
          aria-describedby={helpId}
          placeholder="Search hosts, tabs, pages, or snippets"
          className="mt-3 w-full rounded-control border border-slate-600 bg-slate-950 px-3 py-2 text-slate-100"
          onChange={(event) => {
            setPaletteQuery(event.target.value);
            setPaletteSelectedIndex(0);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") {
              event.preventDefault();
              selectedRow?.go();
            } else if (paletteRows.length && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
              event.preventDefault();
              const direction = event.key === "ArrowDown" ? 1 : -1;
              setPaletteSelectedIndex((index) =>
                (Math.min(index, paletteRows.length - 1) + direction + paletteRows.length) % paletteRows.length,
              );
            }
          }}
        />
        <p id={helpId} className="mt-2 text-xs text-slate-400">Use ↑ and ↓ to select, then Enter to open.</p>
        <p role="status" className="sr-only">
          {selectedRow ? `${paletteRows.length} results. Selected ${selectedRow.label}, ${selectedRow.kind}.` : "No matches."}
        </p>
        {paletteRows.length ? (
          <ul aria-label="Search results" className="mt-2 min-h-0 space-y-1 overflow-y-auto p-1">
            {paletteRows.map((row) => (
              <li
                key={row.key}
                ref={row === selectedRow ? selectedRef : undefined}
                className={cn(
                  "flex items-center gap-2 rounded-control border px-2",
                  row === selectedRow ? "border-emerald-400/60 bg-emerald-400/10" : "border-transparent hover:bg-slate-800",
                )}
              >
                <button type="button" onClick={row.go} className="flex min-w-0 flex-1 items-center gap-3 py-2 text-left">
                  <span className="w-14 shrink-0 text-xs text-slate-400">{row.kind}</span>
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium text-slate-100">{row.label}</span>
                    {row.detail && <span className="block truncate text-xs text-slate-400">{row.detail}</span>}
                  </span>
                </button>
                {row.action && (
                  <button
                    type="button"
                    aria-label={`${row.action.label} ${row.label}`}
                    onClick={row.action.perform}
                    className="tw-workspace-action shrink-0"
                  >
                    {row.action.label}
                  </button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="my-3 text-sm text-slate-300">No matches.</p>
        )}
      </div>
    </div>
  );
}
