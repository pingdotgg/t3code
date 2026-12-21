import { usePortalContainer } from "~/components/ui/portal-container";

/**
 * `instanceof Element` for an element of any window. A popped-out panel is drawn by this page into
 * another window, whose own `Element` makes the markup parsed there.
 */
export function isElementOfAnyWindow(target: EventTarget | null): target is Element {
  return target !== null && "nodeType" in target && target.nodeType === Node.ELEMENT_NODE;
}

/** The window that draws the caller: a popped-out panel's own, otherwise the page's. */
export function useOwnerWindow(): Window {
  return usePortalContainer()?.ownerDocument.defaultView ?? window;
}
