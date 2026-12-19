import { useRef, type KeyboardEvent, type PointerEvent } from "react";

interface PanelResizeHandleProps {
  side: "left" | "right";
  label: string;
  controls: string;
  width: number;
  min: number;
  max: number;
  onPreview: (width: number | null) => void;
  onChange: (width: number) => void;
}

export function PanelResizeHandle({
  side, label, controls, width, min, max, onPreview, onChange,
}: PanelResizeHandleProps) {
  const drag = useRef<{ x: number; start: number; latest: number } | null>(null);
  const direction = side === "left" ? 1 : -1;
  const clamp = (value: number) => Math.max(min, Math.min(max, Math.round(value)));

  function start(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, start: width, latest: width };
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    if (!drag.current) return;
    const next = clamp(drag.current.start + direction * (event.clientX - drag.current.x));
    drag.current.latest = next;
    onPreview(next);
  }

  function finish(commit: boolean) {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    onPreview(null);
    if (commit && current.latest !== current.start) onChange(current.latest);
  }

  function resizeWithKey(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 32 : 12;
    let next = width;
    switch (event.key) {
      case "ArrowLeft": next -= step * direction; break;
      case "ArrowRight": next += step * direction; break;
      case "Home": next = min; break;
      case "End": next = max; break;
      default: return;
    }
    event.preventDefault();
    onChange(clamp(next));
  }

  return (
    <div
      role="separator"
      aria-label={label}
      aria-controls={controls}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      aria-valuetext={`${width} pixels`}
      tabIndex={0}
      className={`tw-panel-resize tw-panel-resize-${side}`}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={() => finish(true)}
      onLostPointerCapture={() => finish(false)}
      onKeyDown={resizeWithKey}
    />
  );
}
