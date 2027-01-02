import {
  PREVIEW_PANEL_DEFAULT_WIDTH,
  PREVIEW_PANEL_MIN_WIDTH,
  previewPanelCaps,
  previewPanelSoftMaxWidth,
} from "@t3tools/client-runtime/panel-width";
import { useState } from "react";

import { type ResizableWidthHandlers, useResizableWidth } from "./useResizableWidth";
import { observeResize } from "../lib/observeResize";

export interface PreviewPanelInlineSize {
  readonly width: number;
  readonly handlers: ResizableWidthHandlers;
  /** Ref-callback body for the panel host: measures the row the panel shares. */
  readonly observeRow: (host: HTMLElement) => () => void;
}

const PREVIEW_PANEL_WIDTH_STORAGE_KEY = "t3code:preview-panel-width";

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
  const [maxWidth, setMaxWidth] = useState(
    () => previewPanelCaps(typeof window === "undefined" ? 1280 : window.innerWidth).maxWidth,
  );
  const [comfortableWidth, setComfortableWidth] = useState(Infinity);
  // A default that follows the window may shrink with it, but not grow.
  const nextDefaultWidth = options.defaultWidth ?? PREVIEW_PANEL_DEFAULT_WIDTH;
  const [defaultWidth, setDefaultWidth] = useState(nextDefaultWidth);
  if (nextDefaultWidth < defaultWidth) setDefaultWidth(nextDefaultWidth);
  const { width, keepWidth, handlers } = useResizableWidth({
    storageKey: options.widthStorageKey ?? PREVIEW_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth,
    minWidth: PREVIEW_PANEL_MIN_WIDTH,
    maxWidth,
    softMaxWidth: previewPanelSoftMaxWidth(defaultWidth, comfortableWidth),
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
      const caps = previewPanelCaps(viewportWidth, rowWidth);
      setMaxWidth(caps.maxWidth);
      setComfortableWidth(caps.comfortableWidth);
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
