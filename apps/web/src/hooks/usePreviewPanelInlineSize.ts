import { useState } from "react";

import { type ResizableWidthHandlers, useResizableWidth } from "./useResizableWidth";
import { observeResize } from "../lib/observeResize";

export interface PreviewPanelInlineSize {
  readonly width: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  readonly setWidth: (width: number) => void;
  readonly handlers: ResizableWidthHandlers;
  /** Ref-callback body for the panel host: measures the row the panel shares. */
  readonly observeRow: (host: HTMLElement) => () => void;
  /** Clears a dragged width or ratio so the default split applies again. */
  readonly resetWidth: () => void;
}

const PREVIEW_PANEL_WIDTH_STORAGE_KEY = "t3code:preview-panel-width";
const PREVIEW_PANEL_MIN_WIDTH = 360;
const PREVIEW_PANEL_MAX_WIDTH_FRACTION = 0.7;
/** Below this, the sibling chat column's composer overflows. */
const SIBLING_COLUMN_MIN_WIDTH = 360;
const PREVIEW_PANEL_DEFAULT_WIDTH = 540;

export function usePreviewPanelInlineSize(
  options: {
    readonly enabled?: boolean | undefined;
    readonly widthStorageKey?: string | undefined;
    readonly defaultWidth?: number | undefined;
    /**
     * Splits the row evenly by default and keeps that share when the row resizes. The
     * persisted value is a fraction of the row, not a pixel width.
     */
    readonly defaultWidthFraction?: number | undefined;
    readonly container?: HTMLElement | null | undefined;
  } = {},
): PreviewPanelInlineSize {
  const enabled = options.enabled ?? true;
  const container = options.container;
  const defaultWidthFraction = options.defaultWidthFraction;
  const ratioMode = defaultWidthFraction !== undefined;
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window === "undefined" ? 1280 : window.innerWidth,
  );
  // The workspace row is usually measured already when the panel mounts, so start from it
  // instead of painting the default width for a frame before the first 50/50 split.
  const [rowWidth, setRowWidth] = useState<number | null>(() => {
    const measured = options.container?.clientWidth ?? 0;
    return measured > 0 ? measured : null;
  });
  const [maxWidth, setMaxWidth] = useState(() => {
    const measured = options.container?.clientWidth ?? 0;
    return getPreviewPanelMaxWidth(
      typeof window === "undefined" ? 1280 : window.innerWidth,
      measured > 0 ? measured : undefined,
    );
  });
  // A split panel only needs its own minimum; `viewportWidth / 3` becomes huge on wide
  // screens and would stop the chat and the panel from sharing the row evenly.
  const minWidth = ratioMode
    ? Math.min(maxWidth, PREVIEW_PANEL_MIN_WIDTH)
    : Math.min(maxWidth, Math.max(PREVIEW_PANEL_MIN_WIDTH, Math.floor(viewportWidth / 3)));
  const { width, setWidth, handlers, resetWidth } = useResizableWidth({
    storageKey: options.widthStorageKey ?? PREVIEW_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth:
      options.defaultWidth ??
      (defaultWidthFraction !== undefined && rowWidth !== null && rowWidth > 0
        ? Math.round(rowWidth * defaultWidthFraction)
        : PREVIEW_PANEL_DEFAULT_WIDTH),
    minWidth,
    maxWidth,
    edge: "left",
    ...(defaultWidthFraction !== undefined
      ? { ratio: { rowWidth, defaultFraction: defaultWidthFraction } }
      : {}),
  });
  const observeRow = (host: HTMLElement) => {
    const row = container ?? (enabled ? host.parentElement : null) ?? null;
    // The panel's own window: a thread pop-out has its own width.
    const view = host.ownerDocument.defaultView ?? window;
    // Ref callbacks run before paint, so the width is clamped without an over-wide
    // flash on mount.
    const measure = () => {
      setViewportWidth(view.innerWidth);
      setRowWidth(row?.clientWidth ?? null);
      setMaxWidth(getPreviewPanelMaxWidth(view.innerWidth, row?.clientWidth));
    };
    measure();
    let frame = 0;
    const onResize = () => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    view.addEventListener("resize", onResize);
    const stopObserving = row ? observeResize(row, measure) : undefined;
    return () => {
      view.removeEventListener("resize", onResize);
      if (frame !== 0) window.cancelAnimationFrame(frame);
      stopObserving?.();
    };
  };
  return { width, minWidth, maxWidth, setWidth, handlers, observeRow, resetWidth };
}

function getPreviewPanelMaxWidth(viewportWidth: number, containerWidth?: number): number {
  const fractionCap = Math.floor(viewportWidth * PREVIEW_PANEL_MAX_WIDTH_FRACTION);
  const containerCap =
    containerWidth === undefined ? Infinity : Math.floor(containerWidth) - SIBLING_COLUMN_MIN_WIDTH;
  // Keep max >= min; an inverted clamp would overwrite the saved width on drag end.
  return Math.max(PREVIEW_PANEL_MIN_WIDTH, Math.min(fractionCap, containerCap));
}
