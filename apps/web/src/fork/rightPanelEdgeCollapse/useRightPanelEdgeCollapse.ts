import { useLayoutEffect, useRef, useState } from "react";

import type { PreviewPanelInlineSize } from "~/hooks/usePreviewPanelInlineSize";
import { RESIZABLE_WIDTH_PROPERTY } from "~/hooks/useResizableWidth";
import { useResizeDrag } from "~/hooks/useResizeDrag";
import { useStableCallback } from "~/hooks/useStableCallback";

import { setRightPanelClosePreview } from "./closePreview";
import { type EdgeCollapseIntent, resolveEdgeCollapseIntent } from "./edgeCollapse.logic";

export interface RightPanelEdgeCollapseOptions {
  readonly inlineSize: PreviewPanelInlineSize;
  /** The row the panel shares with the chat column; falls back to the panel's parent. */
  readonly container: HTMLElement | null;
  readonly widthStorageKey: string;
  /**
   * True for an open, inline, unmaximized panel. While false, the panel's own
   * render owns its width, and a drag it interrupts leaves that width alone.
   */
  readonly enabled: boolean;
  readonly onClosePanel: () => void;
  readonly onMaximizePanel: () => void;
}

export interface RightPanelEdgeCollapseResult {
  readonly inlineSize: PreviewPanelInlineSize;
  /** True while the drag previews closing the panel, so hosted surfaces hide with it. */
  readonly surfaceHidden: boolean;
}

/**
 * Replaces the panel's resize drag with one that closes the panel past its right
 * limit and maximizes it past its left limit. Neither edge saves a new width, so
 * reopening or restoring the panel shows the width it had before the drag.
 */
export function useRightPanelEdgeCollapse(
  options: RightPanelEdgeCollapseOptions,
): RightPanelEdgeCollapseResult {
  const { inlineSize, enabled, widthStorageKey } = options;
  const [surfaceHidden, setSurfaceHidden] = useState(false);
  const readLive = useStableCallback(() => options);
  // The width key a drag started under; the drag ends if the panel switches keys.
  const dragKey = useRef<string | null>(null);

  const drag = useResizeDrag<HTMLElement>((event) => {
    const host = event.currentTarget.parentElement;
    if (!enabled || !host) return null;
    const activeKey = widthStorageKey;
    dragKey.current = activeKey;
    const container = options.container;
    const renderedWidth = Math.round(host.getBoundingClientRect().width);
    const startWidth = renderedWidth > 0 ? renderedWidth : inlineSize.width;
    const restingInlineWidth = `var(${RESIZABLE_WIDTH_PROPERTY})`;
    const setPanelWidth = (width: number) =>
      host.style.setProperty(RESIZABLE_WIDTH_PROPERTY, `${width}px`);
    // React writes the width property only when the width changes, which an edge release does not.
    const restoreRenderedWidth = () => setPanelWidth(readLive().inlineSize.width);
    let intent: EdgeCollapseIntent = "resize";
    let hidden = false;
    const syncSurfaceHidden = (next: boolean) => {
      if (next === hidden) return;
      hidden = next;
      setSurfaceHidden(next);
      setRightPanelClosePreview(activeKey, next);
    };
    host.style.setProperty("transition-property", "none");
    return {
      width: startWidth,
      edge: "left",
      bounds: { min: inlineSize.minWidth, max: inlineSize.maxWidth },
      cancelOnInterrupt: true,
      resize(clampedWidth, rawWidth) {
        const live = readLive().inlineSize;
        const containerWidth = container?.clientWidth || host.parentElement?.clientWidth || 0;
        intent = resolveEdgeCollapseIntent({
          previous: intent,
          rawWidth,
          minWidth: live.minWidth,
          maxWidth: live.maxWidth,
          containerWidth,
        });
        syncSurfaceHidden(intent === "close-panel");
        if (intent === "close-panel") {
          host.style.width = "0px";
          host.style.borderLeftWidth = "0px";
          // The clipped content keeps a usable width while the host shrinks to nothing.
          setPanelWidth(live.minWidth);
        } else if (intent === "maximize-panel") {
          host.style.width = "100%";
          host.style.borderLeftWidth = "0px";
          setPanelWidth(containerWidth);
        } else {
          host.style.width = restingInlineWidth;
          host.style.removeProperty("border-left-width");
          setPanelWidth(clampedWidth);
        }
        return clampedWidth;
      },
      cleanup(committed) {
        dragKey.current = null;
        syncSurfaceHidden(false);
        host.style.removeProperty("transition-property");
        host.style.removeProperty("border-left-width");
        // A committed edge release keeps its 0 or 100% width until React renders the
        // closed or maximized panel, so nothing flashes at the old width. A drag cancelled
        // because the panel closed or maximized keeps the width React just rendered.
        const restoreWidth = committed ? intent === "resize" : readLive().enabled;
        if (restoreWidth) host.style.width = restingInlineWidth;
        if (!committed || intent !== "resize") restoreRenderedWidth();
      },
      finish(finalWidth, moved) {
        const live = readLive();
        if (!moved) {
          host.style.width = restingInlineWidth;
          restoreRenderedWidth();
          return;
        }
        if (intent === "resize") {
          live.inlineSize.setWidth(finalWidth);
          return;
        }
        if (intent === "close-panel") live.onClosePanel();
        else live.onMaximizePanel();
        // A panel that stayed open and unmaximized gets its width back.
        requestAnimationFrame(() => {
          if (host.isConnected && dragKey.current === null && readLive().enabled) {
            host.style.width = restingInlineWidth;
          }
        });
      },
    };
  });

  const { cancel, refresh } = drag;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reapplies the live drag pointer position to the DOM before paint when the bounds change
  useLayoutEffect(
    () => refresh({ min: inlineSize.minWidth, max: inlineSize.maxWidth }),
    [refresh, inlineSize.minWidth, inlineSize.maxWidth],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- abandons a drag before paint when the panel stops being resizable or switches to another thread's width
  useLayoutEffect(() => {
    if (!enabled || widthStorageKey !== dragKey.current) cancel();
  }, [cancel, enabled, widthStorageKey]);

  return {
    surfaceHidden,
    inlineSize: {
      ...inlineSize,
      handlers: {
        ref: drag.ref,
        onPointerDown: drag.onPointerDown,
        onPointerMove: drag.onPointerMove,
        onPointerUp: drag.onPointerUp,
        onPointerCancel: drag.onPointerCancel,
        onLostPointerCapture: drag.onLostPointerCapture,
      },
    },
  };
}
