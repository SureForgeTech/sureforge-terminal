// #106: one collapsible source-list section. Sessions and Pinned both render
// through this, so they share one header and a light top rule.

import { useState, type ReactNode } from "react";
import { cn } from "../../lib/utils";

interface SidebarSectionProps {
  title: string;
  children: ReactNode;
}

export function SidebarSection({ title, children }: SidebarSectionProps) {
  const [open, setOpen] = useState(true);

  return (
    <section
      aria-label={title}
      className="mt-3 border-t border-slate-800/60 pt-2 first:mt-0 first:border-t-0 first:pt-0"
    >
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex min-h-7 w-full items-center gap-1.5 rounded-control px-1.5 py-1 text-left transition hover:bg-slate-800/40 "
      >
        <span
          aria-hidden="true"
          className={cn(
            "inline-block text-[8px] leading-none text-slate-400 transition-transform",
            open ? "" : "-rotate-90"
          )}
        >
          ▼
        </span>
        <span className="text-caption font-medium text-slate-400">{title}</span>
      </button>
      {open ? <div className="mt-1 space-y-1">{children}</div> : null}
    </section>
  );
}
