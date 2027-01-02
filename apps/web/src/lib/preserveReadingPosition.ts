import { observeResize } from "./observeResize";
import { isElementOfAnyWindow } from "./ownerWindow";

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

const SCROLL_IDLE_MS = 150;

/** Native anchoring keeps a paragraph's start fixed, losing the visible line in a long paragraph. */
export function preserveReadingPosition(
  scroller: HTMLElement,
  enabled: () => boolean = () => true,
): () => void {
  // A thread pop-out shows the scroller in another window's document.
  const document = scroller.ownerDocument;
  const view = document.defaultView ?? window;
  // Seeded by the observer's first report or an earlier scroll, never read here: that would force
  // a layout mid-commit. A resize before either is not corrected.
  let width: number | null = null;
  let anchor: { range: Range; top: number; container: Node } | null = null;
  let frame: number | null = null;
  let idleTimer: number | null = null;

  const capture = (fromMiddle = false) => {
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
    // The first point can land in paragraph spacing. Look only within the next few lines.
    const start = fromMiddle ? box.height / 2 : Math.min(24, box.height / 2);
    for (let inset = start; inset < Math.min(start + 40, box.height); inset += 8) {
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
  const anchorTop = () => {
    // Replacing an anchored node relocates a live Range onto its parent element.
    if (
      !anchor ||
      anchor.range.startContainer !== anchor.container ||
      !scroller.contains(anchor.container)
    )
      return null;
    const rect = collapsedRangeRect(anchor.range, scroller);
    return rect && rect.top - scroller.getBoundingClientRect().top;
  };
  const restore = () => {
    if (!enabled() || !anchor) return;
    const top = anchorTop();
    if (top === null) return;
    const delta = top - anchor.top;
    if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
  };
  const cancelIdleTimer = () => {
    if (idleTimer !== null) view.clearTimeout(idleTimer);
    idleTimer = null;
  };
  // Hit-testing text on every scroll is slow. Follow one visible line until it leaves the upper
  // half, so a resize during the scroll still has an anchor, then return to the top line when idle.
  const onScroll = () => {
    const scrolling = idleTimer !== null;
    cancelIdleTimer();
    idleTimer = view.setTimeout(() => {
      idleTimer = null;
      capture();
    }, SCROLL_IDLE_MS);
    if (frame !== null) return;
    if (
      !scrolling ||
      !anchor ||
      !enabled() ||
      scroller.scrollTop === 0 ||
      scroller.clientWidth !== width
    ) {
      capture();
      return;
    }
    const top = anchorTop();
    if (top !== null && top >= 0 && top <= scroller.clientHeight / 2) anchor.top = top;
    // A line lost above the top edge means the reader is moving down.
    else capture(top !== null && top < 0);
  };
  const stop = observeResize(scroller, () => {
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
  scroller.addEventListener("scroll", onScroll, { passive: true });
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
    if (frame === null) return;
    view.cancelAnimationFrame(frame);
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
  return () => {
    stop();
    cancelIdleTimer();
    if (frame !== null) view.cancelAnimationFrame(frame);
    scroller.removeEventListener("scroll", onScroll);
    scroller.removeEventListener("input", captureInput);
    document.removeEventListener("selectionchange", captureSelection);
    scroller.removeEventListener("wheel", interrupt);
    scroller.removeEventListener("touchmove", interrupt);
  };
}
