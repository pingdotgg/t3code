// apps/web's ownerWindow and threadPopoutStore helpers. A thread pop-out is drawn by this page into
// another window, so there the globals `window` and `document` name the wrong one for focus and
// the clipboard. Code with a node at hand reads its `ownerDocument` instead.

/** Each open thread pop-out window, with its thread's `threadKey`. */
const popoutWindows = new Map<Window, string>();

/** Tracks a thread's open pop-out window until the returned function is called. */
export const registerPopoutWindow = (popout: Window, threadKey: string): (() => void) => {
  popoutWindows.set(popout, threadKey);
  return () => {
    popoutWindows.delete(popout);
  };
};

const focusedPopout = (): Window | undefined => {
  for (const popout of popoutWindows.keys()) {
    if (popout.document.hasFocus()) return popout;
  }
  return undefined;
};

/** Whether the user is looking at the thread in its own window. */
export const isPopoutFocused = (threadKey: string): boolean => {
  const popout = focusedPopout();
  return popout !== undefined && popoutWindows.get(popout) === threadKey;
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

/** The selection of the window the user is working in, such as text picked in a pop-out. */
export const focusedSelection = (): Selection | null =>
  (focusedPopout()?.document ?? document).getSelection();

/** An element from this window or a popped-out one, where `instanceof Element` reads false. */
export function isElementOfAnyWindow(target: EventTarget | null): target is Element {
  return target !== null && "nodeType" in target && target.nodeType === Node.ELEMENT_NODE;
}
