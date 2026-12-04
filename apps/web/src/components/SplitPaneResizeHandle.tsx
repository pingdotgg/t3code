import { useGT } from "gt-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useRef,
  useState,
} from "react";

import { cn } from "~/lib/utils";

interface SplitPaneResizeHandleProps {
  readonly leftIndex: number;
  readonly onResizeDelta: (leftIndex: number, deltaPx: number) => void;
  readonly onResizeStep: (leftIndex: number, deltaRatio: number) => void;
  readonly onResetRatios: () => void;
}

const KEYBOARD_RESIZE_STEP = 0.05;

export function SplitPaneResizeHandle({
  leftIndex,
  onResizeDelta,
  onResizeStep,
  onResetRatios,
}: SplitPaneResizeHandleProps) {
  const gt = useGT();
  const [dragging, setDragging] = useState(false);
  const lastClientXRef = useRef<number | null>(null);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    lastClientXRef.current = event.clientX;
    setDragging(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (lastClientXRef.current === null) return;
    const deltaPx = event.clientX - lastClientXRef.current;
    if (deltaPx === 0) return;
    lastClientXRef.current = event.clientX;
    onResizeDelta(leftIndex, deltaPx);
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (lastClientXRef.current === null) return;
    lastClientXRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      onResizeStep(leftIndex, -KEYBOARD_RESIZE_STEP);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      onResizeStep(leftIndex, KEYBOARD_RESIZE_STEP);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onResetRatios();
    }
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={gt`Resize split panes`}
      tabIndex={0}
      data-split-resize-handle={leftIndex}
      data-dragging={dragging ? "true" : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={() => {
        lastClientXRef.current = null;
        setDragging(false);
      }}
      onDoubleClick={onResetRatios}
      onKeyDown={handleKeyDown}
      className={cn(
        "group relative z-20 flex w-px shrink-0 cursor-col-resize touch-none select-none items-stretch bg-border outline-none focus-visible:bg-ring",
        dragging && "bg-primary",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "absolute inset-y-0 -left-1.5 -right-1.5 transition-colors",
          dragging ? "bg-primary/20" : "group-hover:bg-primary/15",
        )}
      />
    </div>
  );
}
