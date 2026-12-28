import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
import { eventDocument, isElementOfAnyWindow } from "~/lib/ownerWindow";
import { splitTransferredFiles } from "./workspaceFileDrop";

export const TYPE_TO_FOCUS_EDITABLE_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
].join(",");
const TYPE_TO_FOCUS_INTERACTIVE_SELECTOR = [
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
export const TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR = [
  '[role="dialog"][aria-modal="true"]',
  '[data-slot="alert-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="command-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="media-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="sheet-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="sidebar"][data-mobile="true"]:is([data-open],[data-ending-style])',
  '[data-slot="menu-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="select-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="popover-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="combobox-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="autocomplete-popup"]:is([data-open],[data-ending-style])',
  '[data-context-menu="true"]',
].join(",");

/** Thread find leaves Escape to a focused terminal or preview and to an open model picker. */
export const threadFindTakesEscape = (context: {
  terminalFocus: boolean;
  previewFocus: boolean;
  modelPickerOpen: boolean;
}) => !context.terminalFocus && !context.previewFocus && !context.modelPickerOpen;

/** Layers that dismiss on Escape before it reaches window-level shortcuts. */
export const ESCAPE_LAYER_SELECTOR = `${TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR},[data-composer-stash-drawer="true"],[data-mcp-app-fullscreen]`;

export function eventPathContainsSelector(event: Event, selector: string): boolean {
  const path = event.composedPath();
  if (path.length === 0) {
    return isElementOfAnyWindow(event.target) && event.target.closest(selector) !== null;
  }
  let lastElement: Element | null = null;
  for (const target of path) {
    if (!isElementOfAnyWindow(target)) continue;
    if (target.matches(selector)) return true;
    lastElement = target;
  }
  // Real browser paths end at the root element (`parentElement === null`); truncated mocks fall back to `closest`.
  return lastElement !== null && lastElement.parentElement !== null
    ? lastElement.closest(selector) !== null
    : false;
}

const SECRET_REQUEST_SELECTOR = '[data-v2-item-type="secret_request"]';
const SURFACE_LAUNCHER_KEYS_ATTRIBUTE = "data-surface-launcher-keys";
const PENDING_USER_INPUT_OPTIONS_ATTRIBUTE = "data-pending-user-input-options";

// The right-panel launcher registers its own window capture listener when it
// mounts. When the panel opens after page load that listener runs after ours,
// so we must leave its letters alone or the composer takes them first.
function isSurfaceLauncherKey(event: KeyboardEvent): boolean {
  const launcherKeys = eventDocument(event)
    .querySelector(`[${SURFACE_LAUNCHER_KEYS_ATTRIBUTE}]`)
    ?.getAttribute(SURFACE_LAUNCHER_KEYS_ATTRIBUTE)
    ?.toLowerCase();
  const key = surfaceShortcutKey(event);
  return key !== null && (launcherKeys?.includes(key) ?? false);
}

// ComposerPendingUserInputPanel listens on document bubble for 1-9 option
// shortcuts, so leave active option digits alone instead of typing into the composer.
function isPendingUserInputOptionKey(event: KeyboardEvent): boolean {
  if (!/^[1-9]$/.test(event.key)) return false;
  const rawCount = eventDocument(event)
    .querySelector(`[${PENDING_USER_INPUT_OPTIONS_ATTRIBUTE}]`)
    ?.getAttribute(PENDING_USER_INPUT_OPTIONS_ATTRIBUTE);
  if (!rawCount) return false;
  const optionCount = Number.parseInt(rawCount, 10);
  return Number.isInteger(optionCount) && Number.parseInt(event.key, 10) <= optionCount;
}

function isKeyClaimedInPath(event: KeyboardEvent): boolean {
  const base = event.key === " " ? "Space" : (surfaceShortcutKey(event) ?? event.key).toUpperCase();
  const key = event.shiftKey ? `Shift+${base}` : base;
  return event
    .composedPath()
    .some(
      (target) =>
        isElementOfAnyWindow(target) &&
        (target.getAttribute("aria-keyshortcuts")?.split(/\s+/).includes(key) ?? false),
    );
}

const COMPOSER_AREA_SELECTOR = '[data-workspace-area="composer"]';
const COMPOSER_FOOTER_SELECTOR = '[data-chat-composer-footer="true"]';

function eventTargetElement(event: Event): Element | null {
  for (const target of event.composedPath()) {
    if (isElementOfAnyWindow(target)) return target;
  }
  return isElementOfAnyWindow(event.target) ? event.target : null;
}

// Clicking empty space in the composer footer focuses the composer wrapper, while Chromium snaps
// the selection to an adjacent footer button's label and targets paste there instead.
function isUnfocusedComposerFooterPaste(event: ClipboardEvent): boolean {
  if (!event.isTrusted) return false;
  const active = eventDocument(event).activeElement;
  if (!isElementOfAnyWindow(active) || !active.matches(COMPOSER_AREA_SELECTOR)) return false;
  const footer = eventTargetElement(event)?.closest(COMPOSER_FOOTER_SELECTOR) ?? null;
  return footer !== null && active.contains(footer);
}

function shouldRedirectEventToComposer(event: Event, allowInteractiveTarget: boolean): boolean {
  if (event.defaultPrevented) return false;
  if (eventPathContainsSelector(event, TYPE_TO_FOCUS_EDITABLE_SELECTOR)) return false;
  // Never persist or send secret-request typing through the composer.
  if (eventPathContainsSelector(event, SECRET_REQUEST_SELECTOR)) return false;
  if (
    !allowInteractiveTarget &&
    eventPathContainsSelector(event, TYPE_TO_FOCUS_INTERACTIVE_SELECTOR)
  ) {
    return false;
  }
  const doc = eventDocument(event);
  if (doc.fullscreenElement) return false;
  if (doc.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR)) return false;
  if (doc.querySelector('[data-chat-column-maximized-away="true"]')) return false;
  return true;
}

export function shouldRedirectInputToComposer(event: Event): boolean {
  return shouldRedirectEventToComposer(event, false);
}

export function shouldTypeToFocusComposer(event: KeyboardEvent): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (!/^.$/u.test(event.key)) return false;
  if (!shouldRedirectInputToComposer(event)) return false;
  if (isSurfaceLauncherKey(event)) return false;
  if (isPendingUserInputOptionKey(event)) return false;
  if (isKeyClaimedInPath(event)) return false;

  return true;
}

export function wslImagePasteReader(data: DataTransfer, trusted: boolean) {
  const read = window.desktopBridge?.takeWslImagePaste;
  return read &&
    trusted &&
    data.files.length === 0 &&
    data.types.every((type) => type === "text/plain") &&
    data.getData("text/plain") === ""
    ? read
    : undefined;
}

export function shouldPasteToFocusComposer(event: ClipboardEvent): boolean {
  const clipboardData = event.clipboardData;
  if (!clipboardData) return false;
  if (!shouldRedirectEventToComposer(event, isUnfocusedComposerFooterPaste(event))) return false;
  if (
    clipboardData.getData("text/plain").length > 0 ||
    wslImagePasteReader(clipboardData, event.isTrusted)
  )
    return true;
  const { files, folders, unreadyImages } = splitTransferredFiles(clipboardData);
  return files.length > 0 || folders.length > 0 || unreadyImages > 0;
}
