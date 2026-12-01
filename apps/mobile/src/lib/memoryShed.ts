import { releaseIdleAtoms } from "@t3tools/client-runtime/state/runtime";
import { Image } from "expo-image";
import { AppState } from "react-native";
import { scheduleOnUI } from "react-native-worklets";

import { perfProbe } from "../features/development/perf-probe-hooks";
import { trimSourceFileDocumentCache } from "../features/files/source-file-document";
import { trimReviewParsedDiffCache } from "../features/review/reviewState";
import { appAtomRegistry } from "../state/atom-registry";

// Longer than a quick app switch, so a return within it finds every cache. Shorter than Android's
// cached-app freezer (10 s by default) and well inside the ~30 s iOS background task that
// T3BackgroundGraceSubscriber holds, so the shed and its collection finish before the OS stops JS.
const BACKGROUND_GRACE_MS = 8_000;
// A timer this late ran after the process was frozen or suspended, most likely as the app returns.
const LATE_TIMER_MS = BACKGROUND_GRACE_MS + 4_000;
// Removed atoms interrupt their fibers on later tasks; collect after those settle.
const COLLECT_DELAY_MS = 250;

type ShedReason = "background";

function collectUiRuntimeGarbage() {
  "worklet";
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === "function") gc();
}

function collectAllGarbage() {
  (globalThis as { gc?: () => void }).gc?.();
  scheduleOnUI(collectUiRuntimeGarbage);
}

/**
 * Drops what the app can rebuild cheaply. Keeps everything a visible screen holds: mounted atoms
 * (the open thread, Home rows, navigation), keep-alive state (drafts, outbox) and decoded images
 * that views still show. Disk caches stay.
 */
function shed(reason: ShedReason): void {
  perfProbe?.mark(`memory-shed:${reason}`);
  releaseIdleAtoms(appAtomRegistry);
  trimSourceFileDocumentCache();
  trimReviewParsedDiffCache();
  // A row that mounts later reloads its image from the disk cache.
  void Image.clearMemoryCache().catch(() => false);
  setTimeout(collectAllGarbage, COLLECT_DELAY_MS);
}

/** Sheds memory a short while after the app goes to the background, so iOS keeps it alive longer. */
export function installMemoryShed(): () => void {
  let backgroundTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelBackgroundShed = () => {
    if (backgroundTimer !== null) clearTimeout(backgroundTimer);
    backgroundTimer = null;
  };
  const onAppStateChange = (state: string | null | undefined) => {
    cancelBackgroundShed();
    if (state !== "background") return;
    const backgroundedAt = Date.now();
    backgroundTimer = setTimeout(() => {
      backgroundTimer = null;
      if (AppState.currentState !== "background") return;
      if (Date.now() - backgroundedAt > LATE_TIMER_MS) return;
      shed("background");
    }, BACKGROUND_GRACE_MS);
  };

  onAppStateChange(AppState.currentState);
  const appState = AppState.addEventListener("change", onAppStateChange);
  // iOS memory warnings collect only RN's heap; collect worklets too to release shadow nodes and serializables.
  const memoryWarning = AppState.addEventListener("memoryWarning", () => {
    scheduleOnUI(collectUiRuntimeGarbage);
  });
  return () => {
    cancelBackgroundShed();
    appState.remove();
    memoryWarning.remove();
  };
}
