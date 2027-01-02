import * as Schema from "effect/Schema";

/**
 * A resizable panel's saved width, or null while none is saved, so an unsaved width follows a
 * responsive default. `overshoot` is how far past the soft cap the user dragged; a bare number is
 * a width within it.
 */
export const StoredPanelWidth = Schema.NullOr(
  Schema.Union([Schema.Finite, Schema.Struct({ width: Schema.Finite, overshoot: Schema.Finite })]),
);
export type StoredPanelWidth = typeof StoredPanelWidth.Type;

export interface PanelWidthBounds {
  readonly defaultWidth: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  /** Caps a saved width when space shrinks. A drag may pass it, up to `maxWidth`. */
  readonly softMaxWidth: number;
}

const savedWidth = (stored: StoredPanelWidth) =>
  typeof stored === "number" ? { width: stored, overshoot: 0 } : (stored ?? null);

/** The width a panel shows: the saved one, or the default, within its caps. */
export function panelWidth(stored: StoredPanelWidth, bounds: PanelWidthBounds): number {
  const saved = savedWidth(stored);
  const width = Math.min(
    saved?.width ?? bounds.defaultWidth,
    bounds.softMaxWidth + (saved?.overshoot ?? 0),
  );
  if (!Number.isFinite(width)) return bounds.defaultWidth;
  return Math.max(bounds.minWidth, Math.min(bounds.maxWidth, width));
}

/** What to save for a width the user chose. */
export function storedPanelWidth(width: number, softMaxWidth: number): StoredPanelWidth {
  return width > softMaxWidth ? { width, overshoot: width - softMaxWidth } : width;
}

/**
 * The width to save as space grows, so a wider saved one does not return; null to keep the saved
 * one. Call it before the larger caps apply, while the narrower width is still on screen.
 */
export function keptPanelWidth(stored: StoredPanelWidth, bounds: PanelWidthBounds): number | null {
  const saved = savedWidth(stored);
  if (saved === null) return null;
  // A window too small for even the default must not leave the panel that narrow.
  const kept = Math.max(panelWidth(stored, bounds), bounds.defaultWidth);
  return kept < saved.width ? kept : null;
}

export const PREVIEW_PANEL_MIN_WIDTH = 360;
export const PREVIEW_PANEL_DEFAULT_WIDTH = 540;
const PREVIEW_PANEL_MAX_WIDTH_FRACTION = 0.7;
/** Below this, the sibling chat column's composer overflows. */
const SIBLING_COLUMN_MIN_WIDTH = 360;
/** The room the chat keeps beside a panel unless the user drags into it. */
export const THREAD_MAIN_CONTENT_MIN_WIDTH = 40 * 16;

/** The right panel's caps from its window and, once measured, the row it shares with the chat. */
export function previewPanelCaps(
  viewportWidth: number,
  rowWidth?: number | undefined,
): { readonly maxWidth: number; readonly comfortableWidth: number } {
  const fractionCap = Math.floor(viewportWidth * PREVIEW_PANEL_MAX_WIDTH_FRACTION);
  const rowCap =
    rowWidth === undefined ? Infinity : Math.floor(rowWidth) - SIBLING_COLUMN_MIN_WIDTH;
  // Keep max >= min; an inverted clamp would overwrite the saved width on drag end.
  const maxWidth = Math.max(PREVIEW_PANEL_MIN_WIDTH, Math.min(fractionCap, rowCap));
  // Past the hard cap it changes nothing.
  const comfortableWidth =
    rowWidth === undefined
      ? Infinity
      : Math.min(maxWidth, Math.floor(rowWidth) - THREAD_MAIN_CONTENT_MIN_WIDTH);
  return { maxWidth, comfortableWidth };
}

/** The soft cap: the chat keeps its room, but a narrow row still fits the default beside it. */
export const previewPanelSoftMaxWidth = (defaultWidth: number, comfortableWidth: number) =>
  Math.max(defaultWidth, comfortableWidth);
