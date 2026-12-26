const FOCUSABLE =
  'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [contenteditable="true"], [tabindex]';

const usable = (element: HTMLElement) =>
  element.isConnected &&
  !element.closest("[hidden], [inert], [aria-hidden='true']") &&
  !element.matches(":disabled") &&
  element.getClientRects().length > 0;

/**
 * apps/web's workspaceFocus for an opened panel surface: its `[data-workspace-focus-default]`
 * control, else the first tabbable control in the visible tab panel. False while neither has
 * rendered yet.
 */
export function focusPanelDefault(panel: HTMLElement): boolean {
  const preferred = Array.from(
    panel.querySelectorAll<HTMLElement>('[data-workspace-focus-default], [contenteditable="true"]'),
  ).find(usable);
  const surface = panel.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])');
  const target =
    preferred ??
    (surface
      ? Array.from(surface.querySelectorAll<HTMLElement>(FOCUSABLE)).find(
          (element) => element.tabIndex >= 0 && usable(element),
        )
      : undefined);
  if (!target) return false;
  if (target.contains(document.activeElement)) return true;
  target.focus({ preventScroll: true });
  return true;
}

/** The controls in `root` that Tab reaches, in document order. */
export function tabbablesIn(root: HTMLElement): ReadonlyArray<HTMLElement> {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (element) => element.tabIndex >= 0 && usable(element),
  );
}
