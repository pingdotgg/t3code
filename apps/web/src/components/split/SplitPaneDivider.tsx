import { useGT } from "gt-react";
import { useRef } from "react";

import { cn } from "../../lib/utils";

/** How far one arrow key press moves a divider, as a share of its axis. */
const KEYBOARD_STEP = 0.02;
const COARSE_KEYBOARD_STEP = 0.1;

/**
 * The handle between two split columns (vertical) or stacked rows (horizontal). Reports how far
 * it moved as a share of the container's axis, measured from where the drag started.
 */
export function SplitPaneDivider(props: {
  readonly orientation?: "vertical" | "horizontal";
  readonly valueNow: number;
  readonly onResizeStart: () => void;
  readonly onResize: (deltaFromStart: number) => void;
  readonly onStep: (delta: number) => void;
  readonly onReset: () => void;
}) {
  const gt = useGT();
  const orientation = props.orientation ?? "vertical";
  const isVertical = orientation === "vertical";
  const drag = useRef<{ start: number; size: number } | null>(null);

  return (
    <div
      role="separator"
      aria-orientation={orientation}
      aria-label={isVertical ? gt`Resize split columns` : gt`Resize stacked panes`}
      aria-valuenow={Math.round(props.valueNow * 100)}
      aria-valuemin={0}
      aria-valuemax={100}
      tabIndex={0}
      data-split-pane-divider
      className={cn(
        "group relative z-10 shrink-0 bg-border outline-none [-webkit-app-region:no-drag] focus-visible:bg-ring",
        isVertical ? "w-px cursor-col-resize" : "h-px cursor-row-resize",
      )}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        const container = event.currentTarget.parentElement;
        if (!container) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const rect = container.getBoundingClientRect();
        drag.current = isVertical
          ? { start: event.clientX, size: rect.width }
          : { start: event.clientY, size: rect.height };
        props.onResizeStart();
      }}
      onPointerMove={(event) => {
        const current = drag.current;
        if (current === null || current.size <= 0) return;
        const pos = isVertical ? event.clientX : event.clientY;
        props.onResize((pos - current.start) / current.size);
      }}
      onPointerUp={() => {
        drag.current = null;
      }}
      onLostPointerCapture={() => {
        drag.current = null;
      }}
      onDoubleClick={props.onReset}
      onKeyDown={(event) => {
        const step = event.shiftKey ? COARSE_KEYBOARD_STEP : KEYBOARD_STEP;
        if (event.key === "Home") {
          event.preventDefault();
          props.onReset();
          return;
        }
        if (isVertical) {
          if (event.key === "ArrowLeft") props.onStep(-step);
          else if (event.key === "ArrowRight") props.onStep(step);
          else return;
        } else {
          if (event.key === "ArrowUp") props.onStep(-step);
          else if (event.key === "ArrowDown") props.onStep(step);
          else return;
        }
        event.preventDefault();
      }}
    >
      {/* A wider invisible hit area than the 1px line. */}
      <span
        aria-hidden
        className={cn(
          "absolute group-hover:bg-ring/40",
          isVertical ? "inset-y-0 -right-1 -left-1" : "inset-x-0 -top-1 -bottom-1",
        )}
      />
    </div>
  );
}
