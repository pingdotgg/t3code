import * as Schema from "effect/Schema";
import { type PointerEvent as ReactPointerEvent, useLayoutEffect, useState } from "react";

import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "./useLocalStorage";
import { useResizeDrag } from "./useResizeDrag";
import { useStableCallback } from "./useStableCallback";

const WidthSchema = Schema.Finite;

/** The host must size itself from this custom property. */
export const RESIZABLE_WIDTH_PROPERTY = "--resizable-width";
export const RESIZABLE_HEIGHT_PROPERTY = "--resizable-height";

export interface UseResizableWidthOptions {
  readonly storageKey: string;
  readonly defaultWidth: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  readonly edge: "left" | "right";
  /**
   * Persists the panel as its share of the row instead of a pixel width, so it keeps that
   * share as the row grows or shrinks. `rowWidth` is null until the row is measured; the
   * panel then uses `defaultWidth` so a stored fraction is never read as pixels.
   */
  readonly ratio?:
    | { readonly rowWidth: number | null; readonly defaultFraction: number }
    | undefined;
}

export interface UseResizableDimensionOptions {
  readonly storageKey: string;
  readonly defaultSize: number;
  readonly minSize: number;
  readonly maxSize: number;
  readonly edge: "left" | "right" | "top" | "bottom";
  readonly cssProperty: string;
  readonly ratio?:
    | { readonly rowWidth: number | null; readonly defaultFraction: number }
    | undefined;
}

export interface ResizableWidthHandlers {
  readonly ref: (node: HTMLElement | null) => (() => void) | undefined;
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) => void;
}

/** Uses the current default until a size is chosen; persists on drag end, not every frame. */
export function useResizableDimension(options: UseResizableDimensionOptions): {
  readonly size: number;
  readonly setSize: (size: number) => void;
  readonly resetSize: () => void;
  readonly handlers: ResizableWidthHandlers;
} {
  const { storageKey, defaultSize, minSize, maxSize, edge, cssProperty, ratio } = options;
  const ratioRow = ratio?.rowWidth != null && ratio.rowWidth > 0 ? ratio.rowWidth : null;
  // A ratio panel starts at its default share of the row; the row is measured before paint.
  const ratioDefaultSize =
    ratio !== undefined && ratioRow !== null
      ? Math.round(ratioRow * ratio.defaultFraction)
      : defaultSize;

  const clamp = (value: number, fallback: number): number => {
    if (!Number.isFinite(value)) return fallback;
    return Math.max(minSize, Math.min(maxSize, value));
  };
  const resolveSize = (persisted: number | null): number => {
    if (ratio === undefined) return clamp(persisted ?? defaultSize, defaultSize);
    if (ratioRow === null) return clamp(defaultSize, defaultSize);
    const fraction =
      persisted !== null && Number.isFinite(persisted) && persisted > 0 && persisted < 1
        ? persisted
        : ratio.defaultFraction;
    return clamp(Math.round(fraction * ratioRow), clamp(ratioDefaultSize, defaultSize));
  };

  const readSize = (): number | null => {
    if (typeof window === "undefined") return null;
    try {
      return getLocalStorageItem(storageKey, WidthSchema);
    } catch (error) {
      console.error("Could not read persisted panel size.", error);
      return null;
    }
  };
  const [sizeState, setSizeState] = useState(() => ({ storageKey, size: readSize() }));
  if (sizeState.storageKey !== storageKey) {
    setSizeState({ storageKey, size: readSize() });
  }

  const clampedSize = resolveSize(sizeState.size);
  const restoreSize = useStableCallback((host: HTMLElement | null) => {
    host?.style.setProperty(cssProperty, `${clampedSize}px`);
  });

  const commitSize = (nextStorageKey: string, nextSize: number) => {
    // Resizing remains usable for this session when browser storage is unavailable.
    setSizeState({ storageKey: nextStorageKey, size: nextSize });
    try {
      setLocalStorageItem(nextStorageKey, nextSize, WidthSchema);
    } catch (error) {
      console.error("Could not persist panel size.", error);
    }
  };

  const drag = useResizeDrag<HTMLElement>((event) => {
    const host = event.currentTarget.parentElement;
    // Disable drag transitions through transition-property; the host renders transition-duration.
    host?.style.setProperty("transition-property", "none");
    // The drag commits to the key and size it started from, even if the panel
    // switches keys before the pointer is released.
    const startStorageKey = storageKey;
    const startSize = clampedSize;
    // A ratio panel stores the pointer's share of the row it started in.
    const startRatioRow = ratioRow;
    return {
      width: startSize,
      edge,
      bounds: { min: minSize, max: maxSize },
      resize(nextSize) {
        host?.style.setProperty(cssProperty, `${nextSize}px`);
        return nextSize;
      },
      finish(finalSize, moved) {
        if (!moved) {
          restoreSize(host);
        } else if (ratio !== undefined) {
          if (startRatioRow !== null) commitSize(startStorageKey, finalSize / startRatioRow);
        } else {
          commitSize(startStorageKey, finalSize);
        }
      },
      cleanup(committed) {
        host?.style.removeProperty("transition-property");
        if (!committed) host?.style.setProperty(cssProperty, `${startSize}px`);
      },
    };
  });

  // Bounds can change mid-drag (sidebar opens, window narrows), and the render
  // that carries them rewrites the committed size, so re-apply the live pointer position.
  const { refresh } = drag;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reapplies the live drag pointer position to the DOM before paint when the bounds change
  useLayoutEffect(() => refresh({ min: minSize, max: maxSize }), [refresh, minSize, maxSize]);

  const resetSize = () => {
    setSizeState({ storageKey, size: null });
    try {
      removeLocalStorageItem(storageKey);
    } catch (error) {
      console.error("Could not clear persisted panel size.", error);
    }
  };

  return {
    size: clampedSize,
    setSize: (value) => {
      const clamped = clamp(value, defaultSize);
      if (ratio !== undefined) {
        if (ratioRow !== null) commitSize(storageKey, clamped / ratioRow);
        return;
      }
      commitSize(storageKey, clamped);
    },
    resetSize,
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

/** Uses the current default until a width is chosen; persists on drag end, not every frame. */
export function useResizableWidth(options: UseResizableWidthOptions): {
  readonly width: number;
  readonly setWidth: (width: number) => void;
  /** Clears a chosen width so the default (or default fraction) applies again. */
  readonly resetWidth: () => void;
  readonly handlers: ResizableWidthHandlers;
} {
  const { size, setSize, resetSize, handlers } = useResizableDimension({
    storageKey: options.storageKey,
    defaultSize: options.defaultWidth,
    minSize: options.minWidth,
    maxSize: options.maxWidth,
    edge: options.edge,
    cssProperty: RESIZABLE_WIDTH_PROPERTY,
    ratio: options.ratio,
  });
  return { width: size, setWidth: setSize, resetWidth: resetSize, handlers };
}
