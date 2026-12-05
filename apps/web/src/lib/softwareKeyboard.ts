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
const EDITABLE_SELECTOR = 'input, textarea, [contenteditable]:not([contenteditable="false"])';

function isEditable(target: EventTarget | null) {
  return (
    target !== null &&
    "closest" in target &&
    typeof target.closest === "function" &&
    target.closest(EDITABLE_SELECTOR) !== null
  );
}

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
  let editableTouched = false;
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

  const onViewportResize = () => {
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
        // `interactive-widget=resizes-content` makes Android resize both viewports,
        // so only a touch on an editable field tells the keyboard from a window resize.
        (!matchesLayout || editableTouched)
      ) {
        keyboardClosedHeight = previous.height;
        viewportOpen = true;
        editableTouched = false;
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

  const onPointerDown = (event: PointerEvent) => {
    editableTouched = event.pointerType !== "mouse" && isEditable(event.target);
  };
  // A key press means a hardware keyboard is in use, so no software keyboard is coming.
  const onKeyDown = () => {
    editableTouched = false;
  };

  const subscribe = (listener: () => void) => {
    if (isDesktop || !win) return () => {};
    if (listeners.size === 0) {
      if (viewport) {
        keyboardClosedHeight = undefined;
        editableTouched = false;
        previous = viewportSnapshot(viewport);
        // A composer can mount after the keyboard has already opened.
        viewportOpen = win.innerHeight - previous.height * previous.scale > KEYBOARD_THRESHOLD;
        viewport.addEventListener("resize", onViewportResize);
        win.addEventListener("pointerdown", onPointerDown, true);
        win.addEventListener("keydown", onKeyDown, true);
      }
      keyboard?.addEventListener("geometrychange", notify);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        viewport?.removeEventListener("resize", onViewportResize);
        win.removeEventListener("pointerdown", onPointerDown, true);
        win.removeEventListener("keydown", onKeyDown, true);
        keyboard?.removeEventListener("geometrychange", notify);
      }
    };
  };

  return { getSnapshot, subscribe };
}
