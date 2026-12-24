import * as Effect from "effect/Effect";
import * as Electron from "electron";

export const windowFocused = Effect.callback<void>((resume) => {
  if (Electron.BrowserWindow.getFocusedWindow()) return resume(Effect.void);
  const onFocus = () => resume(Effect.void);
  Electron.app.once("browser-window-focus", onFocus);
  return Effect.sync(() => Electron.app.removeListener("browser-window-focus", onFocus));
});

/**
 * Wayland compositors silently drop a clipboard write from an app without the keyboard focus.
 * Chromium still believes it owns the clipboard, so T3 Code then pastes the dropped copy over
 * anything copied later in another app.
 */
export const clipboardWritable = Effect.gen(function* () {
  // Electron sets this to the backend it chose, so XWayland reads "x11" and does not wait.
  if (Electron.app.commandLine.getSwitchValue("ozone-platform") === "wayland") {
    yield* windowFocused;
  }
});
