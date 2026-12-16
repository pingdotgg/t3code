import { useGT } from "gt-react";
import type { RefObject } from "react";

import { useResizeDrag } from "../../hooks/useResizeDrag";
import { cn } from "../../lib/utils";
import { splitRatio, type SplitAxis, type SplitBounds } from "../../splitWorkspaceGeometry";

export function SplitWorkspaceDivider({
  axis,
  bounds,
  container,
  path,
  ratio,
  onPreviewResize,
  onResize,
}: {
  axis: SplitAxis;
  bounds: SplitBounds;
  container: RefObject<HTMLDivElement | null>;
  path: string;
  ratio: number;
  onPreviewResize: (path: string, ratio: number | null) => void;
  onResize: (path: string, ratio: number) => void;
}) {
  const gt = useGT();
  const columns = axis === "columns";
  const {
    cancel: _cancel,
    refresh: _refresh,
    ...drag
  } = useResizeDrag<HTMLDivElement>(() => {
    const grid = container.current;
    if (!grid) return null;
    const size = columns ? grid.clientWidth * bounds.width : grid.clientHeight * bounds.height;
    if (size <= 0) return null;
    return {
      width: size * ratio,
      edge: columns ? "right" : "bottom",
      bounds: { min: size * 0.25, max: size * 0.75 },
      cancelOnInterrupt: true,
      resize: (width) => {
        onPreviewResize(path, width / size);
        return width;
      },
      cleanup: () => onPreviewResize(path, null),
      finish: (width, moved) => {
        if (moved) onResize(path, width / size);
      },
    };
  });
  return (
    <div
      {...drag}
      role="separator"
      tabIndex={0}
      aria-label={columns ? gt`Resize workspace columns` : gt`Resize workspace rows`}
      aria-orientation={columns ? "vertical" : "horizontal"}
      aria-valuemin={25}
      aria-valuemax={75}
      aria-valuenow={Math.round(ratio * 100)}
      style={
        columns
          ? {
              left: `${(bounds.x + bounds.width * ratio) * 100}%`,
              top: `${bounds.y * 100}%`,
              height: `${bounds.height * 100}%`,
            }
          : {
              left: `${bounds.x * 100}%`,
              top: `${(bounds.y + bounds.height * ratio) * 100}%`,
              width: `${bounds.width * 100}%`,
            }
      }
      className={cn(
        "absolute z-10 touch-none outline-none before:absolute before:bg-border hover:before:bg-primary focus-visible:before:bg-primary",
        columns
          ? "w-2 -translate-x-1/2 cursor-col-resize before:inset-y-0 before:left-1/2 before:w-px"
          : "h-2 -translate-y-1/2 cursor-row-resize before:inset-x-0 before:top-1/2 before:h-px",
      )}
      onDoubleClick={() => onResize(path, 0.5)}
      onKeyDown={(event) => {
        const delta = columns
          ? { ArrowLeft: -0.05, ArrowRight: 0.05 }
          : { ArrowUp: -0.05, ArrowDown: 0.05 };
        const amount = delta[event.key as keyof typeof delta];
        if (amount === undefined && event.key !== "Home" && event.key !== "End") return;
        event.preventDefault();
        onResize(
          path,
          splitRatio(amount === undefined ? (event.key === "Home" ? 0.25 : 0.75) : ratio + amount),
        );
      }}
    />
  );
}
