// apps/web's ownerWindow and threadPopoutStore helpers. A thread pop-out is drawn by this page into
// another window, so there the globals `window` and `document` name the wrong one for focus and
// the clipboard. Code with a node at hand reads its `ownerDocument` instead.

const popoutWindows = new Set<Window>();

/** Tracks an open thread pop-out window until the returned function is called. */
export const registerPopoutWindow = (popout: Window): (() => void) => {
  popoutWindows.add(popout);
  return () => {
    popoutWindows.delete(popout);
  };
};

const focusedPopout = (): Window | undefined => {
  for (const popout of popoutWindows) {
    if (popout.document.hasFocus()) return popout;
  }
  return undefined;
};

/**
 * The clipboard of the window the user is working in. A document can write to the clipboard only
 * while it has focus, and a click in a pop-out leaves this page's document without it.
 */
export const focusedClipboard = (): Clipboard =>
  (focusedPopout()?.navigator ?? navigator).clipboard;

/** The focused element of the window the user is working in. */
export const focusedActiveElement = (): Element | null =>
  (focusedPopout()?.document ?? document).activeElement;
