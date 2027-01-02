import {
  keptPanelWidth,
  panelWidth,
  StoredPanelWidth,
  storedPanelWidth,
} from "@t3tools/client-runtime/panel-width";
import { type PointerEvent as ReactPointerEvent, useLayoutEffect } from "react";

import { useLocalStorage, writeLocalStorageValue } from "./useLocalStorage";
import { useResizeDrag } from "./useResizeDrag";
import { useStableCallback } from "./useStableCallback";

/** The host must size itself from this custom property. */
export const RESIZABLE_WIDTH_PROPERTY = "--resizable-width";

export interface UseResizableWidthOptions {
  readonly storageKey: string;
  readonly defaultWidth: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  /** Caps a saved width when space shrinks. A drag may pass it, up to `maxWidth`. */
  readonly softMaxWidth?: number | undefined;
  readonly edge: "left" | "right";
}

export interface ResizableWidthHandlers {
  readonly ref: (node: HTMLElement | null) => (() => void) | undefined;
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) => void;
}

/** Uses the current default until a width is chosen; persists on drag end, not every frame. */
export function useResizableWidth(options: UseResizableWidthOptions): {
  readonly width: number;
  readonly setWidth: (width: number) => void;
  /** Saves the width on screen, so a wider saved one does not return when space grows. */
  readonly keepWidth: () => void;
  readonly handlers: ResizableWidthHandlers;
} {
  const { storageKey, defaultWidth, minWidth, maxWidth, softMaxWidth = Infinity, edge } = options;

  const bounds = { defaultWidth, minWidth, maxWidth, softMaxWidth };
  const clamp = (value: number): number => panelWidth(value, { ...bounds, softMaxWidth: Infinity });

  // Panels that share a key follow each other's drags, in this tab and in others.
  const [stored] = useLocalStorage(storageKey, null, StoredPanelWidth);
  const clampedWidth = panelWidth(stored, bounds);
  const restoreWidth = useStableCallback((host: HTMLElement | null) => {
    host?.style.setProperty(RESIZABLE_WIDTH_PROPERTY, `${clampedWidth}px`);
  });
  const currentStorageKey = useStableCallback(() => storageKey);

  const commitWidth = useStableCallback((nextStorageKey: string, nextWidth: number) => {
    // A width storage rejects still applies for this session.
    writeLocalStorageValue(
      nextStorageKey,
      storedPanelWidth(nextWidth, softMaxWidth),
      null,
      StoredPanelWidth,
      {
        keepRejected: true,
      },
    );
  });

  const keepWidth = useStableCallback(() => {
    const keptWidth = keptPanelWidth(stored, bounds);
    if (keptWidth !== null) commitWidth(storageKey, keptWidth);
  });

  const drag = useResizeDrag<HTMLElement>((event) => {
    const host = event.currentTarget.parentElement;
    // Disable drag transitions through transition-property; the host renders transition-duration.
    host?.style.setProperty("transition-property", "none");
    // The drag commits to the key and width it started from, even if the panel
    // switches keys before the pointer is released.
    const startStorageKey = storageKey;
    const startWidth = clampedWidth;
    return {
      width: startWidth,
      edge,
      bounds: { min: minWidth, max: maxWidth },
      resize(nextWidth) {
        host?.style.setProperty(RESIZABLE_WIDTH_PROPERTY, `${nextWidth}px`);
        return nextWidth;
      },
      finish(finalWidth, moved) {
        if (moved) commitWidth(startStorageKey, finalWidth);
        if (!moved || currentStorageKey() !== startStorageKey) restoreWidth(host);
      },
      cleanup(committed) {
        host?.style.removeProperty("transition-property");
        if (!committed) restoreWidth(host);
      },
    };
  });

  // Bounds and caps can change mid-drag (sidebar opens, window narrows), and the render
  // that carries them rewrites the committed width, so re-apply the live pointer position.
  const { refresh } = drag;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reapplies the live drag pointer position to the DOM before paint; does nothing without a drag
  useLayoutEffect(() => refresh({ min: minWidth, max: maxWidth }));

  return {
    width: clampedWidth,
    setWidth: (value) => commitWidth(storageKey, clamp(value)),
    keepWidth,
    handlers: {
      ref: drag.ref,
      onPointerDown: drag.onPointerDown,
      onPointerMove: drag.onPointerMove,
      onPointerUp: drag.onPointerUp,
      onPointerCancel: drag.onPointerCancel,
      onLostPointerCapture: drag.onLostPointerCapture,
    },
  };
}
