import type * as Electron from "electron";

import {
  activateWindowsForegroundWithApi,
  loadWindowsForegroundApi,
  nativeWindowHandle,
  type WindowsForegroundApi,
} from "../electron/WindowsForeground.ts";

const WM_MOUSEACTIVATE = 0x21;

/**
 * Hands the keyboard between the user's app and Tandem's windows on Windows, where only the window in
 * front has it. On a Mac the user's app stays in front while they type to Tandem.
 */
export class TandemKeyboard {
  private api: WindowsForegroundApi | undefined;
  private readonly own = new Set<bigint>();
  /** The window that was in front before one of Tandem's. */
  private users: bigint | undefined;

  constructor() {
    void loadWindowsForegroundApi().then(
      (api) => (this.api = api),
      () => {},
    );
  }

  /** For a window that takes the keyboard when it is clicked. */
  watch(window: Electron.BrowserWindow) {
    const handle = nativeWindowHandle(window.getNativeWindowHandle());
    this.own.add(handle);
    window.once("closed", () => this.own.delete(handle));
    // Sent before the click brings the window to the front.
    window.hookWindowMessage(WM_MOUSEACTIVATE, () => this.remember());
  }

  remember() {
    const front = this.api?.getForegroundWindow();
    if (front && !this.own.has(front)) this.users = front;
  }

  take(window: Electron.BrowserWindow) {
    if (this.api === undefined) return;
    activateWindowsForegroundWithApi(window.getNativeWindowHandle(), this.api);
  }

  giveBack() {
    // Windows leaves nothing in front when the window next in line is one that can't be.
    if (this.users) this.api?.setForegroundWindow(this.users);
  }

  /** Whether the keyboard is still where `giveBack` put it. */
  get isBack() {
    return this.users !== undefined && this.api?.getForegroundWindow() === this.users;
  }
}
