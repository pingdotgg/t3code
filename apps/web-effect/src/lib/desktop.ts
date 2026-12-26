import type { DesktopBridge } from "@t3tools/contracts/ipc";
import * as Context from "effect/Context";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import * as UiAtom from "effect/ui/UiAtom";

declare global {
  interface Window {
    desktopBridge?: DesktopBridge;
  }
}

/** The Electron preload installs the bridge before app code runs, so reading it once is reliable. */
export const desktopBridge: DesktopBridge | undefined =
  typeof window === "undefined" ? undefined : window.desktopBridge;

export const isElectron = desktopBridge !== undefined;

/** The window's bridge for Effect code, so a test can stand in for the desktop; none in a browser. */
export class DesktopBridgeRef extends Context.Reference<DesktopBridge | undefined>(
  "@t3tools/web-effect/lib/DesktopBridge",
  { defaultValue: () => desktopBridge },
) {}

/** Whether this window is the desktop app, for views; a Play's registry seeds its own value. */
export const desktopWindowAtom = Atom.make(desktopBridge !== undefined).pipe(Atom.keepAlive);

export const DesktopWindow = UiAtom.share(desktopWindowAtom, {
  name: "DesktopWindow",
  schema: Schema.Boolean,
});

/**
 * apps/web's canCopyFiles: a desktop bridge that puts a file itself on the clipboard, for views;
 * a Play seeds it from the bridge it gives `DesktopBridgeRef`.
 */
export const desktopCopyFileAtom = Atom.make(typeof desktopBridge?.copyFile === "function").pipe(
  Atom.keepAlive,
);

export const DesktopCopyFile = UiAtom.share(desktopCopyFileAtom, {
  name: "DesktopCopyFile",
  schema: Schema.Boolean,
});

/**
 * apps/web's custom frontend switch: a desktop that offers it, and whether this window runs a
 * custom frontend. A sync IPC read, so once: switching frontends always reloads the window.
 */
export const customFrontendSwitch: { readonly running: boolean } | null =
  desktopBridge?.chooseCustomFrontend !== undefined &&
  desktopBridge.restoreBundledFrontend !== undefined
    ? { running: desktopBridge.isCustomFrontend?.() === true }
    : null;
