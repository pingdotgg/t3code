/** `doc` is the window to ask about: each thread pop-out has its own focus. */
export function isPreviewFocused(doc: Document = document): boolean {
  const activeElement = doc.activeElement;
  if (!(activeElement instanceof HTMLElement)) return false;
  if (!activeElement.isConnected) return false;
  if (activeElement.tagName.toLowerCase() === "webview") return true;
  // Page overlays of a sheet-hosted browser render outside the panel, above its webview.
  if (activeElement.closest("[data-browser-surface-overlay]")) return true;
  // A side chat shares the preview's right panel but is a chat, not the preview.
  return (
    activeElement.closest("[data-preview-panel-mode]") !== null &&
    activeElement.closest("[data-side-chat-pane]") === null
  );
}

/** Focus is in a browser, not in another tab the side panel shell hosts (diff, files, pull requests). */
export function isBrowserFocused(doc: Document = document): boolean {
  if (!isPreviewFocused(doc)) return false;
  const kind = doc.activeElement?.closest<HTMLElement>("[data-right-panel-surface-kind]")?.dataset
    .rightPanelSurfaceKind;
  return kind === undefined || kind === "preview";
}

/** Narrower than isPreviewFocused, whose panel also hosts PR, diff, files and other surfaces. */
export function isBrowserSurfaceFocused(): boolean {
  const activeElement = document.activeElement;
  if (!(activeElement instanceof HTMLElement) || !activeElement.isConnected) return false;
  if (activeElement.tagName.toLowerCase() === "webview") return true;
  if (activeElement.closest("[data-browser-surface-overlay]")) return true;
  const panel = activeElement.closest("[data-preview-panel-mode]");
  return panel?.querySelector("[data-preview-view]") != null;
}

export function isPanelFindAvailable(): boolean {
  if (isBrowserSurfaceFocused()) return true;
  const panel = document.activeElement?.closest("[data-preview-panel-mode]");
  if (!panel) return false;
  return Array.from(panel.querySelectorAll("[data-panel-find-responder]")).some(
    (responder) => responder.getClientRects().length > 0,
  );
}
