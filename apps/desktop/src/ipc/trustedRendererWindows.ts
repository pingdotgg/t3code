import type * as Electron from "electron";

/**
 * Windows other than the main one whose top frame runs this app's own renderer with its preload:
 * the dedicated Studio window. IPC trusts their top frame like the main window's. A window here
 * must never load anything but the app's origin (its `will-navigate` guard enforces that).
 */
const trusted = new Set<Electron.BrowserWindow>();

export function trustRendererWindow(window: Electron.BrowserWindow): () => void {
  trusted.add(window);
  return () => {
    trusted.delete(window);
  };
}

export function isTrustedRendererFrame(event: {
  readonly sender: { readonly id: number };
  readonly senderFrame?: unknown;
}): boolean {
  for (const window of trusted) {
    if (
      !window.isDestroyed() &&
      window.webContents.id === event.sender.id &&
      window.webContents.mainFrame === event.senderFrame
    )
      return true;
  }
  return false;
}
