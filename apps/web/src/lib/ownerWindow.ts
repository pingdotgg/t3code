import { createContext, use } from "react";

/**
 * The window that shows this part of the app. A thread pop-out is drawn by this page into another
 * window, so there the globals `window` and `document` name the wrong one for sizes, selection,
 * focus and listeners.
 */
export const OwnerWindowContext = createContext<Window | null>(null);

export const useOwnerWindow = (): Window => use(OwnerWindowContext) ?? window;

/**
 * `instanceof Element` for an element of either window. Markup parsed from HTML in a thread
 * pop-out, such as a highlighted code block, is made by the pop-out's window.
 */
export function isElementOfAnyWindow(target: EventTarget | null): target is Element {
  return target !== null && "nodeType" in target && target.nodeType === Node.ELEMENT_NODE;
}
