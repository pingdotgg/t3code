import type { NetworkPath } from "app-t3platform";
import { useSyncExternalStore } from "react";

import { t3Platform } from "./native.ts";
import { markPerf } from "./startupTrace.ts";

// T3Platform takes one native listener per signal; these fan each out to every subscriber.

type Listener<A> = (value: A) => void;

const appStateListeners = new Set<Listener<string>>();
const networkPathListeners = new Set<Listener<NetworkPath>>();
const fontScaleListeners = new Set<() => void>();
let fontScale: number | undefined;

export function currentAppState(): string {
  return t3Platform().getAppState();
}

export function lastBackgroundDurationMs(): number | undefined {
  return t3Platform().getLastBackgroundDurationMs();
}

export function currentNetworkPath(): NetworkPath {
  return t3Platform().getNetworkPath();
}

/** Calls `listener` with each new app state (`active`, `inactive`, `background`). */
export function onAppStateChange(listener: Listener<string>): () => void {
  if (appStateListeners.size === 0) {
    t3Platform().setAppStateListener((state) => {
      // Once per change, however many subscribers there are.
      if (state !== "inactive") markPerf(`app:${state}`);
      // Refreshing an atom can synchronously replace its listener during dispatch.
      const snapshot = [...appStateListeners];
      for (const each of snapshot) {
        if (appStateListeners.has(each)) each(state);
      }
    });
  }
  appStateListeners.add(listener);
  return () => {
    appStateListeners.delete(listener);
    if (appStateListeners.size === 0) t3Platform().setAppStateListener(undefined);
  };
}

/** Calls `listener` with each network path change, including moves between interfaces. */
export function onNetworkPathChange(listener: Listener<NetworkPath>): () => void {
  if (networkPathListeners.size === 0) {
    t3Platform().setNetworkPathListener((path) => {
      for (const each of networkPathListeners) each(path);
    });
  }
  networkPathListeners.add(listener);
  return () => {
    networkPathListeners.delete(listener);
    if (networkPathListeners.size === 0) t3Platform().setNetworkPathListener(undefined);
  };
}

/** Read once from native, then kept current by its listener, so later mounts cost no native call. */
function currentFontScale(): number {
  if (fontScale === undefined) {
    t3Platform().setFontScaleListener((scale) => {
      fontScale = scale;
      for (const each of fontScaleListeners) each();
    });
    fontScale = t3Platform().getFontScale();
  }
  return fontScale;
}

function subscribeFontScale(listener: () => void): () => void {
  fontScaleListeners.add(listener);
  return () => {
    fontScaleListeners.delete(listener);
  };
}

/** The factor the system text size applies to `Text`, for a label whose box cannot grow with it. */
export function useFontScale(): number {
  return useSyncExternalStore(subscribeFontScale, currentFontScale);
}
