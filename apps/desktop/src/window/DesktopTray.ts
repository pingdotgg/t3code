import * as Electron from "electron";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";

export interface DesktopTrayHandlers {
  readonly openMiniWindow: () => void;
  readonly showApp: () => void;
  readonly quit: () => void;
}

/** Where the always-on-top agents window opens: the bottom right of the main window's display. */
export function resolveMiniWindowBounds(
  workArea: Electron.Rectangle,
  size: { readonly width: number; readonly height: number },
  margin = 16,
): Electron.Rectangle {
  const width = Math.min(size.width, workArea.width);
  const height = Math.min(size.height, workArea.height);
  return {
    x: workArea.x + workArea.width - width - margin,
    y: workArea.y + workArea.height - height - margin,
    width,
    height,
  };
}

let tray: Electron.Tray | null = null;
let appIcon: Electron.NativeImage | null = null;

/** `null` puts the normal app icon back. */
export function setTrayImage(image: Electron.NativeImage | null): void {
  if (tray === null || tray.isDestroyed()) return;
  const next = image ?? appIcon;
  if (next !== null) tray.setImage(next);
}

/** Adds the tray icon once; later calls rebuild its menu so labels follow the language. */
export function configureTray(
  iconPath: string | undefined,
  platform: NodeJS.Platform,
  handlers: DesktopTrayHandlers,
): void {
  // Unit tests replace electron with a stub that has no Tray.
  if (typeof Electron.Tray !== "function") return;
  if (tray === null || tray.isDestroyed()) {
    if (iconPath === undefined) return;
    const icon = Electron.nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) return;
    // A tray is optional: a platform that refuses it must never stop the window from opening.
    const resized = icon.resize({ width: 16, height: 16 });
    try {
      tray = new Electron.Tray(resized);
    } catch {
      return;
    }
    appIcon = resized;
    tray.setToolTip("Biscuit Code");
    // macOS shows the menu on click; elsewhere the click is the shortcut to the window.
    if (platform !== "darwin") tray.on("click", handlers.openMiniWindow);
    Electron.app.once("before-quit", () => {
      tray?.destroy();
      tray = null;
      appIcon = null;
    });
  }
  tray.setContextMenu(
    Electron.Menu.buildFromTemplate([
      { label: m(msg("Agents mini window")), click: handlers.openMiniWindow },
      { label: m(msg("Show Biscuit Code")), click: handlers.showApp },
      { type: "separator" },
      { label: m(msg("Quit")), click: handlers.quit },
    ]),
  );
}
