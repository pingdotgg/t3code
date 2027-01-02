import type { RouterHistory } from "@tanstack/react-router";
import { moveThroughAppPages } from "@t3tools/client-runtime/navigation-history";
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

export function navigateHistory(direction: HistoryDirection) {
  if (moveThroughAppPages(direction === "back" ? -1 : 1)) return;
  // The Navigation API does not see past the app's first page, where a browser can still leave it.
  if (isElectron) return;
  if (direction === "back") window.history.back();
  else window.history.forward();
}

/** Makes the router count its steps in the app's own pages, as its history indexes do. */
export function skipEmbeddedPages(history: RouterHistory): RouterHistory {
  const { go, back, forward } = history;
  history.go = (delta, options) => {
    if (!moveThroughAppPages(delta)) go(delta, options);
  };
  history.back = (options) => {
    if (!moveThroughAppPages(-1)) back(options);
  };
  history.forward = (options) => {
    if (!moveThroughAppPages(1)) forward(options);
  };
  return history;
}

/** Only for Electron: older browsers lack the Navigation API. */
export function useCanNavigateHistory(direction: HistoryDirection): boolean {
  return useSyncExternalStore(subscribeToNavigationHistory, () => canNavigateHistory(direction));
}
