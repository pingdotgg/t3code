import { isElementOfAnyWindow, isHTMLElementOfAnyWindow } from "./ownerWindow";

export const FILE_PREVIEW_DIALOG_ID = "file-preview-dialog";
export const COMPOSER_FILE_PREVIEW_DIALOG_ID = "composer-file-preview-dialog";

/** `doc` is the window to ask about: each thread pop-out has its own focus. */
export function isPreviewFocused(doc: Document = document): boolean {
  // File dialogs are modal: keys pressed in a menu over them are not for the chat behind them either.
  // Looked up by id because this runs on key presses, where a selector would walk the whole thread.
  if (
    doc.getElementById(FILE_PREVIEW_DIALOG_ID) ||
    doc.getElementById(COMPOSER_FILE_PREVIEW_DIALOG_ID)
  ) {
    return true;
  }
  const activeElement = doc.activeElement;
  if (!isHTMLElementOfAnyWindow(activeElement)) return false;
  if (!activeElement.isConnected) return false;
  if (activeElement.tagName.toLowerCase() === "webview") return true;
  // Page overlays of a sheet-hosted browser render outside the panel, above its webview.
  if (activeElement.closest("[data-browser-surface-overlay]")) return true;
  // Side chats and terminals share the preview's right panel but are not the preview.
  return (
    activeElement.closest("[data-preview-panel-mode]") !== null &&
    activeElement.closest("[data-side-chat-pane], [data-terminal-owner]") === null
  );
}

/** Narrower than isPreviewFocused, whose panel also hosts PR, diff, files and other surfaces. */
export function isBrowserSurfaceFocused(doc: Document = document): boolean {
  const activeElement = doc.activeElement;
  if (!isHTMLElementOfAnyWindow(activeElement) || !activeElement.isConnected) return false;
  if (activeElement.tagName.toLowerCase() === "webview") return true;
  if (activeElement.closest("[data-browser-surface-overlay]")) return true;
  const panel = activeElement.closest("[data-preview-panel-mode]");
  return panel?.querySelector("[data-preview-view]") != null;
}

export function isPanelFindAvailable(doc: Document = document): boolean {
  if (isBrowserSurfaceFocused(doc)) return true;
  const activeElement = doc.activeElement;
  if (!isElementOfAnyWindow(activeElement) || !activeElement.isConnected) return false;
  const panel = activeElement.closest("[data-preview-panel-mode]");
  if (!panel) return false;
  return Array.from(panel.querySelectorAll("[data-panel-find-responder]")).some(
    (responder) => responder.getClientRects().length > 0,
  );
}
