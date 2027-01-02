const PINCH_ZOOMED_ATTRIBUTE = "data-pinch-zoomed";

/** apps/web's: marks the document while the page is pinch-zoomed; index.css then lets scrolling pan the zoomed view. */
export function syncDocumentPinchZoomAttribute(): () => void {
  const viewport = typeof window === "undefined" ? null : window.visualViewport;
  if (!viewport) return () => {};

  const root = document.documentElement;
  const update = () => {
    const zoomed = viewport.scale > 1;
    if (root.hasAttribute(PINCH_ZOOMED_ATTRIBUTE) !== zoomed) {
      root.toggleAttribute(PINCH_ZOOMED_ATTRIBUTE, zoomed);
    }
  };

  update();
  viewport.addEventListener("resize", update);
  return () => viewport.removeEventListener("resize", update);
}
