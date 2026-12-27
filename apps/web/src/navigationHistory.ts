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

/**
 * `window.history` also steps through the pages an embedded HTML file visited, so a link followed
 * in one would use up a Back press. The Navigation API only moves between the app's own pages.
 */
export function navigateHistory(direction: HistoryDirection) {
  if ("navigation" in window && canNavigateHistory(direction)) {
    const { committed, finished } =
      direction === "back" ? window.navigation.back() : window.navigation.forward();
    // Both reject when another navigation replaces this one, which needs no handling.
    void Promise.allSettled([committed, finished]);
    return;
  }
  // The Navigation API does not see past the app's first page, where a browser can still leave it.
  if (isElectron) return;
  if (direction === "back") window.history.back();
  else window.history.forward();
}

/** Only for Electron: older browsers lack the Navigation API. */
export function useCanNavigateHistory(direction: HistoryDirection): boolean {
  return useSyncExternalStore(subscribeToNavigationHistory, () => canNavigateHistory(direction));
}
