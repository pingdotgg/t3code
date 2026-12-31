import { isElementOfAnyWindow, observeOwnResize } from "./ownerWindow.ts";

const isTextNode = (node: Node): node is Text => node.nodeType === Node.TEXT_NODE;

function nodeEdgeRect(node: Node, scroller: HTMLElement, atEnd: boolean): DOMRect | null {
  if (isElementOfAnyWindow(node)) return node !== scroller ? node.getBoundingClientRect() : null;
  if (!isTextNode(node) || node.data.length === 0) return null;
  const edge = scroller.ownerDocument.createRange();
  edge.setStart(node, atEnd ? node.data.length : 0);
  edge.collapse(true);
  return edge.getBoundingClientRect();
}

/** Chromium returns an all-zero rect for collapsed carets on element nodes (blank lines, next to chips). */
function collapsedRangeRect(range: Range, scroller: HTMLElement): DOMRect | null {
  const rect = range.getBoundingClientRect();
  if (rect.height > 0) return rect;
  const { startContainer: el, startOffset: i } = range;
  if (!isElementOfAnyWindow(el)) return null;
  for (const [start, step] of [
    [i, 1],
    [i - 1, -1],
  ] as const) {
    for (let idx = start; idx >= 0 && idx < el.childNodes.length; idx += step) {
      const node = el.childNodes[idx];
      const box = node ? nodeEdgeRect(node, scroller, step < 0) : null;
      if (box && box.height > 0) return box;
    }
  }
  const box = el !== scroller ? el.getBoundingClientRect() : null;
  return box && box.height > 0 ? box : null;
}

/**
 * apps/web's preserveReadingPosition: keeps the line in view through a width change. Native
 * anchoring keeps a paragraph's start fixed, losing the visible line in a long paragraph.
 * `enabled()` turning true after the reader's last scroll calls for `enabled`, which captures
 * their place on the next frame: until they scroll again there is none.
 */
export function preserveReadingPosition(
  scroller: HTMLElement,
  enabled: () => boolean = () => true,
): { readonly stop: () => void; readonly enabled: () => void } {
  // A thread pop-out shows the scroller in another window's document.
  const document = scroller.ownerDocument;
  const view = document.defaultView ?? window;
  // Seeded by the observer's first report or an earlier scroll, never read here: that would force
  // a layout mid-commit. A resize before either is not corrected.
  let width: number | null = null;
  let anchor: { range: Range; top: number; container: Node } | null = null;
  let frame: number | null = null;

  const capture = () => {
    width ??= scroller.clientWidth;
    if (frame !== null || scroller.clientWidth !== width) return;
    anchor = null;
    if (!enabled() || scroller.scrollTop === 0) return;
    const box = scroller.getBoundingClientRect();
    const selection =
      scroller.isContentEditable && document.activeElement === scroller
        ? document.getSelection()
        : null;
    if (selection?.isCollapsed && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0).cloneRange();
      const rect = collapsedRangeRect(range, scroller);
      if (
        rect &&
        scroller.contains(range.startContainer) &&
        rect.top >= box.top &&
        rect.bottom <= box.bottom
      ) {
        anchor = { range, top: rect.top - box.top, container: range.startContainer };
        return;
      }
    }
    // A point near the top captures text rather than the paragraph's bounding box.
    const x = box.left + box.width / 2;
    // The first point can land in paragraph spacing. Look only within the first few lines.
    for (let inset = Math.min(24, box.height / 2); inset < Math.min(64, box.height); inset += 8) {
      const y = box.top + inset;
      const position = document.caretPositionFromPoint?.(x, y);
      const fallback = position ? null : document.caretRangeFromPoint?.(x, y);
      // Inside an <input> or <textarea> the caret node is the element and the offset indexes its value.
      const node = position?.offsetNode ?? fallback?.startContainer;
      if (!node || node.nodeType !== Node.TEXT_NODE || !scroller.contains(node)) continue;
      const range = document.createRange();
      range.setStart(node, position?.offset ?? fallback?.startOffset ?? 0);
      range.collapse(true);
      const top = range.getBoundingClientRect().top - box.top;
      if (top >= 0 && top < scroller.clientHeight) {
        anchor = { range, top, container: node };
        break;
      }
    }
  };
  const restore = () => {
    // Replacing an anchored node relocates a live Range onto its parent element.
    if (
      !enabled() ||
      !anchor ||
      anchor.range.startContainer !== anchor.container ||
      !scroller.contains(anchor.container)
    )
      return;
    const rect = collapsedRangeRect(anchor.range, scroller);
    if (!rect) return;
    const delta = rect.top - scroller.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
  };
  const observer = observeOwnResize(scroller, () => {
    const nextWidth = scroller.clientWidth;
    if (width === null) width = nextWidth;
    if (nextWidth === width) {
      capture();
      return;
    }
    width = nextWidth;
    restore();
    if (frame !== null) view.cancelAnimationFrame(frame);
    // Virtualized rows can finish measuring in the next frame. Keep the same text anchor then.
    frame = view.requestAnimationFrame(() => {
      restore();
      frame = null;
      capture();
    });
  });
  observer.observe(scroller);
  scroller.addEventListener("scroll", capture, { passive: true });
  // Typing fires input, then selectionchange for the same caret. Measure it once.
  let typedCaret: { node: Node | null; offset: number } | null = null;
  const captureInput = () => {
    capture();
    const selection = scroller.isContentEditable ? document.getSelection() : null;
    typedCaret = selection?.isCollapsed
      ? { node: selection.anchorNode, offset: selection.anchorOffset }
      : null;
  };
  scroller.addEventListener("input", captureInput);
  const captureSelection = () => {
    if (document.activeElement !== scroller) return;
    const typed = typedCaret;
    typedCaret = null;
    const selection = typed && document.getSelection();
    if (
      selection?.isCollapsed &&
      selection.anchorNode === typed?.node &&
      selection.anchorOffset === typed.offset
    )
      return;
    capture();
  };
  if (scroller.isContentEditable) document.addEventListener("selectionchange", captureSelection);
  const interrupt = () => {
    if (frame !== null) view.cancelAnimationFrame(frame);
    anchor = null;
    // Scrolling wins over a pending resize correction; the next frame captures the reader's new place.
    frame = view.requestAnimationFrame(() => {
      frame = null;
      width = scroller.clientWidth;
      capture();
    });
  };
  scroller.addEventListener("wheel", interrupt, { passive: true });
  scroller.addEventListener("touchmove", interrupt, { passive: true });
  let enabledFrame: number | null = null;
  const stop = () => {
    observer.disconnect();
    if (frame !== null) view.cancelAnimationFrame(frame);
    if (enabledFrame !== null) view.cancelAnimationFrame(enabledFrame);
    scroller.removeEventListener("scroll", capture);
    scroller.removeEventListener("input", captureInput);
    document.removeEventListener("selectionchange", captureSelection);
    scroller.removeEventListener("wheel", interrupt);
    scroller.removeEventListener("touchmove", interrupt);
  };
  return {
    stop,
    enabled: () => {
      if (enabledFrame !== null) return;
      // Read once the frame's layout is done, not wherever the change is reported.
      enabledFrame = view.requestAnimationFrame(() => {
        enabledFrame = null;
        capture();
      });
    },
  };
}
