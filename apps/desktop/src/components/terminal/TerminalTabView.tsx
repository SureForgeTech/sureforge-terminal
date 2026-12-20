import { useRef, useState } from "react";
import { cn } from "../../lib/utils";
import type { HostRecord } from "../../types/host";
import {
  formatSessionConnectionState,
  type SessionPane,
  type SessionTab,
} from "../../types/session";

interface TerminalTabViewProps {
  tabs: SessionTab[];
  panes: Record<string, SessionPane>;
  hosts: Record<string, HostRecord>;
  activeTabId?: string;
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
  /**
   * Bonus parity round: drag-and-drop tab reorder. Wired through to
   * `useSessionsStore.reorderTab` (which is a no-op for out-of-range or
   * identity moves). When omitted, tabs are not draggable — used by
   * snapshot tests that don't care about reorder state.
   */
  onReorder?: (fromIndex: number, toIndex: number) => void;
  /**
   * T08: right-click context menu. Called with the clicked tab id and
   * cursor coordinates when the user right-clicks (or two-finger taps) a
   * tab. Parent renders the actual menu UI.
   */
  onContextMenu?: (tabId: string, x: number, y: number) => void;
}

const DRAG_DATA_KEY = "application/x-terminal-workspace-tab-index";

export function TerminalTabView({
  tabs,
  panes,
  hosts,
  activeTabId,
  onSelect,
  onClose,
  onReorder,
  onContextMenu,
}: TerminalTabViewProps) {
  const [dragSourceIndex, setDragSourceIndex] = useState<number | null>(null);
  const [dragTargetIndex, setDragTargetIndex] = useState<number | null>(null);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const draggable = Boolean(onReorder);

  const focusTab = (tabId: string) => {
    onSelect(tabId);
    tabRefs.current.get(tabId)?.focus();
  };

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (tabs.length < 2) {
      return;
    }

    let nextIndex: number | undefined;
    switch (event.key) {
      case "ArrowRight":
        nextIndex = (index + 1) % tabs.length;
        break;
      case "ArrowLeft":
        nextIndex = (index - 1 + tabs.length) % tabs.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = tabs.length - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    const nextTab = tabs[nextIndex];
    if (nextTab) {
      focusTab(nextTab.id);
    }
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
      aria-orientation="horizontal"
      className="flex gap-1.5 overflow-x-auto pb-0.5"
    >
      {tabs.map((tab, index) => {
        const activePane = panes[tab.activePaneId];
        const host = hosts[tab.hostId];
        const selected = tab.id === activeTabId;
        const tabStop = selected || (!activeTabId && index === 0);
        const isDragSource = dragSourceIndex === index;
        const isDragTarget =
          dragTargetIndex === index && dragSourceIndex !== null && dragSourceIndex !== index;
        const connectionError =
          activePane?.connectionState === "error" ? activePane.connectionError : undefined;
        const connectionStatus = activePane
          ? formatSessionConnectionState(activePane.connectionState)
          : "unknown";
        const statusText =
          connectionStatus === "unknown"
            ? "Status unknown"
            : connectionStatus.charAt(0).toUpperCase() + connectionStatus.slice(1);

        return (
          <div
            key={tab.id}
            role="presentation"
            className="group flex shrink-0 items-stretch"
          >
            <button
              ref={(node) => {
                if (node) {
                  tabRefs.current.set(tab.id, node);
                } else {
                  tabRefs.current.delete(tab.id);
                }
              }}
              id={`terminal-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`terminal-panel-${tab.id}`}
              aria-label={`${tab.title}, ${statusText}${connectionError ? `: ${connectionError}` : ""}`}
              tabIndex={tabStop ? 0 : -1}
              title={connectionError ? `Connection error: ${connectionError}` : tab.title}
              draggable={draggable}
              onDragStart={(event) => handleDragStart(event, index)}
              onDragOver={(event) => handleDragOver(event, index)}
              onDrop={(event) => handleDrop(event, index)}
              onDragEnd={handleDragEnd}
              onContextMenu={
                onContextMenu
                  ? (event) => {
                      event.preventDefault();
                      onContextMenu(tab.id, event.clientX, event.clientY);
                    }
                  : undefined
              }
              onClick={() => onSelect(tab.id)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
              className={cn(
                "group flex min-w-0 items-center gap-2.5 rounded-l-[16px] border px-2.5 py-1.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300/70",
                selected
                  ? "border-emerald-400/50 bg-emerald-400/10"
                  : "border-slate-800 bg-slate-950/50 hover:border-slate-700 hover:bg-slate-900/80",
                isDragSource && "opacity-40",
                isDragTarget && "border-emerald-300 ring-2 ring-emerald-300/40"
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "h-2.5 w-2.5 shrink-0 rounded-full",
                  activePane?.connectionState === "connected" && "bg-emerald-300",
                  activePane?.connectionState === "connecting" && "bg-amber-300",
                  activePane?.connectionState === "pendingSecrets" && "bg-cyan-300",
                  activePane?.connectionState === "disconnected" && "bg-slate-500",
                  activePane?.connectionState === "error" && "bg-rose-300"
                )}
              />
              <span className="min-w-0">
                <span className="block truncate text-[13px] font-medium text-slate-100">
                  {tab.title}
                </span>
                <span className="mt-0.5 block truncate text-[11px] text-slate-400">
                  {statusText} · {tab.paneIds.length} pane
                  {tab.paneIds.length === 1 ? "" : "s"} · {host?.hostname}
                </span>
                {connectionError ? (
                  <span className="sr-only">Connection error: {connectionError}</span>
                ) : null}
              </span>
            </button>
            <button
              type="button"
              aria-label={`Close ${tab.title}`}
              title={`Close ${tab.title}`}
              onClick={(event) => {
                event.stopPropagation();
                onClose(tab.id);
              }}
              className="rounded-r-[16px] border border-l-0 border-slate-800 bg-slate-950/50 px-2 py-1 text-[10px] text-slate-400 transition hover:border-slate-700 hover:bg-slate-900/80 hover:text-white focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300/70"
            >
              Close
            </button>
          </div>
        );
      })}
    </div>
  );
}
