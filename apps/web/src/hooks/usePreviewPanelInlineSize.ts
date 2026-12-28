import { useState } from "react";

import { type ResizableWidthHandlers, useResizableWidth } from "./useResizableWidth";
import { THREAD_MAIN_CONTENT_MIN_WIDTH } from "../components/threadSidebarWidth";
import { observeResize } from "../lib/observeResize";

export interface PreviewPanelInlineSize {
  readonly width: number;
  readonly handlers: ResizableWidthHandlers;
  /** Ref-callback body for the panel host: measures the row the panel shares. */
  readonly observeRow: (host: HTMLElement) => () => void;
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
    readonly container?: HTMLElement | null | undefined;
  } = {},
): PreviewPanelInlineSize {
  const enabled = options.enabled ?? true;
  const container = options.container;
  const [maxWidth, setMaxWidth] = useState(() =>
    getPreviewPanelMaxWidth(typeof window === "undefined" ? 1280 : window.innerWidth),
  );
  const [comfortableWidth, setComfortableWidth] = useState(Infinity);
  // A default that follows the window may shrink with it down to the fixed one, but not grow.
  const windowDefaultWidth = options.defaultWidth ?? PREVIEW_PANEL_DEFAULT_WIDTH;
  const [defaultWidth, setDefaultWidth] = useState(windowDefaultWidth);
  const nextDefaultWidth = Math.max(windowDefaultWidth, PREVIEW_PANEL_DEFAULT_WIDTH);
  if (nextDefaultWidth < defaultWidth) setDefaultWidth(nextDefaultWidth);
  const { width, keepWidth, handlers } = useResizableWidth({
    storageKey: options.widthStorageKey ?? PREVIEW_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth,
    minWidth: PREVIEW_PANEL_MIN_WIDTH,
    maxWidth,
    // A narrow row still fits the default beside a smaller column.
    softMaxWidth: Math.max(defaultWidth, comfortableWidth),
    edge: "left",
  });
  const observeRow = (host: HTMLElement) => {
    const row = container ?? (enabled ? host.parentElement : null) ?? null;
    // The panel's own window: a thread pop-out has its own width.
    const view = host.ownerDocument.defaultView ?? window;
    // Only the derived caps are stored: the row resizes every frame of a sidebar
    // drag, but unchanged caps skip re-rendering the owner.
    let rowWidth: number | undefined;
    let viewportWidth = Infinity;
    const updateMaxWidth = () => {
      viewportWidth = view.innerWidth;
      const nextMaxWidth = getPreviewPanelMaxWidth(viewportWidth, rowWidth);
      setMaxWidth(nextMaxWidth);
      if (rowWidth === undefined) return;
      // Past the hard cap it changes nothing.
      setComfortableWidth(
        Math.min(nextMaxWidth, Math.floor(rowWidth) - THREAD_MAIN_CONTENT_MIN_WIDTH),
      );
    };
    let frame = 0;
    const onResize = () => {
      // Runs before the wider row is measured, while the old width is still rendered.
      if (view.innerWidth > viewportWidth) keepWidth();
      if (frame !== 0) return;
      frame = view.requestAnimationFrame(() => {
        frame = 0;
        updateMaxWidth();
      });
    };
    view.addEventListener("resize", onResize);
    // The first observation is flushed before paint, so the width is clamped without an
    // over-wide flash and without forcing layout from the ref callback (a row clientWidth read).
    let stopObserving: (() => void) | undefined;
    if (row) {
      stopObserving = observeResize(row, (entries) => {
        const entry = entries.at(-1);
        if (!entry) return;
        rowWidth = entry.contentRect.width;
        updateMaxWidth();
      });
    } else {
      updateMaxWidth();
    }
    return () => {
      view.removeEventListener("resize", onResize);
      if (frame !== 0) view.cancelAnimationFrame(frame);
      stopObserving?.();
    };
  };
  return { width, handlers, observeRow };
}

function getPreviewPanelMaxWidth(viewportWidth: number, containerWidth?: number): number {
  const fractionCap = Math.floor(viewportWidth * PREVIEW_PANEL_MAX_WIDTH_FRACTION);
  const containerCap =
    containerWidth === undefined ? Infinity : Math.floor(containerWidth) - SIBLING_COLUMN_MIN_WIDTH;
  // Keep max >= min; an inverted clamp would overwrite the saved width on drag end.
  return Math.max(PREVIEW_PANEL_MIN_WIDTH, Math.min(fractionCap, containerCap));
}
