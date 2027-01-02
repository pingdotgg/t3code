import { physicalShortcutLetter } from "@t3tools/shared/keybindings";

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
export const INTERACTIVE = [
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

/**
 * The first element matching `selector` outside a `hidden` subtree: recent threads stay mounted
 * hidden, and a menu or launcher left in one must not act for the thread on screen.
 */
export const queryOnScreen = (
  selector: string,
  document: Document | undefined = globalThis.document,
): Element | null => {
  for (const element of document?.querySelectorAll(selector) ?? []) {
    if (element.closest("[hidden]") === null) return element;
  }
  return null;
};

/** An open menu, popup or dialog on screen. */
export const openFloatingLayer = (document?: Document) => queryOnScreen(FLOATING_LAYER, document);

// The narrow right panel is a modal `dialog` sheet, which Escape closes.
const ESCAPE_LAYER = `${FLOATING_LAYER},dialog[data-sheet]:modal`;

/** An open layer Escape dismisses before it stops a turn, the narrow right panel included. */
export const openEscapeLayer = (document?: Document) => queryOnScreen(ESCAPE_LAYER, document);

/**
 * apps/web useDictationShortcut's openLayerOutside: an open menu or popup, a find bar holding
 * focus, or the thread find bar of the focused chat takes Escape before dictation does.
 */
export const escapeTakenBeforeDictation = (
  active: Element | null,
  document: Document | undefined = globalThis.document,
) => {
  if (openFloatingLayer(document) !== null) return true;
  if (active?.closest('[role="search"]')) return true;
  const pane = active?.closest("[data-side-chat-pane]") ?? null;
  for (const bar of document?.querySelectorAll("[data-thread-find-bar]") ?? []) {
    if (bar.closest("[hidden]") === null && bar.closest("[data-side-chat-pane]") === pane) {
      return true;
    }
  }
  return false;
};

const LAYER_BLOCKED_COMMANDS: ReadonlySet<string> = new Set([
  "chat.find",
  "rightPanel.close",
  "rightPanel.toggle",
  "rightPanel.toggleMaximized",
  "terminal.toggle",
  "diff.toggle",
  "threadPanel.toggle",
]);

const LAUNCHER_BLOCKING_LAYER = `${FLOATING_LAYER},[data-phone-sidebar-backdrop]`;

/** An open confirmation on screen: apps/web's `blockConfirmationShortcut` holds keys for it. */
export const openConfirmation = (document?: Document) =>
  queryOnScreen('[role="alertdialog"]:is([data-open],[data-ending-style])', document);

/**
 * apps/web's useChatShortcuts: these keys pass through while a menu or dialog is open, and
 * Reopen Closed Tab waits while a confirmation is open.
 */
export const isShortcutBlockedByOpenLayer = (command: string, document?: Document) =>
  (LAYER_BLOCKED_COMMANDS.has(command) && openFloatingLayer(document) !== null) ||
  // apps/web's RightPanelTabs: the "+" menu stays shut behind a layer or the open phone sidebar.
  (command === "rightPanel.new" && queryOnScreen(LAUNCHER_BLOCKING_LAYER, document) !== null) ||
  (command === "view.reopenClosed" && openConfirmation(document) !== null);

/** The part of a key press type-to-focus reads: the document listener's payload. */
export interface TypedKey {
  readonly key: string;
  readonly code: string;
  readonly shift: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly meta: boolean;
  readonly composing: boolean;
  readonly editable: boolean;
  readonly defaultPrevented: boolean;
  readonly modal: boolean;
}

/** apps/web's surfaceShortcutKey: non-Latin layouts fall back to the physical key. */
const shortcutKey = (press: TypedKey): string => {
  const typed = press.key.toLowerCase();
  return physicalShortcutLetter(typed, press.code) ?? typed;
};

/**
 * Whether a printable key pressed with `focused` focused goes into the prompt. A key press
 * targets the focused element, so the element and its ancestors are the press's path.
 */
export function shouldTypeToFocusComposer(press: TypedKey, focused: Element | null): boolean {
  if (press.defaultPrevented || press.composing || press.editable || press.modal) return false;
  if (press.meta || press.ctrl || press.alt) return false;
  if (!/^.$/u.test(press.key)) return false;
  if (focused !== null) {
    if (focused.closest('[data-v2-item-type="secret_request"]') !== null) return false;
    if (focused.closest(EDITABLE) !== null || focused.closest(INTERACTIVE) !== null) return false;
    // Keys typed into a focused browser preview stay with the page.
    if (focused.closest("[data-preview-tab]") !== null) return false;
  }
  // Tests run without a document.
  const document: Document | undefined = focused?.ownerDocument ?? globalThis.document;
  // Space and the arrow keys belong to a fullscreen video.
  if (document?.fullscreenElement) return false;
  if (openFloatingLayer(document) !== null) return false;
  // The right-panel launcher takes its own letters.
  const launcherKeys = queryOnScreen("[data-surface-launcher-keys]", document)
    ?.getAttribute("data-surface-launcher-keys")
    ?.toLowerCase();
  if (launcherKeys?.includes(shortcutKey(press))) return false;
  // A key named by a control's shortcut belongs to that control.
  const base = press.key === " " ? "Space" : press.key.toUpperCase();
  const named = press.shift ? `Shift+${base}` : base;
  for (let at = focused; at !== null; at = at.parentElement) {
    if (at.getAttribute("aria-keyshortcuts")?.split(/\s+/).includes(named)) return false;
  }
  return true;
}
