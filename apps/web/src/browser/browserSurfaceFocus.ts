import { browserSurfaceElementId } from "./browserSurfaceStore";

const TABBABLE_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [contenteditable="true"], [tabindex]';

// Tab out of the guest returns focus to the window, so ChatView must not treat it as a window return.
let lastExitTarget: HTMLElement | null = null;

/** Returns the control Tab out of the page focused, at most once. */
export function takeBrowserSurfaceExitTarget() {
  const target = lastExitTarget;
  lastExitTarget = null;
  return target;
}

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
  const scope = slot?.closest('[role="dialog"]') ?? document.body;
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
      ? ((slot
          ? tabbables.find(
              (element) => slot.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING,
            )
          : undefined) ?? tabbables[0])
      : ((slot
          ? tabbables.findLast(
              (element) => slot.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING,
            )
          : undefined) ?? tabbables.at(-1));
  if (!target) {
    document.body.focus();
    return;
  }
  lastExitTarget = target;
  target.focus();
}
