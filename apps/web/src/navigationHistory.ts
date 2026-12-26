import { useSyncExternalStore } from "react";

import { isElectron } from "./env";

export type HistoryDirection = "back" | "forward";

function subscribeToNavigationHistory(onChange: () => void): () => void {
  window.navigation.addEventListener("currententrychange", onChange);
  return () => window.navigation.removeEventListener("currententrychange", onChange);
}

export function canNavigateHistory(direction: HistoryDirection): boolean {
  return direction === "back" ? window.navigation.canGoBack : window.navigation.canGoForward;
}

// Links followed inside an iframe add steps to window.history, but not to window.navigation.
export function navigateHistory(direction: HistoryDirection) {
  if ("navigation" in window && canNavigateHistory(direction)) {
    const { committed, finished } =
      direction === "back" ? window.navigation.back() : window.navigation.forward();
    // Both reject when another navigation interrupts this one.
    committed?.catch(() => undefined);
    finished?.catch(() => undefined);
    return;
  }
  // In a browser, the step before the app's first page is the site the reader came from.
  if (isElectron) return;
  if (direction === "back") window.history.back();
  else window.history.forward();
}

/** Only for Electron: the Navigation API is Chromium-only. */
export function useCanNavigateHistory(direction: HistoryDirection): boolean {
  return useSyncExternalStore(subscribeToNavigationHistory, () => canNavigateHistory(direction));
}
