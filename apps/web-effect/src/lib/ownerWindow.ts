// apps/web's ownerWindow and threadPopoutStore helpers. A thread pop-out is drawn by this page into
// another window, so there the globals `window` and `document` name the wrong one for focus and
// the clipboard. Code with a node at hand reads its `ownerDocument` instead.

/** Each open thread pop-out window, with its thread's `threadKey`. */
const popoutWindows = new Map<Window, string>();
const popoutListeners = new Set<() => void>();

/** Tracks a thread's open pop-out window until the returned function is called. */
export const registerPopoutWindow = (popout: Window, threadKey: string): (() => void) => {
  popoutWindows.set(popout, threadKey);
  for (const listener of popoutListeners) listener();
  return () => {
    popoutWindows.delete(popout);
    for (const listener of popoutListeners) listener();
  };
};

/** The open pop-out window of the thread with this `threadKey`, if it has one. */
export const popoutWindowOf = (threadKey: string): Window | undefined => {
  for (const [popout, key] of popoutWindows) if (key === threadKey) return popout;
  return undefined;
};

/** The open pop-out windows now. */
export const openPopoutWindows = (): ReadonlyArray<Window> => [...popoutWindows.keys()];

/** Calls `listener` whenever a pop-out window opens or closes, until the returned function is called. */
export const onPopoutWindowsChange = (listener: () => void): (() => void) => {
  popoutListeners.add(listener);
  return () => {
    popoutListeners.delete(listener);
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

/**
 * A `ResizeObserver` from `node`'s own window. One the main window makes reports a pop-out's
 * resize only when the main window next draws, which an idle one never does.
 */
export const observeOwnResize = (node: Node, callback: ResizeObserverCallback): ResizeObserver =>
  new (node.ownerDocument?.defaultView ?? window).ResizeObserver(callback);

/** An element from this window or a popped-out one, where `instanceof Element` reads false. */
export function isElementOfAnyWindow(target: EventTarget | null): target is Element {
  return target !== null && "nodeType" in target && target.nodeType === Node.ELEMENT_NODE;
}

/** `instanceof HTMLElement` for an element of either window; SVG and MathML elements are not. */
export function isHTMLElementOfAnyWindow(target: EventTarget | null): target is HTMLElement {
  return isElementOfAnyWindow(target) && target.namespaceURI === "http://www.w3.org/1999/xhtml";
}

/**
 * `instanceof ShadowRoot` for a root in either window. Chromium can collect a root's JavaScript
 * object in a thread pop-out and recreate it as an instance of the pop-out's class.
 */
export function isShadowRootOfAnyWindow(node: Node): node is ShadowRoot {
  return node.nodeType === Node.DOCUMENT_FRAGMENT_NODE && "host" in node;
}
