import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";

const threadWindows = new Map<number, Electron.BrowserWindow>();

export function isPluginThreadWindowContent(webContentsId: number): boolean {
  const window = threadWindows.get(webContentsId);
  return window !== undefined && !window.isDestroyed();
}

export function isPluginThreadWindowSender(event: {
  readonly sender: { readonly id: number };
  readonly senderFrame?: unknown;
}): boolean {
  const window = threadWindows.get(event.sender.id);
  return (
    window !== undefined &&
    !window.isDestroyed() &&
    window.webContents.mainFrame === event.senderFrame
  );
}

export function threadPopoutUrl(applicationUrl: string, ref: ScopedThreadRef): string {
  const url = new URL(applicationUrl);
  url.hash = `/${encodeURIComponent(ref.environmentId)}/${encodeURIComponent(ref.threadId)}`;
  return url.href;
}

export function registerPluginThreadWindow(window: Electron.BrowserWindow) {
  const id = window.webContents.id;
  threadWindows.set(id, window);
  window.once("closed", () => threadWindows.delete(id));
}

export function closePluginThreadWindows(): void {
  for (const window of threadWindows.values()) {
    if (!window.isDestroyed()) window.destroy();
  }
  threadWindows.clear();
}

export function keepPluginWindowInTray(
  window: Electron.BrowserWindow,
  iconPath: string,
  displayName: string,
  iconWidth: number,
  reopen: () => void,
  quit: () => void,
): boolean {
  let tray: Electron.Tray | undefined;
  try {
    const icon = Electron.nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) return false;
    tray = new Electron.Tray(icon.resize({ width: iconWidth }));
    tray.setToolTip(displayName);
    tray.setContextMenu(
      Electron.Menu.buildFromTemplate([
        { label: m(msg("Open {app}", { app: displayName })), click: reopen },
        { type: "separator" },
        { label: m(msg("Quit {app}", { app: displayName })), click: quit },
      ]),
    );
    tray.on("click", reopen);
    const dispose = () => {
      window.removeListener("show", dispose);
      window.removeListener("closed", dispose);
      tray?.destroy();
    };
    window.once("show", dispose);
    window.once("closed", dispose);
    window.hide();
    return true;
  } catch {
    tray?.destroy();
    return false;
  }
}
