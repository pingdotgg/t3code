export interface ComposerOverlayInsetInput {
  readonly overlayHeight: number | null;
  readonly fallbackOverlayHeight?: number;
  readonly rowHeight: number | null;
  readonly animatedRowHeight: number;
  readonly bottomOffset?: number;
}

/**
 * Computes the scroll-end inset needed to keep the last message clear of the floating composer.
 * Uses the UI-thread animated editor row height to lead layout by a frame once initialized, and
 * falls back to the measured overlay height alone before the editor reports a positive row height.
 */
export function resolveComposerOverlayInset(input: ComposerOverlayInsetInput): number | null {
  "worklet";
  const measuredOverlay =
    input.overlayHeight !== null && input.overlayHeight > 0 ? input.overlayHeight : null;
  const baseHeight =
    measuredOverlay ??
    (input.fallbackOverlayHeight !== undefined && input.fallbackOverlayHeight > 0
      ? input.fallbackOverlayHeight
      : null);
  if (baseHeight === null) return null;

  const rowDelta =
    measuredOverlay !== null &&
    input.rowHeight !== null &&
    input.rowHeight > 0 &&
    input.animatedRowHeight > 0
      ? input.animatedRowHeight - input.rowHeight
      : 0;
  const bottomOffset =
    input.bottomOffset !== undefined && input.bottomOffset > 0 ? input.bottomOffset : 0;

  return Math.max(0, baseHeight + rowDelta + bottomOffset);
}
