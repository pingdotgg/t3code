import { createContext, use } from "react";

/**
 * The window that shows this part of the app. A thread pop-out is drawn by this page into another
 * window, so there the globals `window` and `document` name the wrong one for sizes, selection,
 * focus and listeners.
 */
export const OwnerWindowContext = createContext<Window | null>(null);

export const useOwnerWindow = (): Window => use(OwnerWindowContext) ?? window;

/** The document an event happened in: a thread pop-out's, or this page's. */
export function eventDocument(event: Event): Document {
  const { target } = event;
  if (target === null) return document;
  if ("ownerDocument" in target) return (target as Node).ownerDocument ?? (target as Document);
  return "document" in target ? (target as Window).document : document;
}

/**
 * `instanceof Element` for an element of either window. Markup parsed from HTML in a thread
 * pop-out, such as a highlighted code block, is made by the pop-out's window.
 */
export function isElementOfAnyWindow(target: EventTarget | null): target is Element {
  return target !== null && "nodeType" in target && target.nodeType === Node.ELEMENT_NODE;
}

/** `instanceof HTMLElement` for an element owned by either the main window or a pop-out window. */
export function isHtmlElementOfAnyWindow(target: EventTarget | null): target is HTMLElement {
  if (!isElementOfAnyWindow(target)) return false;
  // React portals create elements in the main window and adopt them into pop-outs, so either constructor matches.
  if (target instanceof HTMLElement) return true;
  const htmlElementCtor = target.ownerDocument.defaultView?.HTMLElement;
  return htmlElementCtor !== undefined && target instanceof htmlElementCtor;
}
