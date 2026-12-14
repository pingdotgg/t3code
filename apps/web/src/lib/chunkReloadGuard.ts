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
const speculativePreloadErrors = new WeakSet<object>();
const requiredChunkLoadErrors = new WeakSet<object>();

/**
 * Loads a chunk the app can do without (a language catalog), so a failed fetch rejects for the
 * caller to handle and does not trigger a full-page reload.
 */
export function loadOptionalChunk<T>(load: () => Promise<T>): Promise<T> {
  pendingSpeculativePreloads += 1;
  return (async () => load())()
    .catch((error: unknown) => {
      if (typeof error === "object" && error !== null) speculativePreloadErrors.add(error);
      throw error;
    })
    .finally(() => {
      pendingSpeculativePreloads -= 1;
    });
}

/**
 * Warms a lazy chunk on hover/focus without triggering a full-page reload if
 * the speculative fetch fails (for example offline or across a deploy).
 */
export function preloadChunk(load: () => Promise<unknown>): void {
  void loadOptionalChunk(load).catch(() => undefined);
}

/**
 * Marks errors from a user-initiated lazy chunk load as required so a concurrent
 * speculative preload of the same chunk cannot suppress the one-shot reload.
 */
export function trackRequiredChunkLoad<T>(load: () => Promise<T>): Promise<T> {
  let promise: Promise<T>;
  try {
    promise = load();
  } catch (error) {
    if (typeof error === "object" && error !== null) requiredChunkLoadErrors.add(error);
    throw error;
  }
  return promise.catch((error: unknown) => {
    if (typeof error === "object" && error !== null) requiredChunkLoadErrors.add(error);
    throw error;
  });
}

function scheduleChunkReload(): boolean {
  if (!reloadOnceForChunkLoadError()) return false;
  chunkLoadState.reloadScheduled = true;
  return true;
}

// Registered from the entry before main loads, so main-chunk and route-chunk failures share one decision.
export function handleChunkLoadErrors() {
  window.addEventListener("vite:preloadError", (event) => {
    const payload = (event as Event & { payload?: unknown }).payload;
    if (pendingSpeculativePreloads > 0 && typeof payload === "object" && payload !== null) {
      // Wait for the microtask checkpoint so the rejecting import's catch handler
      // can tag `payload` before deciding whether this error came from a hover preload.
      setTimeout(() => {
        if (speculativePreloadErrors.has(payload) && !requiredChunkLoadErrors.has(payload)) return;
        scheduleChunkReload();
      }, 0);
      return;
    }
    if (scheduleChunkReload()) event.preventDefault();
  });
}
