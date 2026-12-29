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
const INTERACTIVE_NON_BUTTON_SELECTORS = [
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
];
const TYPE_TO_FOCUS_INTERACTIVE_SELECTOR = ["button", ...INTERACTIVE_NON_BUTTON_SELECTORS].join(
  ",",
);
// Letters typed on a `data-type-to-composer` button start the draft; Space, Enter, paste and dictation don't.
const TYPING_INTERACTIVE_SELECTOR = [
  "button:not([data-type-to-composer])",
  ...INTERACTIVE_NON_BUTTON_SELECTORS,
].join(",");
// Closed popups can stay mounted; match only open or closing layers.
const OPEN_MODAL_DIALOG_SELECTOR = [
  '[role="dialog"][aria-modal="true"]',
  '[data-slot="alert-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="command-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="media-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="sidebar"][data-mobile="true"]:is([data-open],[data-ending-style])',
].join(",");
const OPEN_SHEET_SELECTOR = '[data-slot="sheet-popup"]:is([data-open],[data-ending-style])';

export const TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR = [
  OPEN_MODAL_DIALOG_SELECTOR,
  OPEN_SHEET_SELECTOR,
  '[data-slot="menu-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="select-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="popover-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="combobox-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="autocomplete-popup"]:is([data-open],[data-ending-style])',
  '[data-context-menu="true"]',
].join(",");

/** Whether a modal covers a chat's composer. The right panel's sheet can hold a side chat, so it covers only the main chat. */
export function isComposerBehindModal(doc: Document, chat: { readonly embedded: boolean }) {
  return (
    doc.querySelector(OPEN_MODAL_DIALOG_SELECTOR) !== null ||
    (!chat.embedded && doc.querySelector(OPEN_SHEET_SELECTOR) !== null)
  );
}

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

// Chromium targets a paste at the selection, and a click on empty space can leave that in a nearby
// button that does not have focus.
function isPasteIntoUnfocusedControl(event: Event): boolean {
  if (event.type !== "paste" || !event.isTrusted) return false;
  let focused = eventDocument(event).activeElement;
  while (focused) {
    if (focused.closest(TYPE_TO_FOCUS_INTERACTIVE_SELECTOR)) return false;
    focused = focused.shadowRoot?.activeElement ?? null;
  }
  return true;
}

export function shouldRedirectInputToComposer(
  event: Event,
  interactiveSelector = TYPE_TO_FOCUS_INTERACTIVE_SELECTOR,
): boolean {
  if (event.defaultPrevented) return false;
  if (eventPathContainsSelector(event, TYPE_TO_FOCUS_EDITABLE_SELECTOR)) return false;
  // Never persist or send secret-request typing through the composer.
  if (eventPathContainsSelector(event, SECRET_REQUEST_SELECTOR)) return false;
  if (
    eventPathContainsSelector(event, interactiveSelector) &&
    !isPasteIntoUnfocusedControl(event)
  ) {
    return false;
  }
  const doc = eventDocument(event);
  if (doc.fullscreenElement) return false;
  if (doc.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR)) return false;
  if (doc.querySelector('[data-chat-column-maximized-away="true"]')) return false;
  return true;
}

export function shouldTypeToFocusComposer(event: KeyboardEvent): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (!/^.$/u.test(event.key)) return false;
  const interactiveSelector =
    event.key === " " ? TYPE_TO_FOCUS_INTERACTIVE_SELECTOR : TYPING_INTERACTIVE_SELECTOR;
  if (!shouldRedirectInputToComposer(event, interactiveSelector)) return false;
  if (isSurfaceLauncherKey(event)) return false;
  if (isPendingUserInputOptionKey(event)) return false;
  if (isKeyClaimedInPath(event)) return false;

  return true;
}

// For a focused `data-type-to-composer` hint whose owning composer the caller has found. The
// document-wide checks above would block it in a right-panel sheet or maximized panel, so only
// layers that do not contain the hint (and so are not where the user is typing) count here.
export function shouldTypeFromComposerHint(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (!/^.$/u.test(event.key) || event.key === " ") return false;
  const target = event.target;
  if (!isElementOfAnyWindow(target)) return false;
  const doc = eventDocument(event);
  if (doc.fullscreenElement && !doc.fullscreenElement.contains(target)) return false;
  const layers = doc.querySelectorAll(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR);
  if ([...layers].some((layer) => !layer.contains(target))) return false;
  if (isSurfaceLauncherKey(event)) return false;
  return !isKeyClaimedInPath(event);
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
  if (!shouldRedirectInputToComposer(event)) return false;
  if (
    clipboardData.getData("text/plain").length > 0 ||
    wslImagePasteReader(clipboardData, event.isTrusted)
  )
    return true;
  const { files, folders, unreadyImages } = splitTransferredFiles(clipboardData);
  return files.length > 0 || folders.length > 0 || unreadyImages > 0;
}
