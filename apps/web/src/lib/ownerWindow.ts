import { usePortalContainer } from "~/components/ui/portal-container";

/**
 * `instanceof Element` for an element of any window. A popped-out panel is drawn by this page into
 * another window, whose own `Element` makes the markup parsed there.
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
 * object in a pop-out and recreate it as an instance of the pop-out's class.
 */
export function isShadowRootOfAnyWindow(node: Node): node is ShadowRoot {
  return node.nodeType === Node.DOCUMENT_FRAGMENT_NODE && "host" in node;
}

/** The window that draws the caller: a popped-out panel's own, otherwise the page's. */
export function useOwnerWindow(): Window {
  return usePortalContainer()?.ownerDocument.defaultView ?? window;
}
