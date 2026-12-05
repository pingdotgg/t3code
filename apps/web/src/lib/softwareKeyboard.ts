type VirtualKeyboard = EventTarget & {
  readonly boundingRect: Pick<DOMRectReadOnly, "height">;
  readonly overlaysContent: boolean;
};

type KeyboardWindow = Pick<
  Window,
  "innerHeight" | "innerWidth" | "matchMedia" | "visualViewport"
> & {
  readonly document: Pick<Document, "activeElement">;
  readonly navigator: Navigator & { readonly virtualKeyboard?: VirtualKeyboard };
};

const KEYBOARD_THRESHOLD = 150;

function viewportSnapshot(viewport: VisualViewport) {
  return {
    width: Math.round(viewport.width),
    height: Math.round(viewport.height),
    scale: viewport.scale,
  };
}

function layoutSnapshot(win: KeyboardWindow) {
  return { width: win.innerWidth, height: win.innerHeight };
}

// A resized layout viewport is also what a resized window looks like, so it counts as a
// keyboard only where one is expected: touch is the primary input and the user is typing.
function expectsSoftwareKeyboard(win: KeyboardWindow) {
  return (
    win.matchMedia("(pointer: coarse)").matches &&
    win.document.activeElement?.matches(
      'input, textarea, [contenteditable]:not([contenteditable="false"])',
    ) === true
  );
}

export function createSoftwareKeyboardStore(win: KeyboardWindow | undefined, isDesktop: boolean) {
  const listeners = new Set<() => void>();
  let viewportOpen = false;
  const viewport = isDesktop ? undefined : win?.visualViewport;
  const keyboard = isDesktop ? undefined : win?.navigator.virtualKeyboard;
  let previous = viewport ? viewportSnapshot(viewport) : undefined;
  let previousLayout = win ? layoutSnapshot(win) : undefined;
  let layoutHeightBeforeKeyboard: number | undefined;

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
    const layout = layoutSnapshot(win);
    if (Math.abs(current.height - layout.height / current.scale) <= 1) {
      // `interactive-widget=resizes-content` makes Android shrink the layout viewport with
      // the visual one, so the two matching does not by itself mean the keyboard is closed.
      const from = layoutHeightBeforeKeyboard ?? previousLayout?.height ?? layout.height;
      if (previousLayout?.width !== layout.width || from - layout.height <= KEYBOARD_THRESHOLD) {
        layoutHeightBeforeKeyboard = undefined;
      } else if (layoutHeightBeforeKeyboard === undefined && expectsSoftwareKeyboard(win)) {
        layoutHeightBeforeKeyboard = from;
      }
      viewportOpen = layoutHeightBeforeKeyboard !== undefined;
    } else if (
      !viewportOpen &&
      previous?.width === current.width &&
      scaledHeightDifference > KEYBOARD_THRESHOLD
    ) {
      viewportOpen = true;
    }
    previous = current;
    previousLayout = layout;
    notify();
  };

  const subscribe = (listener: () => void) => {
    if (isDesktop || !win) return () => {};
    if (listeners.size === 0) {
      if (viewport) {
        previous = viewportSnapshot(viewport);
        previousLayout = layoutSnapshot(win);
        layoutHeightBeforeKeyboard = undefined;
        // A composer can mount after the keyboard has already opened.
        viewportOpen = win.innerHeight - previous.height * previous.scale > KEYBOARD_THRESHOLD;
        viewport.addEventListener("resize", onViewportResize);
      }
      keyboard?.addEventListener("geometrychange", notify);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        viewport?.removeEventListener("resize", onViewportResize);
        keyboard?.removeEventListener("geometrychange", notify);
      }
    };
  };

  return { getSnapshot, subscribe };
}
