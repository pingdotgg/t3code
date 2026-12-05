type VirtualKeyboard = EventTarget & {
  readonly boundingRect: Pick<DOMRectReadOnly, "height">;
  readonly overlaysContent: boolean;
};

type KeyboardWindow = Pick<
  Window,
  "innerHeight" | "visualViewport" | "addEventListener" | "removeEventListener"
> & {
  readonly navigator: Navigator & { readonly virtualKeyboard?: VirtualKeyboard };
};

const KEYBOARD_THRESHOLD = 150;
const KEYBOARD_AFTER_TAP_MS = 1000;

function viewportSnapshot(viewport: VisualViewport) {
  return {
    width: Math.round(viewport.width),
    height: Math.round(viewport.height),
    scale: viewport.scale,
  };
}

export function createSoftwareKeyboardStore(win: KeyboardWindow | undefined, isDesktop: boolean) {
  const listeners = new Set<() => void>();
  let viewportOpen = false;
  let keyboardClosedHeight: number | undefined;
  let lastTapAt = Number.NEGATIVE_INFINITY;
  const viewport = isDesktop ? undefined : win?.visualViewport;
  const keyboard = isDesktop ? undefined : win?.navigator.virtualKeyboard;
  let previous = viewport ? viewportSnapshot(viewport) : undefined;

  const getSnapshot = () => {
    // Chromium can expose the API while withholding geometry outside overlay mode.
    // Keep the browser's automatic viewport resizing instead of enabling overlays.
    if (keyboard && (keyboard.overlaysContent || keyboard.boundingRect.height > 0)) {
      return keyboard.boundingRect.height > 0;
    }
    return viewportOpen;
  };

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const onViewportResize = (event: Event) => {
    if (!viewport || !win) return;
    const current = viewportSnapshot(viewport);
    // Adapted from Ionic's keyboard assist, MIT, Copyright (c) 2015-present Drifty Co.
    // https://github.com/ionic-team/ionic-framework/blob/main/core/src/utils/keyboard/keyboard.ts
    const scaledHeightDifference = previous
      ? (previous.height - current.height) * current.scale
      : 0;
    const sameViewport = previous?.width === current.width && previous.scale === current.scale;
    const matchesLayout = Math.abs(current.height - win.innerHeight / current.scale) <= 1;
    if (!viewportOpen) {
      if (
        previous &&
        sameViewport &&
        scaledHeightDifference > KEYBOARD_THRESHOLD &&
        // `interactive-widget=resizes-content` makes Android resize both viewports, so
        // only a tap just before tells the keyboard opening from a window resize.
        (!matchesLayout || event.timeStamp - lastTapAt < KEYBOARD_AFTER_TAP_MS)
      ) {
        keyboardClosedHeight = previous.height;
        viewportOpen = true;
        lastTapAt = Number.NEGATIVE_INFINITY;
      }
    } else if (matchesLayout) {
      viewportOpen =
        sameViewport &&
        keyboardClosedHeight !== undefined &&
        (keyboardClosedHeight - current.height) * current.scale > KEYBOARD_THRESHOLD;
    }
    previous = current;
    notify();
  };

  const onPointerUp = (event: PointerEvent) => {
    lastTapAt = event.pointerType === "mouse" ? Number.NEGATIVE_INFINITY : event.timeStamp;
  };

  const subscribe = (listener: () => void) => {
    if (isDesktop || !win) return () => {};
    if (listeners.size === 0) {
      if (viewport) {
        keyboardClosedHeight = undefined;
        lastTapAt = Number.NEGATIVE_INFINITY;
        previous = viewportSnapshot(viewport);
        // A composer can mount after the keyboard has already opened.
        viewportOpen = win.innerHeight - previous.height * previous.scale > KEYBOARD_THRESHOLD;
        viewport.addEventListener("resize", onViewportResize);
        win.addEventListener("pointerup", onPointerUp, true);
      }
      keyboard?.addEventListener("geometrychange", notify);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        viewport?.removeEventListener("resize", onViewportResize);
        win.removeEventListener("pointerup", onPointerUp, true);
        keyboard?.removeEventListener("geometrychange", notify);
      }
    };
  };

  return { getSnapshot, subscribe };
}
