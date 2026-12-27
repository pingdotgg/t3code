import { isMacPlatform } from "@t3tools/shared/keybindings";

import { isElectron } from "./desktop.ts";

// macOS has no overlay API; its traffic lights sit in a 52px strip.
const MACOS_TITLEBAR_HEIGHT = 52;

// Chromium's window controls overlay, which TypeScript's DOM types omit.
interface NavigatorWithOverlay extends Navigator {
  readonly windowControlsOverlay?: {
    readonly visible: boolean;
    getTitlebarAreaRect(): DOMRect;
  };
}

/** apps/web windowControlsOverlayHeight: Windows' and Linux's caption strip over the page, or 0. */
export const windowControlsOverlayHeight = () => {
  if (typeof navigator === "undefined") return 0;
  const host: NavigatorWithOverlay = navigator;
  const overlay = host.windowControlsOverlay;
  return overlay?.visible ? overlay.getTitlebarAreaRect().height : 0;
};

/** apps/web useNativeTitlebarHeight: the native window controls' strip over the page. */
export const nativeTitlebarHeight = () => {
  if (isElectron && isMacPlatform(navigator.platform)) return MACOS_TITLEBAR_HEIGHT;
  const host: NavigatorWithOverlay = navigator;
  const overlay = host.windowControlsOverlay;
  return overlay?.visible ? overlay.getTitlebarAreaRect().bottom : 0;
};

/**
 * apps/web AppRouteModal's top insets: Settings and Usage clear the native window controls once
 * they float (from sm), where their 1.5rem and 2.5rem insets are shorter than that strip.
 */
export const appModalTitlebarInsets = () => {
  const height = nativeTitlebarHeight();
  return `--app-modal-sm-top:max(1.5rem, ${height}px);--app-modal-lg-top:max(2.5rem, ${height}px)`;
};
