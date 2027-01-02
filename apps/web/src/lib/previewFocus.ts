export const FILE_PREVIEW_DIALOG_ID = "file-preview-dialog";

function isConnectedHtmlElement(node: Element | null): node is HTMLElement {
  return node !== null && node.nodeType === 1 && node.isConnected;
}

export function isPreviewFocused(doc: Document = document): boolean {
  // The file dialog is modal: keys pressed in a menu over it are not for the chat behind it either.
  // Looked up by id because this runs on key presses, where a selector would walk the whole thread.
  if (doc.getElementById(FILE_PREVIEW_DIALOG_ID)) return true;
  const activeElement = doc.activeElement;
  if (!isConnectedHtmlElement(activeElement)) return false;
  if (activeElement.tagName.toLowerCase() === "webview") return true;
  if (
    activeElement.hasAttribute("data-popout-browser-canvas") ||
    activeElement.hasAttribute("data-popout-browser-input")
  ) {
    return true;
  }
  // Page overlays of a sheet-hosted browser render outside the panel, above its webview.
  if (activeElement.closest("[data-browser-surface-overlay]")) return true;
  // A side chat shares the preview's right panel but is a chat, not the preview.
  return (
    activeElement.closest("[data-preview-panel-mode]") !== null &&
    activeElement.closest("[data-side-chat-pane]") === null
  );
}

/** Narrower than isPreviewFocused, whose panel also hosts PR, diff, files and other surfaces. */
export function isBrowserSurfaceFocused(doc: Document = document): boolean {
  const activeElement = doc.activeElement;
  if (!isConnectedHtmlElement(activeElement)) return false;
  if (activeElement.tagName.toLowerCase() === "webview") return true;
  if (
    activeElement.hasAttribute("data-popout-browser-canvas") ||
    activeElement.hasAttribute("data-popout-browser-input")
  ) {
    return true;
  }
  if (activeElement.closest("[data-browser-surface-overlay]")) return true;
  const panel = activeElement.closest("[data-preview-panel-mode]");
  return panel?.querySelector("[data-preview-view]") != null;
}

export function isPanelFindAvailable(doc: Document = document): boolean {
  if (isBrowserSurfaceFocused(doc)) return true;
  const panel = doc.activeElement?.closest("[data-preview-panel-mode]");
  if (!panel) return false;
  return Array.from(panel.querySelectorAll("[data-panel-find-responder]")).some(
    (responder) => responder.getClientRects().length > 0,
  );
}
