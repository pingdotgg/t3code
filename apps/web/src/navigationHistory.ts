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

const FRAME_STEP_TIMEOUT_MS = 1_000;

let stopStepping: (() => void) | undefined;

// For browsers without the Navigation API (Firefox ESR 140, older Safari): a step that moves the
// app fires popstate, and one that moves an iframe only loads that iframe, so take another.
function stepPastFrames(direction: HistoryDirection) {
  stopStepping?.();
  const step = () => (direction === "back" ? window.history.back() : window.history.forward());
  // More steps back from the app's first page would leave the app.
  if (direction === "back" && !window.history.state?.__TSR_index) return step();
  const onLoad = (event: Event) => {
    if (event.target instanceof HTMLIFrameElement) stepPastFrames(direction);
  };
  const stop = () => {
    clearTimeout(timer);
    window.removeEventListener("popstate", stop);
    document.removeEventListener("load", onLoad, true);
  };
  // Neither event comes at the end of the history; a later load is not from this step.
  const timer = setTimeout(stop, FRAME_STEP_TIMEOUT_MS);
  window.addEventListener("popstate", stop);
  document.addEventListener("load", onLoad, true);
  stopStepping = stop;
  step();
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
  stepPastFrames(direction);
}

/** Only for Electron: the Navigation API is Chromium-only. */
export function useCanNavigateHistory(direction: HistoryDirection): boolean {
  return useSyncExternalStore(subscribeToNavigationHistory, () => canNavigateHistory(direction));
}
