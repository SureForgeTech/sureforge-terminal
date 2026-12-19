import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { cn } from "../../lib/utils";
import { formatSessionConnectionState, type SessionPane, type SessionTab } from "../../types/session";

interface TerminalTabViewProps {
  tabs: SessionTab[];
  panes: Record<string, SessionPane>;
  idPrefix: string;
  panelId: string;
  activeTabId?: string;
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onRename?: (tabId: string) => void;
  /**
   * Bonus parity round: drag-and-drop tab reorder. Wired through to
   * `useSessionsStore.reorderTab` (which is a no-op for out-of-range or
   * identity moves). When omitted, tabs are not draggable — used by
   * snapshot tests that don't care about reorder state.
   */
  onReorder?: (fromIndex: number, toIndex: number) => void;
  /**
   * T08: right-click context menu. Called with the clicked tab id and
   * cursor coordinates when the user right-clicks (or two-finger taps)
   * a tab. Parent renders the actual menu UI.
   */
  onContextMenu?: (tabId: string, x: number, y: number, trigger: HTMLButtonElement) => void;
}

const DRAG_DATA_KEY = "application/x-terminal-workspace-tab-index";

export function TerminalTabView({
  tabs,
  panes,
  idPrefix,
  panelId,
  activeTabId,
  onSelect,
  onClose,
  onRename,
  onReorder,
  onContextMenu,
}: TerminalTabViewProps) {
  const [dragSourceIndex, setDragSourceIndex] = useState<number | null>(null);
  const [dragTargetIndex, setDragTargetIndex] = useState<number | null>(null);
  const draggable = Boolean(onReorder);
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());
  const focusTab = (tabId: string) => tabButtons.current.get(tabId)?.focus();

  useEffect(() => {
    const button = activeTabId ? tabButtons.current.get(activeTabId) : undefined;
    const card = button?.parentElement;
    if (card?.getClientRects().length) card.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTabId, tabs.length]);

  const handleTabKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "F2" && onRename) {
      event.preventDefault();
      onRename(tabs[index].id);
      return;
    }
    if (onContextMenu && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
      event.preventDefault();
      const trigger = event.currentTarget;
      const { left, bottom } = trigger.getBoundingClientRect();
      onContextMenu(tabs[index].id, left, bottom, trigger);
      return;
    }
    if (event.key === "Delete") {
      event.preventDefault();
      onClose(tabs[index].id);
      return;
    }
    const targetIndex = {
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (targetIndex === undefined) return;
    event.preventDefault();
    const nextTab = tabs[targetIndex];
    onSelect(nextTab.id);
    focusTab(nextTab.id);
  };

  const handleDragStart = (event: React.DragEvent, index: number) => {
    if (!draggable) {
      return;
    }
    setDragSourceIndex(index);
    event.dataTransfer.setData(DRAG_DATA_KEY, String(index));
    event.dataTransfer.effectAllowed = "move";
  };

  const handleDragOver = (event: React.DragEvent, index: number) => {
    if (!draggable) {
      return;
    }
    if (!event.dataTransfer.types.includes(DRAG_DATA_KEY)) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDragTargetIndex(index);
  };

  const handleDrop = (event: React.DragEvent, index: number) => {
    if (!draggable) {
      return;
    }
    event.preventDefault();
    const raw = event.dataTransfer.getData(DRAG_DATA_KEY);
    const fromIndex = Number.parseInt(raw, 10);
    if (Number.isFinite(fromIndex)) {
      onReorder?.(fromIndex, index);
    }
    setDragSourceIndex(null);
    setDragTargetIndex(null);
  };

  const handleDragEnd = () => {
    setDragSourceIndex(null);
    setDragTargetIndex(null);
  };

  return (
    <div
      data-testid="terminal-tab-strip"
      role="tablist"
      aria-label="Terminal sessions"
      className="tw-session-tabs"
    >
      {tabs.map((tab, index) => {
        const activePane = panes[tab.activePaneId];
        const selected = tab.id === activeTabId;
        const status = activePane?.connectionState ?? "disconnected";
        const isDragSource = dragSourceIndex === index;
        const isDragTarget =
          dragTargetIndex === index && dragSourceIndex !== null && dragSourceIndex !== index;
        const connectionError =
          activePane?.connectionState === "error" ? activePane.connectionError : undefined;

        return (
          <div
            key={tab.id}
            role="presentation"
            title={connectionError ? `Connection error: ${connectionError}` : undefined}
            draggable={draggable}
            onDragStart={(event) => handleDragStart(event, index)}
            onDragOver={(event) => handleDragOver(event, index)}
            onDrop={(event) => handleDrop(event, index)}
            onDragEnd={handleDragEnd}
            onContextMenu={
              onContextMenu
                ? (event) => {
                    event.preventDefault();
                    const trigger = tabButtons.current.get(tab.id);
                    if (trigger) onContextMenu(tab.id, event.clientX, event.clientY, trigger);
                  }
                : undefined
            }
            className={cn(
              "tw-session-tab",
              selected
                ? "border-blue-300/45 bg-blue-300/10"
                : "border-slate-800 bg-slate-950/50 hover:border-slate-700 hover:bg-slate-900/80",
              isDragSource && "opacity-40",
              isDragTarget && "border-blue-300 ring-2 ring-blue-300/40"
            )}
          >
            <button
              ref={(button) => {
                if (button) tabButtons.current.set(tab.id, button);
                else tabButtons.current.delete(tab.id);
              }}
              type="button"
              role="tab"
              id={`${idPrefix}-${tab.id}`}
              aria-controls={panelId}
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              aria-keyshortcuts={`Delete${onRename ? " F2" : ""}${onContextMenu ? " Shift+F10" : ""}`}
              onClick={() => onSelect(tab.id)}
              onDoubleClick={onRename ? () => onRename(tab.id) : undefined}
              onKeyDown={(event) => handleTabKey(event, index)}
              className="min-w-0 flex-1 rounded-control px-2 py-1 text-left"
            >
              <span title={tab.title} className="block truncate text-[13px] font-medium text-slate-100">
                {tab.title}
              </span>
              <span className="block truncate text-xs text-slate-400">
                {formatSessionConnectionState(status)}
              </span>
            </button>
            <button
              type="button"
              aria-label={`Close ${tab.title}`}
              title={`Close ${tab.title}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => onClose(tab.id)}
              className="h-7 w-7 shrink-0 rounded-control text-slate-400 hover:bg-slate-700 hover:text-white"
            >
              <span aria-hidden="true">×</span>
            </button>
          </div>
        );
      })}
    </div>
  );
}
