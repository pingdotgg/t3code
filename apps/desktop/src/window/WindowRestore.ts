import type * as Electron from "electron";

import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import {
  displayMatching,
  normalBoundsOnWindowDisplay,
  readDisplayBoundsOrEmpty,
  windowFitsWithinDisplay,
  type DisplayBounds,
} from "./PopoutWindows.ts";

type WindowState = {
  readonly bounds: DesktopAppSettings.DesktopWindowBounds;
  readonly isMaximized: boolean;
};

function restoredOnAnotherDisplay(
  previousBounds: DisplayBounds,
  currentBounds: DisplayBounds,
  displays: readonly DisplayBounds[],
): boolean {
  const previousDisplay = displayMatching(previousBounds, displays);
  return (
    previousDisplay !== undefined &&
    windowFitsWithinDisplay(previousBounds, previousDisplay) &&
    displayMatching(currentBounds, displays) !== previousDisplay
  );
}

// Remembers the last state seen while the window was not minimized.
export function makeWindowStateReader(
  window: Electron.BrowserWindow,
  initialState: WindowState | null,
): () => WindowState | null {
  let lastState = initialState;
  return () => {
    if (window.isDestroyed()) {
      return null;
    }
    // Minimized windows report stale state on some platforms (macOS: not maximized, the
    // pre-move normal frame; Windows: -32000), so they keep the state seen before minimizing.
    if (window.isMinimized()) {
      return lastState;
    }
    const isMaximized = window.isMaximized();
    const bounds =
      window.isFullScreen() || isMaximized
        ? normalBoundsOnWindowDisplay(
            window.getNormalBounds(),
            window.getBounds(),
            readDisplayBoundsOrEmpty(),
          )
        : window.getBounds();
    const normalizedBounds = DesktopAppSettings.normalizeMainWindowBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    });
    lastState = normalizedBounds === null ? null : { bounds: normalizedBounds, isMaximized };
    return lastState;
  };
}

// Windows can restore a hidden-titlebar window onto the primary display, and emits move there
// before restore, so the state to return to is captured at minimize.
export function returnToDisplayAfterRestore(
  window: Electron.BrowserWindow,
  readState: () => WindowState | null,
): void {
  let minimizedState: WindowState | null = null;
  const returnToDisplay = () => {
    const previous = minimizedState;
    minimizedState = null;
    if (
      previous === null ||
      window.isDestroyed() ||
      window.isMinimized() ||
      window.isFullScreen() ||
      !restoredOnAnotherDisplay(previous.bounds, window.getBounds(), readDisplayBoundsOrEmpty())
    ) {
      return;
    }
    if (window.isMaximized()) window.unmaximize();
    window.setBounds(previous.bounds);
    if (previous.isMaximized) window.maximize();
  };
  window.on("minimize", () => {
    minimizedState = readState();
  });
  window.on("restore", () => {
    // Electron drops setBounds on a maximized window while it is still emitting restore.
    setImmediate(returnToDisplay);
  });
}
