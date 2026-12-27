import { useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import * as Schema from "effect/Schema";

const RatioSchema = Schema.Number;

interface ResizableSplitProps {
  readonly storageKey: string;
  readonly direction: "horizontal" | "vertical";
  readonly defaultRatio: number;
  readonly minRatio?: number | undefined;
  readonly maxRatio?: number | undefined;
  readonly first: ReactNode;
  readonly second: ReactNode;
  readonly firstCollapsed?: boolean | undefined;
  readonly secondCollapsed?: boolean | undefined;
  readonly dividerLabel: string;
}

export function ResizableSplit({
  storageKey,
  direction,
  defaultRatio,
  minRatio = 0.16,
  maxRatio = 0.84,
  first,
  second,
  firstCollapsed = false,
  secondCollapsed = false,
  dividerLabel,
}: ResizableSplitProps) {
  const [storedRatio, setStoredRatio] = useLocalStorage(storageKey, defaultRatio, RatioSchema);
  const containerRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const clampedRatio = Math.max(minRatio, Math.min(maxRatio, storedRatio));

  if (firstCollapsed) {
    return <div className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">{second}</div>;
  }
  if (secondCollapsed) {
    return <div className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">{first}</div>;
  }

  const isHorizontal = direction === "horizontal";

  const updateFromClientCoord = (clientX: number, clientY: number) => {
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const span = isHorizontal ? rect.width : rect.height;
    if (span <= 0) return;
    const offset = isHorizontal ? clientX - rect.left : clientY - rect.top;
    const next = Math.max(minRatio, Math.min(maxRatio, offset / span));
    setStoredRatio(Number(next.toFixed(4)));
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    draggingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    updateFromClientCoord(event.clientX, event.clientY);
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  return (
    <div
      ref={containerRef}
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-1 overflow-hidden",
        isHorizontal ? "flex-row" : "flex-col",
      )}
    >
      <div
        style={
          isHorizontal ? { width: `${clampedRatio * 100}%` } : { height: `${clampedRatio * 100}%` }
        }
        className="flex min-h-0 min-w-0 shrink-0 overflow-hidden"
      >
        {first}
      </div>
      <div
        role="separator"
        tabIndex={0}
        aria-label={dividerLabel}
        aria-orientation={isHorizontal ? "vertical" : "horizontal"}
        aria-valuenow={Math.round(clampedRatio * 100)}
        aria-valuemin={Math.round(minRatio * 100)}
        aria-valuemax={Math.round(maxRatio * 100)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onKeyDown={(event) => {
          const step = 0.03;
          if (
            (isHorizontal && event.key === "ArrowLeft") ||
            (!isHorizontal && event.key === "ArrowUp")
          ) {
            event.preventDefault();
            setStoredRatio(Math.max(minRatio, Number((clampedRatio - step).toFixed(4))));
          } else if (
            (isHorizontal && event.key === "ArrowRight") ||
            (!isHorizontal && event.key === "ArrowDown")
          ) {
            event.preventDefault();
            setStoredRatio(Math.min(maxRatio, Number((clampedRatio + step).toFixed(4))));
          }
        }}
        className={
          isHorizontal
            ? "w-1 shrink-0 cursor-col-resize bg-border/60 hover:bg-primary/50 focus-visible:bg-primary"
            : "h-1 shrink-0 cursor-row-resize bg-border/60 hover:bg-primary/50 focus-visible:bg-primary"
        }
      />
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">{second}</div>
    </div>
  );
}
