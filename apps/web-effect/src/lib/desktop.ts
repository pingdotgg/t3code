import type { DesktopBridge } from "@t3tools/contracts";

declare global {
  interface Window {
    desktopBridge?: DesktopBridge;
  }
}

/** The Electron preload installs the bridge before app code runs, so reading it once is reliable. */
export const desktopBridge: DesktopBridge | undefined =
  typeof window === "undefined" ? undefined : window.desktopBridge;

export const isElectron = desktopBridge !== undefined;

/**
 * apps/web's custom frontend switch: a desktop that offers it, and whether this window runs a
 * custom frontend. A sync IPC read, so once: switching frontends always reloads the window.
 */
export const customFrontendSwitch: { readonly running: boolean } | null =
  desktopBridge?.chooseCustomFrontend !== undefined &&
  desktopBridge.restoreBundledFrontend !== undefined
    ? { running: desktopBridge.isCustomFrontend?.() === true }
    : null;
