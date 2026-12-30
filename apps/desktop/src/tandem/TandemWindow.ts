import type { Rect } from "@t3tools/client-runtime/tandem-card-placement";
import * as Electron from "electron";
import { getLocale } from "gt-i18n";

import { escapeHtml, renderHtml } from "../DesktopHtml.ts";
import { TANDEM_WINDOW_CHANNEL } from "../ipc/channels.ts";
import { showWindowsCaptureOverlay } from "../snapShot/WindowsCaptureFeedback.ts";
import template from "./tandemWindow.html?raw";
import type {
  TandemView,
  TandemWindowMessage,
  TandemWindowUpdate,
} from "./TandemWindowMessages.ts";

export type CreateTandemWindow = (
  options: Electron.BrowserWindowConstructorOptions,
) => Electron.BrowserWindow;

/** One borderless, see-through window over everything else, drawing one of Tandem's views. */
export class TandemWindow {
  readonly window: Electron.BrowserWindow;
  private waiting: TandemWindowUpdate[] | undefined = [];
  private readonly onGone: () => void;
  private gone = false;
  private readonly listener: (event: Electron.IpcMainEvent, message: TandemWindowMessage) => void;

  constructor(
    create: CreateTandemWindow,
    preload: string,
    view: TandemView,
    /** Whether a click gives it the keyboard; the others leave the user's app in front. */
    takesKeyboard: boolean,
    onMessage: (message: TandemWindowMessage) => void,
    /** Something other than `destroy` closed it, as Alt+F4 does, or its page crashed. */
    onGone: () => void,
  ) {
    this.onGone = onGone;
    const window = create({
      title: "Tandem",
      show: false,
      frame: false,
      thickFrame: false,
      roundedCorners: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: takesKeyboard,
      webPreferences: {
        preload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        // The cards window reports a card once a frame with it was drawn.
        backgroundThrottling: false,
      },
    });
    this.window = window;
    window.setAlwaysOnTop(true, "screen-saver");
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    this.listener = (event, message) => {
      if (window.isDestroyed() || event.sender !== window.webContents) return;
      if (event.senderFrame === window.webContents.mainFrame) onMessage(message);
    };
    Electron.ipcMain.on(TANDEM_WINDOW_CHANNEL, this.listener);
    window.once("close", () => this.leave());
    window.once("closed", () => {
      Electron.ipcMain.removeListener(TANDEM_WINDOW_CHANNEL, this.listener);
      this.leave();
    });
    window.webContents.once("render-process-gone", () => {
      this.leave();
      this.destroy();
    });
    window.webContents.once("did-finish-load", () => {
      const waiting = this.waiting ?? [];
      this.waiting = undefined;
      for (const update of waiting) this.send(update);
    });
    const html = renderHtml(template, { locale: escapeHtml(getLocale()), view });
    // Rejects only when the window is destroyed first.
    void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
  }

  private leave() {
    if (this.gone) return;
    this.gone = true;
    this.onGone();
  }

  get hasKeyboard() {
    return !this.window.isDestroyed() && this.window.isFocused();
  }

  send(update: TandemWindowUpdate) {
    if (this.waiting !== undefined) this.waiting.push(update);
    else if (!this.window.isDestroyed())
      this.window.webContents.send(TANDEM_WINDOW_CHANNEL, update);
  }

  /** In DIPs. */
  move(rect: Rect) {
    const bounds = {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
    this.window.setBounds(bounds);
    // Windows sizes a window for the display it leaves, so one with another scale needs it twice.
    const now = this.window.getBounds();
    if (now.width !== bounds.width || now.height !== bounds.height) this.window.setBounds(bounds);
  }

  /** Leaves the user's app in front. */
  show() {
    if (!this.window.isVisible()) showWindowsCaptureOverlay(this.window);
  }

  hide() {
    if (this.window.isVisible()) this.window.hide();
  }

  destroy() {
    this.gone = true;
    if (!this.window.isDestroyed()) this.window.destroy();
  }
}
