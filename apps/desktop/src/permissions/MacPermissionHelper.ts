// oxlint-disable effecttsgo/global-timers -- Poll TCC only while the native permission helper is open.
import * as Electron from "electron";
import { getLocale, msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import { MAC_PERMISSION_HELPER_CHANNEL } from "../ipc/channels.ts";

import {
  macSettingsSupportsAppDrop,
  settingsHelperBounds,
  watchMacSettingsWindow,
  type SettingsWindow,
} from "./MacSettingsWindow.ts";

import { MAC_PERMISSION_SETUP_TITLES, type MacPermission } from "./MacPermission.ts";
import { escapeHtml, renderHtml } from "../DesktopHtml.ts";
import helperTemplate from "./macPermissionHelper.html?raw";

export interface MacPermissionHelperOptions {
  readonly systemVersion?: string;
  readonly kernelRelease?: string;
}

const permissionGranted = (permission: MacPermission) => {
  if (permission === "screen-recording")
    return Electron.systemPreferences.getMediaAccessStatus("screen") === "granted";
  if (permission === "accessibility")
    return Electron.systemPreferences.isTrustedAccessibilityClient(false);
  return false;
};

function macAppBundlePath(executable: string): string | undefined {
  return /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(executable)?.[1];
}

function currentMacSystemVersion(): string | undefined {
  return typeof process.getSystemVersion === "function" ? process.getSystemVersion() : undefined;
}

export function helperHtml(
  permission: MacPermission,
  icon: string,
  options?: { readonly supportsDrag?: boolean },
) {
  const supportsDrag = options?.supportsDrag ?? true;
  const title = escapeHtml(m(MAC_PERMISSION_SETUP_TITLES[permission]));
  return renderHtml(helperTemplate, {
    locale: escapeHtml(getLocale()),
    title,
    icon: escapeHtml(icon),
    close: escapeHtml(m(msg("Close permission helper"))),
    heading: escapeHtml(
      m(
        supportsDrag
          ? msg("↑ Drag T3 Code into the list above")
          : msg("Click + and choose T3 Code"),
      ),
    ),
    draggable: supportsDrag ? "true" : "false",
    label: escapeHtml(
      m(
        supportsDrag
          ? msg("Drag T3 Code to System Settings, or click to reveal in Finder")
          : msg("Reveal T3 Code in Finder"),
      ),
    ),
    action: supportsDrag ? "" : escapeHtml(m(msg("Show in Finder"))),
  });
}

export class MacPermissionHelper {
  private generation = 0;
  private window: Electron.BrowserWindow | undefined;
  private readonly options: MacPermissionHelperOptions;

  constructor(options: MacPermissionHelperOptions = {}) {
    this.options = options;
  }

  close() {
    this.generation++;
    this.window?.destroy();
    this.window = undefined;
  }

  async show(
    permission: MacPermission,
    preload: string,
    owner: Electron.BrowserWindow | null,
    iconPaths: readonly string[],
    isGranted: () => boolean | Promise<boolean> = () => permissionGranted(permission),
  ) {
    this.close();
    const generation = this.generation;
    if (await isGranted()) return;
    if (generation !== this.generation) return;
    const bundle = macAppBundlePath(Electron.app.getPath("exe"));
    if (!bundle) return;
    if (owner?.isDestroyed()) return;
    const supportsDrag = macSettingsSupportsAppDrop(
      this.options.systemVersion ?? currentMacSystemVersion(),
      this.options.kernelRelease,
    );
    // Finder can return generic icons for mounted artifacts; use the packaging PNG.
    const appIcon = iconPaths
      .map((iconPath) => Electron.nativeImage.createFromPath(iconPath))
      .find((image) => !image.isEmpty());
    if (!appIcon) throw new Error("The packaged T3 Code icon is missing.");
    const icon = appIcon.resize({ width: 64, height: 64 });
    const window = new Electron.BrowserWindow({
      width: 560,
      height: 140,
      show: false,
      frame: false,
      transparent: true,
      roundedCorners: false,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      title: m(MAC_PERMISSION_SETUP_TITLES[permission]),
      webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    this.window = window;
    const finish = () => {
      window.close();
      if (owner && !owner.isDestroyed()) {
        owner.show();
        owner.focus();
      }
    };
    let checking = false;
    const check = async () => {
      if (checking || window.isDestroyed()) return;
      checking = true;
      try {
        if ((await isGranted()) && !window.isDestroyed()) finish();
      } catch {
      } finally {
        checking = false;
      }
    };
    const onMessage = (event: Electron.IpcMainEvent, action: unknown) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
        return;
      if (action === "drag") {
        if (!supportsDrag) return;
        try {
          window.webContents.startDrag({ file: bundle, icon });
        } catch {
          Electron.shell.showItemInFolder(bundle);
        }
      } else if (action === "finder") {
        Electron.shell.showItemInFolder(bundle);
      } else if (action === "close") {
        finish();
      }
    };
    let settingsWindow: SettingsWindow = null;
    let foundSettings = false;
    let trackingAvailable = true;
    const syncPosition = () => {
      if (window.isDestroyed()) return;
      if (!trackingAvailable) {
        window.hide();
        return;
      }
      if (!settingsWindow && foundSettings) {
        finish();
        return;
      }
      if (!settingsWindow || (!settingsWindow.frontmost && !window.isFocused())) {
        window.hide();
        return;
      }
      const workArea = Electron.screen.getDisplayMatching({
        x: Math.round(settingsWindow.x),
        y: Math.round(settingsWindow.y),
        width: Math.max(1, Math.round(settingsWindow.width)),
        height: Math.max(1, Math.round(settingsWindow.height)),
      }).workArea;
      const bounds = settingsHelperBounds(settingsWindow, {
        placement: supportsDrag ? "inside-bottom" : "outside",
        workArea,
      });
      const current = window.getBounds();
      if (
        current.x !== bounds.x ||
        current.y !== bounds.y ||
        current.width !== bounds.width ||
        current.height !== bounds.height
      ) {
        window.setBounds(bounds, false);
      }
      if (!window.isVisible()) window.showInactive();
    };
    let stopTracking = () => {};
    window.on("blur", syncPosition);
    const onOwnerClosed = () => window.destroy();
    Electron.ipcMain.on(MAC_PERMISSION_HELPER_CHANNEL, onMessage);
    Electron.screen.on("display-metrics-changed", syncPosition);
    const timer = setInterval(check, 1_000);
    owner?.once("closed", onOwnerClosed);
    window.once("closed", () => {
      clearInterval(timer);
      stopTracking();
      Electron.ipcMain.removeListener(MAC_PERMISSION_HELPER_CHANNEL, onMessage);
      Electron.screen.removeListener("display-metrics-changed", syncPosition);
      owner?.removeListener("closed", onOwnerClosed);
      if (this.window === window) this.window = undefined;
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    try {
      await window.loadURL(
        `data:text/html;charset=utf-8,${encodeURIComponent(helperHtml(permission, icon.toDataURL(), { supportsDrag }))}`,
      );
      if (!window.isDestroyed()) {
        stopTracking = watchMacSettingsWindow(
          (current) => {
            trackingAvailable = true;
            settingsWindow = current;
            if (current) foundSettings = true;
            syncPosition();
          },
          () => {
            trackingAvailable = false;
            syncPosition();
          },
        );
      }
    } catch (error) {
      if (!window.isDestroyed()) window.destroy();
      throw error;
    }
  }
}
