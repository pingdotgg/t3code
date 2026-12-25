/**
 * A resized or rotated page announces its size before a frame at that size paints, and a queued old
 * frame can still paint after it. Until they agree, the picture does not show where the page is.
 */
export const previewFrameMatchesViewport = (
  frame: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
): boolean =>
  // Both sizes are rounded, the page's after zoom, so allow one pixel on every side.
  Math.abs(frame.width * viewport.height - frame.height * viewport.width) <=
  frame.width + frame.height + viewport.width + viewport.height;
