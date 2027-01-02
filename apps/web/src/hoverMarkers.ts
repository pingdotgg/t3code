let setLastPointer: ((isMouse: boolean) => void) | undefined;

// index.css gates hover variants on these markers instead of media queries, so a VDI/VM mouse that
// Chromium reports as non-hovering can set them too. Every page that loads index.css must call this.
export function startHoverMarkers() {
  const root = document.documentElement;
  const hoverQuery = window.matchMedia("(hover: hover)");
  const anyHoverQuery = window.matchMedia("(any-hover: hover)");
  let lastPointerIsMouse = false;
  const syncHoverMarkers = () => {
    const mouseFallback = lastPointerIsMouse && !anyHoverQuery.matches;
    root.toggleAttribute("data-hover", hoverQuery.matches || mouseFallback);
    root.toggleAttribute("data-any-hover", anyHoverQuery.matches || mouseFallback);
  };
  hoverQuery.addEventListener("change", syncHoverMarkers);
  anyHoverQuery.addEventListener("change", syncHoverMarkers);
  syncHoverMarkers();

  setLastPointer = (isMouse) => {
    if (isMouse === lastPointerIsMouse) return;
    lastPointerIsMouse = isMouse;
    syncHoverMarkers();
  };
  trackHoverPointer(window);
}

// Pointer events stay in their own window, so a pop-out reports its pointer here too; its root
// copies this page's markers.
export function trackHoverPointer(
  view: Pick<Window, "addEventListener" | "removeEventListener">,
): () => void {
  // Capture phase: a handler that stops propagation must not hide the pointer type.
  const options = { capture: true, passive: true };
  const onMove = (event: PointerEvent) => setLastPointer?.(event.pointerType === "mouse");
  // A tap may never move, so presses clear the marker before its hover sticks. They never set
  // it: the app replays synthetic mouse presses (HostedBrowserWebview).
  const onDown = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") setLastPointer?.(false);
  };
  view.addEventListener("pointermove", onMove, options);
  view.addEventListener("pointerdown", onDown, options);
  return () => {
    view.removeEventListener("pointermove", onMove, options);
    view.removeEventListener("pointerdown", onDown, options);
  };
}
