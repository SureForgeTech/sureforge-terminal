import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { cn } from "../../lib/utils";
import { formatSessionConnectionState, type SessionPane, type SessionTab } from "../../types/session";

interface TerminalTabViewProps {
  tabs: SessionTab[];
  panes: Record<string, SessionPane>;
  /** #765: notice requested by another app, keyed by tab id (already escaped). */
  notices?: Record<string, { text: string }>;
  idPrefix: string;
  panelId: string;
  activeTabId?: string;
  onSelect: (tabId: string) => void;
  /** Called after a tab was picked with the mouse; from the keyboard, focus stays on the strip. */
  onPointerSelect?: () => void;
  onClose: (tabId: string) => void;
  /** Drag-and-drop tab reorder. When omitted, tabs are not draggable. */
  onReorder?: (fromIndex: number, toIndex: number) => void;
  /** Called when the user right-clicks (or two-finger taps) a tab. */
  onContextMenu?: (tabId: string, x: number, y: number) => void;
}

const DRAG_DATA_KEY = "application/x-terminal-workspace-tab-index";

export function TerminalTabView({
  tabs,
  panes,
  notices,
  idPrefix,
  panelId,
  activeTabId,
  onSelect,
  onPointerSelect,
  onClose,
  onReorder,
  onContextMenu,
}: TerminalTabViewProps) {
  const [dragSourceIndex, setDragSourceIndex] = useState<number | null>(null);
  const [dragTargetIndex, setDragTargetIndex] = useState<number | null>(null);
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());
  const draggable = Boolean(onReorder);

  // The strip has no scroll bar, so a tab opened past its edge has to be brought in.
  useEffect(() => {
    if (!activeTabId) return;
    tabButtons.current
      .get(activeTabId)
      ?.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTabId]);

  const focusTab = (tabId: string) => {
    onSelect(tabId);
    tabButtons.current.get(tabId)?.focus();
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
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
    if (!draggable || !event.dataTransfer.types.includes(DRAG_DATA_KEY)) {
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
    const fromIndex = Number.parseInt(event.dataTransfer.getData(DRAG_DATA_KEY), 10);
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
      className="tw-session-tabs"
    >
      {tabs.map((tab, index) => {
        const activePane = panes[tab.activePaneId];
        const selected = tab.id === activeTabId;
        const tabStop = selected || (!activeTabId && index === 0);
        const hasAppControlNotice = Boolean(notices?.[tab.id]);
        const isDragSource = dragSourceIndex === index;
        const isDragTarget =
          dragTargetIndex === index && dragSourceIndex !== null && dragSourceIndex !== index;
        const connectionError =
          activePane?.connectionState === "error" || activePane?.connectionState === "disconnected"
            ? activePane.connectionError
            : undefined;
        const connectionStatus = activePane
          ? formatSessionConnectionState(activePane.connectionState)
          : "Status unknown";
        const statusText = `${connectionStatus.charAt(0).toUpperCase()}${connectionStatus.slice(1)}`;

        return (
          <div
            key={tab.id}
            role="presentation"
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
                if (button) {
                  tabButtons.current.set(tab.id, button);
                } else {
                  tabButtons.current.delete(tab.id);
                }
              }}
              type="button"
              role="tab"
              id={`${idPrefix}-${tab.id}`}
              aria-controls={panelId}
              aria-selected={selected}
              aria-label={tab.title}
              aria-describedby={`${idPrefix}-${tab.id}-status`}
              tabIndex={tabStop ? 0 : -1}
              title={connectionError ? `Connection error: ${connectionError}` : tab.title}
              draggable={draggable}
              onDragStart={(event) => handleDragStart(event, index)}
              onDragOver={(event) => handleDragOver(event, index)}
              onDrop={(event) => handleDrop(event, index)}
              onDragEnd={handleDragEnd}
              onMouseDown={(event) => {
                // Opening the menu must not take the keyboard from the terminal.
                if (event.button === 2 || event.ctrlKey) event.preventDefault();
              }}
              onContextMenu={
                onContextMenu
                  ? (event) => {
                      event.preventDefault();
                      onContextMenu(tab.id, event.clientX, event.clientY);
                    }
                  : undefined
              }
              onClick={(event) => {
                onSelect(tab.id);
                if (event.detail > 0 && onPointerSelect) {
                  // The tab's terminal is on screen only after this update is drawn.
                  window.requestAnimationFrame(onPointerSelect);
                }
              }}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
              className="flex min-w-0 flex-1 items-center gap-2 rounded-control px-2 py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-300/70"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "h-2 w-2 shrink-0 rounded-full",
                  activePane?.connectionState === "connected" && "bg-emerald-300",
                  activePane?.connectionState === "connecting" && "bg-amber-300",
                  activePane?.connectionState === "pendingSecrets" && "bg-cyan-300",
                  activePane?.connectionState === "disconnected" && "bg-slate-500",
                  activePane?.connectionState === "error" && "bg-rose-300"
                )}
              />
              <span title={tab.title} className="min-w-0 flex-1 truncate text-[13px] text-slate-100">
                {tab.title}
              </span>
              {hasAppControlNotice ? (
                <span
                  aria-hidden="true"
                  className="shrink-0 rounded-full border border-slate-500/70 px-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-200"
                >
                  Notice
                </span>
              ) : null}
              {/* A connected tab needs only its dot; anything else is said in words too. */}
              {activePane?.connectionState !== "connected" ? (
                <span aria-hidden="true" className="max-w-[45%] shrink-0 truncate text-[11px] text-slate-400">
                  {connectionStatus}
                </span>
              ) : null}
              {tab.paneIds.length > 1 ? (
                <span aria-hidden="true" className="shrink-0 text-[11px] text-slate-400" title={`${tab.paneIds.length} panes`}>
                  {tab.paneIds.length}
                </span>
              ) : null}
              <span id={`${idPrefix}-${tab.id}-status`} className="sr-only">
                Status: {statusText}
                {tab.paneIds.length > 1 ? `. ${tab.paneIds.length} panes` : ""}
                {connectionError ? `. Connection error: ${connectionError}` : ""}
                {hasAppControlNotice ? ". Notice requested by another app." : ""}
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
              className="h-6 w-6 shrink-0 rounded-control leading-none text-slate-400 hover:bg-slate-700 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-300/70"
            >
              <span aria-hidden="true">×</span>
            </button>
          </div>
        );
      })}
    </div>
  );
}
