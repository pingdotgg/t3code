import { useGT } from "gt-react";
import { PanelBottomIcon, PanelRightIcon } from "lucide-react";
import { type CSSProperties, type ReactNode, useState } from "react";

import { RightPanelResizeHandle } from "~/components/preview/RightPanelResizeHandle";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import {
  RESIZABLE_HEIGHT_PROPERTY,
  RESIZABLE_WIDTH_PROPERTY,
  useResizableDimension,
} from "~/hooks/useResizableWidth";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useUiTranslation } from "../../hooks/useUiTranslation";

const MIN_WIDTH = 160;
const MAX_WIDTH = 560;
const FILE_CONTENT_MIN_WIDTH = 256;
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 520;
const FILE_CONTENT_MIN_HEIGHT = 160;

interface FileExplorerPaneProps {
  resizable: boolean;
  children: ReactNode;
  orientation?: "horizontal" | "vertical";
  storageKey?: string;
  defaultWidth?: number;
  defaultWidthFraction?: number;
  minWidth?: number;
  defaultHeight?: number;
  defaultHeightFraction?: number;
  minHeight?: number;
  resizeLabel?: string;
}

/** A persisted, resizable file-tree pane; fills the container when resizing is disabled.
 * Supports side-by-side width resizing (horizontal) and top-bottom height resizing (vertical).
 */
export function FileExplorerPane({
  resizable,
  children,
  orientation = "horizontal",
  storageKey,
  defaultWidth = 256,
  defaultWidthFraction,
  minWidth = MIN_WIDTH,
  defaultHeight = 260,
  defaultHeightFraction,
  minHeight = MIN_HEIGHT,
  resizeLabel,
}: FileExplorerPaneProps) {
  const t = useUiTranslation();
  const isVertical = orientation === "vertical";
  const minSize = isVertical ? minHeight : minWidth;
  const maxLimit = isVertical ? MAX_HEIGHT : MAX_WIDTH;
  const defaultSize = isVertical ? defaultHeight : defaultWidth;
  const defaultFraction = isVertical ? defaultHeightFraction : defaultWidthFraction;
  const contentReserve = isVertical ? FILE_CONTENT_MIN_HEIGHT : FILE_CONTENT_MIN_WIDTH;
  const resolvedStorageKey =
    storageKey ?? (isVertical ? "t3code.fileExplorerHeight" : "t3code.fileExplorerWidth");

  const [measuredBounds, setMeasuredBounds] = useState<{
    readonly orientation: "horizontal" | "vertical";
    readonly maxSize: number;
    readonly defaultSize: number;
  }>({
    orientation,
    maxSize: maxLimit,
    defaultSize,
  });
  const maxSize = measuredBounds.orientation === orientation ? measuredBounds.maxSize : maxLimit;
  const responsiveDefaultSize =
    measuredBounds.orientation === orientation ? measuredBounds.defaultSize : defaultSize;
  const { size, setSize, handlers } = useResizableDimension({
    storageKey: resolvedStorageKey,
    defaultSize: responsiveDefaultSize,
    minSize,
    maxSize,
    edge: isVertical ? "top" : "left",
    cssProperty: isVertical ? RESIZABLE_HEIGHT_PROPERTY : RESIZABLE_WIDTH_PROPERTY,
  });

  return (
    <aside
      ref={(host) => {
        const container = host?.parentElement;
        if (!container || !resizable) return;
        const measure = () => {
          const containerSize = isVertical ? container.clientHeight : container.clientWidth;
          if (containerSize <= 0) return;
          const rawInitial = containerSize * (defaultFraction ?? 1);
          const initialSize = Math.max(
            minSize,
            Math.min(defaultSize, isVertical ? Math.round(rawInitial) : rawInitial),
          );
          // A responsive default must not shrink to make room for the content reserve.
          const availableSize = Math.max(
            containerSize - contentReserve,
            defaultFraction === undefined ? minSize : initialSize,
          );
          const nextMaxSize = Math.max(minSize, Math.min(maxLimit, availableSize));
          setMeasuredBounds((current) =>
            current.orientation === orientation &&
            current.maxSize === nextMaxSize &&
            current.defaultSize === initialSize
              ? current
              : { orientation, maxSize: nextMaxSize, defaultSize: initialSize },
          );
        };
        measure();
        return observeResize(container, measure);
      }}
      aria-label={t("File explorer")}
      className={cn(
        "relative flex min-h-0 min-w-0 shrink-0 bg-background",
        resizable
          ? isVertical
            ? "w-full border-t border-border/60"
            : "border-l border-border/60"
          : "flex-1",
      )}
      style={
        resizable
          ? isVertical
            ? ({
                [RESIZABLE_HEIGHT_PROPERTY]: `${size}px`,
                height: `var(${RESIZABLE_HEIGHT_PROPERTY})`,
              } as CSSProperties)
            : ({
                [RESIZABLE_WIDTH_PROPERTY]: `${size}px`,
                width: `var(${RESIZABLE_WIDTH_PROPERTY})`,
              } as CSSProperties)
          : undefined
      }
    >
      {resizable ? (
        <RightPanelResizeHandle
          key={orientation}
          orientation={isVertical ? "horizontal" : "vertical"}
          handlers={handlers}
          label={resizeLabel ?? t("Resize file explorer")}
          tabIndex={0}
          aria-valuenow={size}
          aria-valuemin={minSize}
          aria-valuemax={maxSize}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey) return;
            const increaseKey = isVertical ? "ArrowUp" : "ArrowLeft";
            const decreaseKey = isVertical ? "ArrowDown" : "ArrowRight";
            let nextSize: number;
            switch (event.key) {
              case increaseKey:
                nextSize = size + 16;
                break;
              case decreaseKey:
                nextSize = size - 16;
                break;
              case "Home":
                nextSize = minSize;
                break;
              case "End":
                nextSize = maxSize;
                break;
              default:
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            setSize(nextSize);
          }}
        />
      ) : null}
      {children}
    </aside>
  );
}

export function FileTreeLayoutToggleButton({
  layout,
  onToggle,
}: {
  readonly layout: "horizontal" | "vertical";
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const label =
    layout === "vertical" ? gt`Switch to side-by-side layout` : gt`Switch to top-bottom layout`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={label}
          onClick={onToggle}
        />
      }
      label={label}
    >
      {layout === "vertical" ? (
        <PanelRightIcon className="size-3.5" />
      ) : (
        <PanelBottomIcon className="size-3.5" />
      )}
    </SharedTooltipTrigger>
  );
}
