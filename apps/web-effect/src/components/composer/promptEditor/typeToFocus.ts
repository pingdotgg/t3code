// apps/web's composerFocusRedirect: a printable key pressed with nothing editable or interactive
// focused, and no popup open, goes into the prompt.

const EDITABLE = [
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
].join(",");
const INTERACTIVE = [
  "button",
  "a[href]",
  "summary",
  "audio[controls]",
  "video[controls]",
  '[role="application"]',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="tab"]',
].join(",");
// Closed popups can stay mounted; match only open or closing layers.
export const FLOATING_LAYER = [
  '[role="dialog"][aria-modal="true"]',
  ...[
    "alert-dialog-popup",
    "command-dialog-popup",
    "dialog-popup",
    "sheet-popup",
    "menu-popup",
    "select-popup",
    "popover-popup",
    "combobox-popup",
    "autocomplete-popup",
  ].map((slot) => `[data-slot="${slot}"]:is([data-open],[data-ending-style])`),
  '[data-context-menu="true"]',
].join(",");
const LAYER_BLOCKED_COMMANDS: ReadonlySet<string> = new Set([
  "rightPanel.close",
  "rightPanel.toggle",
  "terminal.toggle",
]);

/** apps/web's useChatShortcuts: these keys pass through while a menu or dialog is open. */
export const isShortcutBlockedByOpenLayer = (command: string) =>
  LAYER_BLOCKED_COMMANDS.has(command) && document.querySelector(FLOATING_LAYER) !== null;

const pathMatches = (event: Event, selector: string) =>
  event
    .composedPath()
    .some((target) => target instanceof Element && target.closest(selector) !== null);

/** apps/web's surfaceShortcutKey: non-Latin layouts fall back to the physical key. */
const shortcutKey = (event: KeyboardEvent): string | null => {
  if (event.getModifierState("AltGraph") && !/^[a-z0-9]$/i.test(event.key)) return null;
  const typed = event.key.toLowerCase();
  const physical =
    /^[\p{L}\p{M}]+$/u.test(typed) && !/\p{Script=Latin}/u.test(typed)
      ? event.code.match(/^Key([A-Z])$/)?.[1]?.toLowerCase()
      : undefined;
  return physical ?? typed;
};

export function shouldTypeToFocusComposer(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.key.length !== 1) return false;
  if (pathMatches(event, '[data-v2-item-type="secret_request"]')) return false;
  if (pathMatches(event, EDITABLE) || pathMatches(event, INTERACTIVE)) return false;
  if (document.querySelector(FLOATING_LAYER)) return false;
  // The right-panel launcher takes its own letters.
  const launcherKeys = document
    .querySelector("[data-surface-launcher-keys]")
    ?.getAttribute("data-surface-launcher-keys")
    ?.toLowerCase();
  const key = shortcutKey(event);
  if (key !== null && launcherKeys?.includes(key)) return false;
  // A key named by a control's shortcut belongs to that control.
  if (
    !event.shiftKey &&
    event
      .composedPath()
      .some(
        (target) =>
          target instanceof Element &&
          (target
            .getAttribute("aria-keyshortcuts")
            ?.split(/\s+/)
            .includes(event.key.toUpperCase()) ??
            false),
      )
  ) {
    return false;
  }
  return true;
}
