import { useEffect, useLayoutEffect, useRef } from "react";

export interface TabContextMenuPayload {
  tabId: string;
  x: number;
  y: number;
  trigger: HTMLButtonElement;
}

interface TabContextMenuProps {
  payload: TabContextMenuPayload | null;
  onClose: () => void;
  onCloseTab: (tabId: string) => void;
  onCloseOthers: (tabId: string) => void;
  onCloseToRight: (tabId: string) => void;
  onRename: (tabId: string) => void;
}

export function TabContextMenu({
  payload,
  onClose,
  onCloseTab,
  onCloseOthers,
  onCloseToRight,
  onRename,
}: TabContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!payload || !menu) return;
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(0, Math.min(payload.x, window.innerWidth - width))}px`;
    menu.style.top = `${Math.max(0, Math.min(payload.y, window.innerHeight - height))}px`;
    menu.querySelector("button")?.focus();
  }, [payload]);

  useEffect(() => {
    if (!payload) return;
    const dismissOutside = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    window.addEventListener("pointerdown", dismissOutside);
    return () => window.removeEventListener("pointerdown", dismissOutside);
  }, [onClose, payload]);

  if (!payload) return null;

  const items = [
    { label: "Rename tab", action: onRename },
    { label: "Close tab", action: onCloseTab },
    { label: "Close others", action: onCloseOthers },
    { label: "Close to the right", action: onCloseToRight },
  ];
  const restoreFocus = () => {
    payload.trigger.focus({ preventScroll: true });
    onClose();
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Tab actions"
      onKeyDown={(event) => {
        if (event.key === "Escape" || event.key === "Tab") {
          if (event.key === "Escape") event.preventDefault();
          event.stopPropagation();
          restoreFocus();
          return;
        }
        const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next = {
          ArrowDown: (index + 1) % buttons.length,
          ArrowUp: (index + buttons.length - 1) % buttons.length,
          Home: 0,
          End: buttons.length - 1,
        }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        buttons[next]?.focus();
      }}
      className="fixed z-50 min-w-[180px] rounded-xl border border-slate-700 bg-slate-900 py-1 shadow-2xl shadow-slate-950/70"
    >
      {items.map(({ label, action }) => (
        <button
          key={label}
          type="button"
          role="menuitem"
          tabIndex={-1}
          onClick={() => {
            restoreFocus();
            action(payload.tabId);
          }}
          className="block w-full px-3 py-1.5 text-left text-sm text-slate-200 transition hover:bg-slate-800 hover:text-white focus-visible:bg-slate-800"
        >
          {label}
        </button>
      ))}
    </div>
  );
}
