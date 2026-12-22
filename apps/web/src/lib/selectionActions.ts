export const SELECTION_MULTI_CLICK_INTERVAL_MS = 500;
const SELECTION_SETTLE_MS = 150;
const SELECTION_TOOLBAR_GAP = 6;
// Clears the native selection handles, which hang past the selected text.
const SELECTION_TOUCH_GAP = 24;
const SELECTION_TOOLBAR_MARGIN = 8;
// Where the cursor lands inside the toolbar: on its first action, past the border and padding.
const RELEASE_INSET = { x: 16, y: 14 };

export type SelectionPoint = { x: number; y: number };

type SelectionToolbarSpace = {
  bounds: SelectionRect;
  viewport: { width: number; height: number };
};

/** The widest a selection toolbar can be inside the visible part of `bounds`. */
export function resolveSelectionToolbarMaxWidth({ bounds, viewport }: SelectionToolbarSpace) {
  const width = Math.min(bounds.right, viewport.width) - Math.max(bounds.left, 0);
  return Math.max(0, width - 2 * SELECTION_TOOLBAR_MARGIN);
}

/**
 * Places a selection toolbar with its first action under `release`, where a mouse drag let go.
 * Near the right edge it drops just below `release` instead, so a later action is never under the
 * cursor. Without `release` (keyboard, touch, multi-click, scroll restore) it sits above the
 * selection at `anchorLeft`, or below it. It stays inside `bounds` and the window.
 */
export function resolveSelectionToolbarPosition(
  options: SelectionToolbarSpace & {
    selection: { top: number; bottom: number };
    anchorLeft: number;
    release?: SelectionPoint | null;
    touch?: boolean;
    size: { width: number; height: number };
  },
) {
  const { bounds, selection, anchorLeft, release, touch, size, viewport } = options;
  const minLeft = Math.max(bounds.left, 0) + SELECTION_TOOLBAR_MARGIN;
  const maxLeft = Math.min(bounds.right, viewport.width) - SELECTION_TOOLBAR_MARGIN - size.width;
  const minTop = Math.max(bounds.top, 0) + SELECTION_TOOLBAR_MARGIN;
  const maxTop = Math.min(bounds.bottom, viewport.height) - SELECTION_TOOLBAR_MARGIN - size.height;
  const x = Math.max(
    minLeft,
    Math.min(release ? release.x - RELEASE_INSET.x : anchorLeft, maxLeft),
  );
  if (release) {
    const onCursor = release.y - RELEASE_INSET.y;
    if (release.x - RELEASE_INSET.x <= maxLeft && onCursor >= minTop && onCursor <= maxTop) {
      return { x, y: onCursor };
    }
    const below = release.y + SELECTION_TOOLBAR_GAP;
    const above = release.y - SELECTION_TOOLBAR_GAP - size.height;
    // A drag can let go over the composer or above the timeline.
    return { x, y: Math.max(minTop, Math.min(below <= maxTop ? below : above, maxTop)) };
  }
  // iOS draws its Copy / Look Up menu above a touch selection, so the toolbar prefers below it.
  const gap = touch ? SELECTION_TOUCH_GAP : SELECTION_TOOLBAR_GAP;
  const above = Math.max(selection.top, bounds.top) - gap - size.height;
  const below = Math.min(selection.bottom, bounds.bottom) + gap;
  const fitsAbove = above >= minTop;
  const fitsBelow = below <= maxTop;
  return {
    x,
    // A selection that fills the viewport leaves room on neither side, so the toolbar pins to its top.
    y: (touch ? !fitsBelow && fitsAbove : fitsAbove) ? above : fitsBelow ? below : minTop,
  };
}

type SelectionRect = { left: number; top: number; right: number; bottom: number };

export function isSelectionRectVisible(rect: SelectionRect, clips: readonly SelectionRect[]) {
  let { left, top, right, bottom } = rect;
  for (const clip of clips) {
    left = Math.max(left, clip.left);
    top = Math.max(top, clip.top);
    right = Math.min(right, clip.right);
    bottom = Math.min(bottom, clip.bottom);
  }
  return right > left && bottom > top;
}

/**
 * Interactive popovers pass getActionElement to keep editing their fields from replacing the
 * captured source selection.
 */
export function observeSelectionActions({
  element,
  getActionElement,
  restoreAfterScroll = false,
  immediateMultiClick = false,
  onSelection,
  onDismiss,
}: {
  element: HTMLElement;
  getActionElement?: () => HTMLElement | null;
  restoreAfterScroll?: boolean;
  /**
   * Show double- and triple-click selections at once instead of waiting out the multi-click
   * interval. The action must then sit clear of the spot where a following click lands.
   */
  immediateMultiClick?: boolean;
  /** `release` is where a single-click mouse or pen drag let go; null for every other selection. */
  onSelection: (release: SelectionPoint | null) => void;
  onDismiss: (reason: "interaction" | "cancel") => void;
}) {
  const document = element.ownerDocument;
  const view = document.defaultView!;
  let pointerDown = false;
  let gestureActive = false;
  let dismissed = false;
  let restorable = false;
  let timer: number | null = null;
  let frame: number | null = null;
  let touch = false;
  let unsettled = false;

  const isActionTarget = (target: EventTarget | null) =>
    target !== null && (getActionElement?.()?.contains(target as Node) ?? false);

  const cancelPending = () => {
    if (timer !== null) view.clearTimeout(timer);
    if (frame !== null) view.cancelAnimationFrame(frame);
    timer = frame = null;
  };
  const cancel = () => {
    cancelPending();
    pointerDown = gestureActive = false;
    dismissed = true;
    restorable = false;
  };
  const dismiss = () => {
    cancel();
    onDismiss("cancel");
  };
  // A browser taking a touch over for native selection sends contextmenu and pointercancel, Android
  // Chrome before the first selectionchange, so neither ends a touch selection. A pan sends
  // pointercancel too, but it changes no selection and so shows nothing.
  const onPointerCancel = () => {
    if (touch && gestureActive) pointerDown = false;
    else dismiss();
  };
  const onContextMenu = () => {
    if (touch && gestureActive) return;
    cancel();
    onDismiss("interaction");
  };
  const schedule = (delay: number, point: SelectionPoint | null = null) => {
    restorable = true;
    cancelPending();
    timer = view.setTimeout(() => {
      timer = null;
      frame = view.requestAnimationFrame(() => {
        frame = null;
        onSelection(point);
      });
    }, delay);
  };
  // iOS ends neither a long press nor a handle drag with mouseup, and a handle drag not even with
  // pointerup, so a touch selection shows once it stops changing. One timer spans a burst of
  // selection changes and scrolls instead of restarting on each.
  const settle = () => {
    if (timer !== null) {
      unsettled = true;
      return;
    }
    cancelPending();
    restorable = true;
    unsettled = false;
    timer = view.setTimeout(() => {
      timer = null;
      if (unsettled) {
        settle();
        return;
      }
      frame = view.requestAnimationFrame(() => {
        frame = null;
        onSelection(null);
      });
    }, SELECTION_SETTLE_MS);
  };
  const onPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    if (isActionTarget(event.target)) {
      cancel();
      return;
    }
    cancelPending();
    pointerDown = event.button === 0;
    const inside = element.contains(event.target as Node);
    gestureActive = false;
    dismissed = true;
    restorable = false;
    if (inside) onDismiss("interaction");
    else if (getActionElement?.()) onDismiss("cancel");
  };
  const onSelectionStart = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    const target = event.target as Element | null;
    if (target?.closest("button, [role=button]")) return;
    gestureActive = event.button === 0 && !event.defaultPrevented;
    dismissed = !gestureActive;
    touch = event.pointerType === "touch";
  };
  const onPointerUp = (event: PointerEvent) => {
    // Preventing pointerdown (for example on a toolbar) can suppress mouseup.
    if (event.isPrimary && event.button === 0) pointerDown = false;
  };
  const onMouseUp = (event: MouseEvent) => {
    if (event.button !== 0) return;
    pointerDown = false;
    if (!gestureActive) return;
    gestureActive = false;
    if (event.detail >= 2) {
      schedule(immediateMultiClick ? 0 : SELECTION_MULTI_CLICK_INTERVAL_MS);
    } else {
      // Under a finger the actions would be hidden.
      schedule(0, touch ? null : { x: event.clientX, y: event.clientY });
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.currentTarget === document && event.composedPath().includes(element)) return;
    if (isActionTarget(event.target) && event.key !== "Escape") return;
    if (event.key === "Escape") {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (getActionElement?.()) {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    } else if (!pointerDown) {
      cancelPending();
      gestureActive = touch = false;
      dismissed = false;
    }
  };
  const onFocusIn = (event: FocusEvent) => {
    if (isActionTarget(event.target)) cancel();
    else if (!pointerDown && getActionElement?.()) dismiss();
  };
  const onScroll = () => {
    if (touch && gestureActive) {
      // No release follows a touch selection, so a scroll must not drop its pending show.
      if (timer !== null || frame !== null || (restoreAfterScroll && restorable)) settle();
    } else {
      cancelPending();
      // Autoscroll during a drag must not cancel that gesture's eventual release.
      if (!pointerDown) {
        if (restoreAfterScroll && !dismissed && restorable) schedule(SELECTION_SETTLE_MS);
        else dismissed = true;
      }
    }
    onDismiss("cancel");
  };
  // The on-screen keyboard closing under a touch selection resizes the window.
  const onResize = () => {
    if (touch && gestureActive) onScroll();
    else dismiss();
  };

  document.addEventListener("pointerdown", onPointerDown, true);
  element.addEventListener("pointerdown", onSelectionStart);
  view.addEventListener("pointerup", onPointerUp);
  view.addEventListener("mouseup", onMouseUp);
  view.addEventListener("pointercancel", onPointerCancel);
  element.addEventListener("keydown", onKeyDown);
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("focusin", onFocusIn);
  element.addEventListener("contextmenu", onContextMenu, true);
  element.addEventListener("scroll", onScroll, true);
  view.addEventListener("blur", dismiss);
  view.addEventListener("resize", onResize);

  return {
    get pending() {
      return timer !== null || frame !== null;
    },
    /** Whether a finger made the selection, so the native selection menu is on screen too. */
    get touch() {
      return touch;
    },
    cancel,
    selectionChanged() {
      if (isActionTarget(document.activeElement)) return;
      if (touch && gestureActive) {
        if (pointerDown) onDismiss("cancel");
        settle();
      } else if (pointerDown || gestureActive) {
        onDismiss("cancel");
      } else if (!dismissed && timer === null && frame === null) {
        schedule(0);
      }
    },
    dispose() {
      cancel();
      document.removeEventListener("pointerdown", onPointerDown, true);
      element.removeEventListener("pointerdown", onSelectionStart);
      view.removeEventListener("pointerup", onPointerUp);
      view.removeEventListener("mouseup", onMouseUp);
      view.removeEventListener("pointercancel", onPointerCancel);
      element.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      element.removeEventListener("contextmenu", onContextMenu, true);
      element.removeEventListener("scroll", onScroll, true);
      view.removeEventListener("blur", dismiss);
      view.removeEventListener("resize", onResize);
    },
  };
}
