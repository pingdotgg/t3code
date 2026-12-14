import { useGT } from "gt-react";
import { createPortal } from "react-dom";

import { cn } from "../../lib/utils";
import { usePortalContainer } from "../ui/portal-container";
import { PaneTargetIcon } from "./paneDisplay";
import {
  SPLIT_OUTER_RAIL_WIDTH_PX,
  useSplitDragSession,
  type SplitDragSource,
  type SplitDropBlockedReason,
  type SplitDropResolution,
  type SplitRect,
} from "./useSplitDrag";
import type { SplitDropPosition } from "../../splitViewStore";

function previewRectForPaneZone(rect: SplitRect, position: SplitDropPosition): SplitRect {
  switch (position) {
    case "left":
      return { left: rect.left, top: rect.top, width: rect.width * 0.5, height: rect.height };
    case "right":
      return {
        left: rect.left + rect.width * 0.5,
        top: rect.top,
        width: rect.width * 0.5,
        height: rect.height,
      };
    case "top":
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height * 0.5 };
    case "bottom":
      return {
        left: rect.left,
        top: rect.top + rect.height * 0.5,
        width: rect.width,
        height: rect.height * 0.5,
      };
    case "center":
      return {
        left: rect.left + 8,
        top: rect.top + 8,
        width: Math.max(0, rect.width - 16),
        height: Math.max(0, rect.height - 16),
      };
  }
}

function zoneLabel(
  gt: ReturnType<typeof useGT>,
  source: SplitDragSource,
  hovered: SplitDropResolution,
): string | null {
  const blocked: SplitDropBlockedReason | null = hovered.blockedReason;
  if (blocked === "self") return null;
  if (blocked === "cap") {
    return gt`Max 4 panes: drop in center to replace`;
  }
  if (blocked === "max-rows") {
    return gt`Max 2 stacked panes per column`;
  }
  if (blocked === "height") {
    return gt`Window too short to stack`;
  }
  if (hovered.kind === "rail") {
    return hovered.side === "left" ? gt`Split far left` : gt`Split far right`;
  }
  if (source.kind === "pane") {
    switch (hovered.position) {
      case "center":
        return gt`Swap panes`;
      case "left":
        return gt`Move left`;
      case "right":
        return gt`Move right`;
      case "top":
        return gt`Stack above`;
      case "bottom":
        return gt`Stack below`;
    }
  }
  switch (hovered.position) {
    case "center":
      return gt`Open in this pane`;
    case "left":
      return gt`Split left`;
    case "right":
      return gt`Split right`;
    case "top":
      return gt`Stack above`;
    case "bottom":
      return gt`Stack below`;
  }
}

/**
 * Renders the 5-zone compass drop preview, 24px outer edge rails, 4-pane cap notice,
 * and floating ghost chip while dragging any sidebar item or pane header grip onto the workspace.
 */
export function SplitDropOverlay({
  hostElement,
  totalPanes,
}: {
  readonly hostElement: HTMLDivElement | null;
  readonly totalPanes: number;
}) {
  const gt = useGT();
  const portalContainer = usePortalContainer();
  const session = useSplitDragSession();

  if (session === null || hostElement === null) return null;

  const hostRect = hostElement.getBoundingClientRect();
  const { source, hovered } = session;
  const showRails = totalPanes >= 2;
  const label = hovered ? zoneLabel(gt, source, hovered) : null;

  const highlightRect =
    hovered === null || hovered.blockedReason === "self"
      ? null
      : hovered.kind === "rail"
        ? hovered.rect
        : previewRectForPaneZone(hovered.rect, hovered.position);

  const isCapBlocked = hovered?.blockedReason === "cap";
  const isBlocked = hovered?.blockedReason !== null && hovered?.blockedReason !== undefined;

  return (
    <>
      <div
        aria-hidden
        data-split-drop-overlay=""
        className="pointer-events-none absolute inset-0 z-40 overflow-hidden"
      >
        {showRails ? (
          <>
            <div
              data-split-drop-rail="left"
              data-active={hovered?.kind === "rail" && hovered.side === "left" ? "true" : undefined}
              className={cn(
                "absolute inset-y-1 left-1 rounded-md border border-dashed border-border/70 bg-muted/20 transition-colors motion-reduce:transition-none",
                hovered?.kind === "rail" &&
                  hovered.side === "left" &&
                  (isCapBlocked
                    ? "border-2 border-solid border-warning bg-warning/15"
                    : "border-2 border-solid border-primary bg-primary/20"),
              )}
              style={{ width: SPLIT_OUTER_RAIL_WIDTH_PX - 4 }}
            />
            <div
              data-split-drop-rail="right"
              data-active={
                hovered?.kind === "rail" && hovered.side === "right" ? "true" : undefined
              }
              className={cn(
                "absolute inset-y-1 right-1 rounded-md border border-dashed border-border/70 bg-muted/20 transition-colors motion-reduce:transition-none",
                hovered?.kind === "rail" &&
                  hovered.side === "right" &&
                  (isCapBlocked
                    ? "border-2 border-solid border-warning bg-warning/15"
                    : "border-2 border-solid border-primary bg-primary/20"),
              )}
              style={{ width: SPLIT_OUTER_RAIL_WIDTH_PX - 4 }}
            />
          </>
        ) : null}

        {hovered !== null && highlightRect !== null && label !== null ? (
          <div
            data-split-drop-zone={
              hovered.kind === "rail" ? `rail-${hovered.side}` : hovered.position
            }
            data-split-drop-pane={hovered.kind === "pane" ? hovered.paneId : undefined}
            data-split-drop-blocked={hovered.blockedReason ?? undefined}
            data-split-cap-notice={isCapBlocked ? "" : undefined}
            className={cn(
              "absolute flex items-center justify-center rounded-lg border-2 p-2 transition-all duration-100 motion-reduce:transition-none",
              isCapBlocked
                ? "border-warning bg-warning/15 text-warning-foreground"
                : isBlocked
                  ? "border-muted-foreground/50 bg-muted/40 text-muted-foreground"
                  : "border-primary bg-primary/15 text-foreground",
            )}
            style={{
              left: highlightRect.left - hostRect.left,
              top: highlightRect.top - hostRect.top,
              width: highlightRect.width,
              height: highlightRect.height,
            }}
          >
            <span
              className={cn(
                "rounded-md border px-2.5 py-1 text-xs font-medium shadow-sm",
                isCapBlocked
                  ? "border-warning/60 bg-background/95 text-warning-foreground"
                  : isBlocked
                    ? "border-border bg-background/95 text-muted-foreground"
                    : "border-primary/40 bg-background/95 text-foreground",
              )}
            >
              {label}
            </span>
          </div>
        ) : null}
      </div>

      {createPortal(
        <div
          aria-hidden="true"
          data-split-drag-ghost=""
          className="pointer-events-none fixed top-0 left-0 z-[100] flex max-w-64 items-center gap-1.5 rounded-md border border-border bg-popover/95 px-2.5 py-1.5 text-xs font-medium text-popover-foreground shadow-lg"
          style={{ transform: `translate(${session.x + 12}px, ${session.y + 12}px)` }}
        >
          <PaneTargetIcon target={source.target} />
          <span className="truncate">{source.title}</span>
        </div>,
        portalContainer ?? document.body,
      )}
    </>
  );
}
