import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Electron from "electron";

import { isWaylandSession } from "../snapShot/snapShot.ts";

export const windowFocused = Effect.callback<void>((resume) => {
  if (Electron.BrowserWindow.getFocusedWindow()) return resume(Effect.void);
  const onFocus = () => resume(Effect.void);
  Electron.app.once("browser-window-focus", onFocus);
  return Effect.sync(() => Electron.app.removeListener("browser-window-focus", onFocus));
});

/**
 * Wayland compositors silently drop a clipboard write from an app without the keyboard focus.
 * Chromium still believes it owns the clipboard, so T3 Code then pastes the dropped copy over
 * anything copied later in another app. This checks the session, not Electron's backend, because
 * wlroots compositors also drop unfocused writes from XWayland.
 */
export const clipboardWritable = Effect.gen(function* () {
  if (isWaylandSession(yield* HostProcess.Platform, yield* HostProcess.Environment)) {
    yield* windowFocused;
  }
});
