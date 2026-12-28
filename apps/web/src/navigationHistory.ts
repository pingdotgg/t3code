import type { RouterHistory } from "@tanstack/react-router";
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

// Where a move still under way will land, so quick presses add up instead of repeating one.
let pendingIndex: number | null = null;

/**
 * `window.history` also steps through the pages an embedded HTML file visited, so a link followed
 * in one would use up a step. The Navigation API only moves between the app's own pages. Returns
 * false when it knows no page that far away.
 */
function moveThroughAppPages(delta: number): boolean {
  if (!("navigation" in window)) return false;
  const { navigation } = window;
  const from = pendingIndex ?? navigation.currentEntry?.index ?? Number.NaN;
  const target = navigation.entries()[from + delta];
  if (!target) return false;
  pendingIndex = target.index;
  // A move to another document never settles here, and Back can restore this one from cache.
  if (!target.sameDocument) {
    window.addEventListener("pageshow", () => (pendingIndex = null), { once: true });
  }
  const { committed, finished } = navigation.traverseTo(target.key);
  // Both reject when another navigation replaces this one, which needs no handling.
  void Promise.allSettled([committed, finished]).then(() => {
    if (pendingIndex === target.index) pendingIndex = null;
  });
  return true;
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
