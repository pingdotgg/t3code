// Every hosted webview lives in one fixed layer after the app, outside the panel and any sheet,
// so sequential focus enters a page at its slot instead, and leaves it from there.

const TABBABLE_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [contenteditable="true"], [tabindex]';

function pageWebview(runtimeTabId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    `webview[data-preview-tab="${CSS.escape(runtimeTabId)}"]`,
  );
}

/** Focuses the next or previous tab stop around `anchor` in document order, wrapping. */
function focusStopBeside(anchor: Element, direction: "next" | "previous") {
  const stops = Array.from(document.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
    (element) =>
      element !== anchor &&
      element.tabIndex >= 0 &&
      !element.hasAttribute("data-browser-page-guard") &&
      !element.closest("[inert]") &&
      element.checkVisibility({ visibilityProperty: true }),
  );
  const after = stops.findIndex(
    (element) => anchor.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
  const following = after === -1 ? stops.length : after;
  stops.at(direction === "next" ? following % stops.length : following - 1)?.focus();
}

/** Focuses the tab's page when its slot takes focus. */
export function focusBrowserPage(runtimeTabId: string): void {
  pageWebview(runtimeTabId)?.focus();
}

/**
 * A guard beside the webview took focus. From the page (no related target), focus moves on
 * from the page's slot; from the app's own tab order, it moves past the page.
 */
export function handleBrowserPageGuardFocus(
  runtimeTabId: string,
  direction: "next" | "previous",
  relatedTarget: EventTarget | null,
): void {
  const slot = Array.from(
    document.querySelectorAll(`[data-browser-surface-slot="${CSS.escape(runtimeTabId)}"]`),
  ).find((element) => element instanceof HTMLElement && element.tabIndex >= 0);
  const fromPage = relatedTarget === null;
  const anchor = (fromPage ? slot : undefined) ?? pageWebview(runtimeTabId);
  if (!anchor) return;
  // The app's own order reaches the guard before the page going forward, and the one after it going back.
  focusStopBeside(anchor, fromPage ? direction : direction === "previous" ? "next" : "previous");
}
