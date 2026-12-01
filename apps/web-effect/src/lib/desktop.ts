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
