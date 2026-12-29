import { createContext, use } from "react";

/**
 * The window that shows this part of the app. A thread pop-out is drawn by this page into another
 * window, so there the globals `window` and `document` name the wrong one for sizes, selection,
 * focus and listeners.
 */
export const OwnerWindowContext = createContext<Window | null>(null);

export const useOwnerWindow = (): Window => use(OwnerWindowContext) ?? window;

/** Whether the user has this window in front of them. */
export const isWindowWatched = (view: Window) =>
  view.document.visibilityState === "visible" && view.document.hasFocus();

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
