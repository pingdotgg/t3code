/** 1 follows Tab, -1 follows Shift+Tab. */
type TabDirection = 1 | -1;

const HOST_SELECTOR = "[data-electron-browser-host]";
const GUARD_SELECTOR = "[data-browser-surface-guard]";
const SURFACE_SELECTOR = "[data-preview-viewport]";

let entering = false;
// The app never sees a guest's keys, and a guest gives focus back with no `relatedTarget`. So focus
// that reaches a guard came from the app only if the app saw the Tab that moved it.
let tabbingFromApp = false;

function isTabStop(node: Node): boolean {
  return (
    node instanceof HTMLElement &&
    node.tabIndex >= 0 &&
    !node.matches(":disabled") &&
    node.closest(`[inert], ${HOST_SELECTOR}`) === null &&
    node.checkVisibility({ visibilityProperty: true })
  );
}

/** The app's own tab stop next to an element, wrapping at the ends of the document. */
function adjacentTabStop(from: Element, direction: TabDirection): HTMLElement | null {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, (node) =>
    isTabStop(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
  );
  walker.currentNode = from;
  let stop = direction === 1 ? walker.nextNode() : walker.previousNode();
  if (stop === null) {
    walker.currentNode = document.body;
    if (direction === 1) stop = walker.nextNode();
    else for (let last = walker.lastChild(); last; last = walker.lastChild()) stop = last;
  }
  return stop instanceof HTMLElement ? stop : null;
}

/**
 * Tab from the control beside a slot enters its page. Focus moves to the guard at the page's edge
 * and the key's default action then steps inside, so Chromium picks the page's first or last stop.
 */
function enterOnTab(slot: Element, surface: HTMLElement, event: KeyboardEvent): void {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  tabbingFromApp = !document.activeElement?.closest(SURFACE_SELECTOR);
  const guards = surface.querySelectorAll<HTMLElement>(`:scope > ${GUARD_SELECTOR}`);
  const guard = guards[event.shiftKey ? guards.length - 1 : 0];
  if (!guard || guard.tabIndex < 0) return;
  let neighbor = adjacentTabStop(slot, event.shiftKey ? 1 : -1);
  // A sheet's focus trap wraps from its closing guard to its first control.
  const sheet = slot.closest('[data-slot="sheet-popup"]');
  if (sheet && neighbor?.hasAttribute("data-base-ui-focus-guard")) {
    neighbor = adjacentTabStop(sheet, 1);
  }
  if (neighbor === null || neighbor !== document.activeElement) return;
  entering = true;
  guard.focus({ preventScroll: true });
  entering = false;
  tabbingFromApp = false;
}

/** Puts a page in the tab order at its slot while the slot is presented. */
export function connectBrowserSurfaceFocus(slot: Element, surface: HTMLElement): () => void {
  const onKeydown = (event: KeyboardEvent) => enterOnTab(slot, surface, event);
  const endTab = ({ target }: FocusEvent) => {
    if (target instanceof Element && !target.matches(GUARD_SELECTOR)) tabbingFromApp = false;
  };
  window.addEventListener("keydown", onKeydown);
  window.addEventListener("focus", endTab, true);
  return () => {
    window.removeEventListener("keydown", onKeydown);
    window.removeEventListener("focus", endTab, true);
  };
}

/**
 * An invisible tab stop at one edge of a page, where focus crosses between it and its slot.
 * Focus that reaches it goes back to the app, as if the page sat inside `slot()`.
 */
export function makeBrowserSurfaceGuard(edge: TabDirection, slot: () => Element | null) {
  const guard = document.createElement("span");
  guard.setAttribute("aria-hidden", "true");
  guard.tabIndex = -1;
  guard.className = "pointer-events-none fixed top-0 left-0 size-px opacity-0";
  guard.dataset.browserSurfaceGuard = "";
  guard.addEventListener("focus", () => {
    if (entering) return;
    if (tabbingFromApp) {
      // The page's turn is at its slot, so pass over the host.
      const host = guard.closest(HOST_SELECTOR);
      if (host) adjacentTabStop(host, edge === 1 ? -1 : 1)?.focus();
      return;
    }
    const target = slot();
    if (target) adjacentTabStop(target, edge)?.focus();
  });
  // The guest takes focus a frame late; focus recovery would read that as lost focus.
  guard.addEventListener("focusout", (event) => event.stopPropagation());
  return guard;
}
