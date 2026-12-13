import { useSyncExternalStore } from "react";
import { Platform } from "nitro-ui-core";

import {
  type IOSChromePosture,
  isDuoUnfoldedPosture,
  parseIOSChromePosture,
  usesLargeIOSComposerControls,
} from "./chromePosture.logic.ts";
import { getChromePosture, setOnChromePostureChanged } from "./uikit.ts";

export { isDuoUnfoldedPosture, usesLargeIOSComposerControls };

const listeners = new Set<() => void>();
let currentPosture: IOSChromePosture | null = null;
let subscribedNative = false;

function readInitialPosture(): IOSChromePosture {
  if (Platform.OS !== "ios") return "phone";
  try {
    return parseIOSChromePosture(getChromePosture());
  } catch {
    return "phone";
  }
}

function getSnapshot(): IOSChromePosture {
  if (currentPosture === null) {
    currentPosture = readInitialPosture();
  }
  return currentPosture;
}

function ensureNativeSubscription(): void {
  if (subscribedNative || Platform.OS !== "ios") return;
  subscribedNative = true;
  try {
    setOnChromePostureChanged((raw) => {
      const next = parseIOSChromePosture(raw);
      if (next === currentPosture) return;
      currentPosture = next;
      for (const listener of listeners) listener();
    });
  } catch {
    // Non-fatal on stub runtimes.
  }
}

function subscribe(listener: () => void): () => void {
  ensureNativeSubscription();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The posture right now, for code that decides once (a sheet's layout as it opens). */
export function readIOSChromePosture(): IOSChromePosture {
  return readInitialPosture();
}

export function useIOSChromePosture(): IOSChromePosture {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
