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

/** Moves still under way: the page they should end on, and how many have not landed yet. */
interface PendingMoves {
  index: number;
  outstanding: number;
}
// Quick presses count from where the last one leads, not from the page still shown.
let pendingMoves: PendingMoves | null = null;

export function hasPendingHistoryMove(): boolean {
  return pendingMoves !== null;
}

// A move to another document never settles here, and Back can restore this one from cache.
const forgetPendingMoves = () => {
  pendingMoves = null;
};

function traverseToIndex(index: number): NavigationResult | null {
  const { navigation } = window;
  const offset = index - (navigation.currentEntry?.index ?? Number.NaN);
  // Usually one step, which needs no copy of the whole entry list.
  if (offset === -1) return navigation.canGoBack ? navigation.back() : null;
  if (offset === 1) return navigation.canGoForward ? navigation.forward() : null;
  const entry = navigation.entries()[index];
  return entry ? navigation.traverseTo(entry.key) : null;
}

function trackMove(moves: PendingMoves, { committed, finished }: NavigationResult) {
  moves.outstanding += 1;
  const settle = (landed: NavigationHistoryEntry | null) => {
    moves.outstanding -= 1;
    if (pendingMoves !== moves || moves.outstanding > 0) return;
    // Going back to a page whose move is still under way joins that move, so a later one can win.
    // Any other navigation since then is newer than these presses and keeps its page.
    const correction =
      landed && landed === window.navigation.currentEntry && landed.index !== moves.index
        ? traverseToIndex(moves.index)
        : null;
    if (correction) trackMove(moves, correction);
    else pendingMoves = null;
  };
  // Both reject when another navigation replaces this one.
  committed?.then(settle, () => settle(null));
  finished?.catch(() => undefined);
}

/**
 * `window.history` also steps through the pages an embedded HTML file visited, so a link followed
 * in one would use up a step. The Navigation API only moves between the app's own pages. Returns
 * false when it knows no page that far away.
 */
function moveThroughAppPages(delta: number): boolean {
  if (!("navigation" in window)) return false;
  const from = pendingMoves?.index ?? window.navigation.currentEntry?.index ?? Number.NaN;
  const result = traverseToIndex(from + delta);
  if (!result) return false;
  pendingMoves ??= { index: from, outstanding: 0 };
  pendingMoves.index = from + delta;
  window.addEventListener("pageshow", forgetPendingMoves, { once: true });
  trackMove(pendingMoves, result);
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
