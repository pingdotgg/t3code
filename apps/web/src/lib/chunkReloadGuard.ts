// Deploys and desktop server swaps can invalidate lazy chunks; one reload fetches the fresh index.
// Keyed by build and kept across boots: a chunk loaded after boot can fail on every visit.
const CHUNK_RELOAD_GUARD_KEY = "t3code:chunk-load-reloaded";

export function reloadOnceForChunkLoadError(
  getStorage: () => Storage = () => window.sessionStorage,
  reload: () => void = () => window.location.reload(),
  build = import.meta.env.APP_VERSION,
): boolean {
  let alreadyReloaded: boolean;
  try {
    const storage = getStorage();
    alreadyReloaded = storage.getItem(CHUNK_RELOAD_GUARD_KEY) === build;
    if (!alreadyReloaded) storage.setItem(CHUNK_RELOAD_GUARD_KEY, build);
  } catch {
    // Without storage, the reload guard cannot prevent an infinite loop.
    return false;
  }
  if (alreadyReloaded) return false;
  reload();
  return true;
}

// Browsers cache a failed dynamic import per document, so only a reload can retry it.
const CHUNK_LOAD_ERROR_PREFIXES = [
  "Failed to fetch dynamically imported module", // Chromium
  "error loading dynamically imported module", // Firefox
  "Importing a module script failed", // Safari
];

export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : undefined;
  return (
    message !== undefined && CHUNK_LOAD_ERROR_PREFIXES.some((prefix) => message.startsWith(prefix))
  );
}

export const chunkLoadState = { reloadScheduled: false };

let pendingSpeculativePreloads = 0;
let pendingRequiredChunkLoads = 0;

/**
 * Warms a lazy chunk on hover/focus without triggering a full-page reload if
 * the speculative fetch fails (for example offline or across a deploy).
 */
export function preloadChunk(load: () => Promise<unknown>): void {
  pendingSpeculativePreloads += 1;
  let promise: Promise<unknown>;
  try {
    promise = load();
  } catch {
    pendingSpeculativePreloads -= 1;
    return;
  }
  void promise
    .catch(() => {})
    .finally(() => {
      pendingSpeculativePreloads -= 1;
    });
}

/**
 * Tracks a user-initiated lazy chunk load so `vite:preloadError` still triggers
 * the one-shot reload even if an unrelated speculative preload is in flight.
 */
export function trackRequiredChunkLoad<T>(load: () => Promise<T>): Promise<T> {
  pendingRequiredChunkLoads += 1;
  let promise: Promise<T>;
  try {
    promise = load();
  } catch (error) {
    pendingRequiredChunkLoads -= 1;
    throw error;
  }
  return promise.finally(() => {
    pendingRequiredChunkLoads -= 1;
  });
}

// Registered from the entry before main loads, so main-chunk and route-chunk failures share one decision.
export function handleChunkLoadErrors() {
  window.addEventListener("vite:preloadError", (event) => {
    if (pendingSpeculativePreloads > 0 && pendingRequiredChunkLoads === 0) return;
    if (reloadOnceForChunkLoadError()) {
      chunkLoadState.reloadScheduled = true;
      event.preventDefault();
    }
  });
}
