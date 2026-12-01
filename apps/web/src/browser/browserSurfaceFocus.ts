import { browserSurfaceElementId } from "./browserSurfaceStore";

const TABBABLE_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [contenteditable="true"], [tabindex]';

// The webview draws in a fixed layer at the end of #root, so Tab order would follow that layer
// rather than the panel. The slot stands in for the page in the Tab order and hands focus across.
export function focusBrowserSurfacePage(tabId: string) {
  document.getElementById(browserSurfaceElementId(tabId))?.querySelector("webview")?.focus();
}

/** Moves focus from the page to the control before or after the slot that shows it. */
export function focusBrowserSurfaceNeighbor(tabId: string, direction: "forward" | "backward") {
  const slot = document.querySelector<HTMLElement>(
    `[data-browser-surface-slot="${CSS.escape(tabId)}"][tabindex="0"]`,
  );
  if (!slot) return;
  const scope = slot.closest('[role="dialog"]') ?? document.body;
  const tabbables = Array.from(scope.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
    (element) =>
      element !== slot &&
      element.tabIndex >= 0 &&
      !element.hasAttribute("data-base-ui-focus-guard") &&
      element.closest("[data-electron-browser-host], [inert]") === null &&
      element.checkVisibility({ visibilityProperty: true }),
  );
  const target =
    direction === "forward"
      ? (tabbables.find(
          (element) => slot.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING,
        ) ?? tabbables[0])
      : (tabbables.findLast(
          (element) => slot.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING,
        ) ?? tabbables.at(-1));
  target?.focus();
}
