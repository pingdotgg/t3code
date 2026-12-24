import type { DesktopTheme } from "@t3tools/contracts/ipc";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { desktopBridge, isElectron } from "../../lib/desktop.ts";
import { APP_SHORTCUT_COMMANDS } from "../../lib/keybindings.ts";
import { type CoreThemeState, resolveCoreTheme } from "../../domain/settings/CoreThemes.ts";
import { AppMessage } from "./appSchema.ts";

/** The macOS desktop app, whose traffic lights sit inside the page's top bar. */
export const isMacDesktop =
  isElectron && typeof navigator !== "undefined" && isMacPlatform(navigator.platform);

/**
 * A menu action as App's message. Keybinding commands arrive here too: a focused preview page
 * forwards the app's shortcuts as menu actions, since its keys never reach this document.
 */
export const desktopMenuMessage = (action: string): AppMessage =>
  APP_SHORTCUT_COMMANDS.has(action)
    ? AppMessage.PressedShortcut({ command: action })
    : action === "workspace.focusNext" || action === "workspace.focusPrevious"
      ? AppMessage.PressedWorkspaceFocusKey({ backward: action === "workspace.focusPrevious" })
      : // A focused browser tab forwards Cmd+Shift+C; the tab in front copies its page.
        action === "thread.copyReference"
        ? AppMessage.RequestedCopyPanelReference()
        : AppMessage.ReceivedMenuAction({ action });

/**
 * The OS languages for the "system" UI language. The packaged desktop ships one Chromium
 * locale, which pins `navigator.languages` to en-US; the bridge reads the real list.
 */
export const systemUiLanguages = (): ReadonlyArray<string> => {
  const system = desktopBridge?.getPreferredSystemLanguages() ?? [];
  if (system.length > 0) return system;
  return typeof navigator === "undefined" ? [] : navigator.languages;
};

/** `systemUiLanguages` now and after each browser `languagechange`, as apps/web re-reads it. */
export const systemUiLanguageChanges: Stream.Stream<ReadonlyArray<string>> = Stream.callback(
  (queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        Queue.offerUnsafe(queue, systemUiLanguages());
        if (typeof window === "undefined") return null;
        const onChange = () => Queue.offerUnsafe(queue, systemUiLanguages());
        window.addEventListener("languagechange", onChange);
        return onChange;
      }),
      (onChange) =>
        Effect.sync(() => onChange && window.removeEventListener("languagechange", onChange)),
    ),
);

/**
 * The native appearance for menus, dialogs and the title bar: the theme's own appearance
 * when it has only one, otherwise the user's choice ("system" follows the OS).
 */
export const desktopThemeOf = (state: CoreThemeState): DesktopTheme => {
  const dark = resolveCoreTheme(state, true).appearance;
  const light = resolveCoreTheme(state, false).appearance;
  return dark !== light && state.appearanceMode === "system" ? "system" : dark;
};

interface WindowControlsOverlay extends EventTarget {
  readonly visible: boolean;
}

/**
 * apps/web's window chrome classes on `<html>`: `electron` (drag regions), `electron-windows`
 * (the resize inset) and `wco` while Windows and Linux draw caption buttons over the page.
 * Applied while it runs; it removes its classes and listener when it stops.
 */
export const windowChrome: Stream.Stream<never> = Stream.callback(() =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const root = document.documentElement;
      const classes = ["electron"];
      if (desktopBridge?.getClientPlatform() === "win32") classes.push("electron-windows");
      root.classList.add(...classes);
      const overlay = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay })
        .windowControlsOverlay;
      const sync = () => root.classList.toggle("wco", overlay?.visible === true);
      sync();
      overlay?.addEventListener("geometrychange", sync);
      return () => {
        overlay?.removeEventListener("geometrychange", sync);
        root.classList.remove(...classes, "wco");
      };
    }),
    (release) => Effect.sync(release),
  ),
);

/**
 * Clears the macOS traffic lights while windowed; fullscreen hides them. A fullscreen window
 * also gets `data-window-fullscreen`, which switches its drag regions off.
 */
export function applyTrafficLightInset(fullscreen: boolean): void {
  if (!isMacDesktop) return;
  document.documentElement.toggleAttribute("data-window-fullscreen", fullscreen);
  const style = document.documentElement.style;
  if (fullscreen) style.removeProperty("--workspace-controls-left");
  else style.setProperty("--workspace-controls-left", "var(--desktop-window-controls-inset, 90px)");
}
