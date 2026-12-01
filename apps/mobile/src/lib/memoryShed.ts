import { releaseIdleAtoms } from "@t3tools/client-runtime/state/runtime";
import { Image } from "expo-image";
import { AppState, Platform } from "react-native";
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
// Memory warnings come in bursts; one shed covers the burst.
const MIN_SHED_INTERVAL_MS = 5_000;

// SDWebImage's memory cache has no limit by default and evicts only under system pressure, so
// decoded images pile up while the app runs. Images that views still show stay in its weak cache.
const IMAGE_MEMORY_CACHE_BYTES = 64 * 1024 * 1024;

type ShedReason = "background" | "memory-warning-background" | "memory-warning-foreground";

let lastShedAt = Number.NEGATIVE_INFINITY;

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
function shed(reason: ShedReason): boolean {
  const now = Date.now();
  if (now - lastShedAt < MIN_SHED_INTERVAL_MS) return false;
  lastShedAt = now;
  perfProbe?.mark(`memory-shed:${reason}`);
  releaseIdleAtoms(appAtomRegistry);
  trimSourceFileDocumentCache();
  trimReviewParsedDiffCache();
  if (reason === "memory-warning-foreground") {
    // RN already collected its heap for this warning, and SDWebImage and Glide trim their own
    // memory caches; clearing images here would only make rows re-decode while the user scrolls.
    scheduleOnUI(collectUiRuntimeGarbage);
    return true;
  }
  // A row that mounts later reloads its image from the disk cache.
  void Image.clearMemoryCache().catch(() => false);
  setTimeout(collectAllGarbage, COLLECT_DELAY_MS);
  return true;
}

/**
 * Sheds memory a short while after the app goes to the background, and at once on a memory
 * warning, so iOS keeps the app alive longer. Android sends no memory warnings to JS.
 */
export function installMemoryShed(): () => void {
  // Glide sizes its Android memory cache from the screen on its own.
  if (Platform.OS === "ios") Image.configureCache({ maxMemoryCost: IMAGE_MEMORY_CACHE_BYTES });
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
  const memoryWarning = AppState.addEventListener("memoryWarning", () => {
    if (AppState.currentState !== "background") {
      shed("memory-warning-foreground");
      return;
    }
    // A warning inside a foreground shed's burst window leaves the timer to shed later.
    if (shed("memory-warning-background")) cancelBackgroundShed();
  });
  return () => {
    cancelBackgroundShed();
    appState.remove();
    memoryWarning.remove();
  };
}
