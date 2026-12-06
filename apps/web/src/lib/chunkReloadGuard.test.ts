import { describe, expect, it, vi } from "vite-plus/test";

import {
  chunkLoadState,
  handleChunkLoadErrors,
  isChunkLoadError,
  preloadChunk,
  reloadOnceForChunkLoadError,
  trackRequiredChunkLoad,
} from "./chunkReloadGuard";

function createStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

describe("reloadOnceForChunkLoadError", () => {
  it("reloads on the first failure and lets the second one surface", () => {
    const storage = createStorageStub();
    const reload = vi.fn();

    expect(reloadOnceForChunkLoadError(() => storage, reload, "1.0.0")).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    expect(reloadOnceForChunkLoadError(() => storage, reload, "1.0.0")).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("isChunkLoadError", () => {
  it.each([
    ["Failed to fetch dynamically imported module: t3code://app/assets/a.js", true],
    ["Cannot read properties of undefined", false],
  ])("%s", (message, expected) => {
    expect(isChunkLoadError(new TypeError(message))).toBe(expected);
  });
});

describe("preloadChunk and trackRequiredChunkLoad", () => {
  function stubWindowWithGuard() {
    const storage = createStorageStub();
    const reload = vi.fn();
    const page = Object.assign(new EventTarget(), {
      sessionStorage: storage,
      location: { reload },
    });
    vi.stubGlobal("window", page);
    chunkLoadState.reloadScheduled = false;
    handleChunkLoadErrors();
    return { page, reload };
  }

  it("suppresses vite:preloadError reload during a speculative hover preload", async () => {
    const { page, reload } = stubWindowWithGuard();
    try {
      const deferred = Promise.withResolvers<void>();
      preloadChunk(() => deferred.promise);

      const preloadEvent = new Event("vite:preloadError", { cancelable: true });
      page.dispatchEvent(preloadEvent);
      expect(reload).not.toHaveBeenCalled();
      expect(preloadEvent.defaultPrevented).toBe(false);

      deferred.reject(new TypeError("Failed to fetch dynamically imported module"));
      await Promise.resolve();
      await Promise.resolve();

      // Once the speculative preload finishes, a real chunk failure still reloads once.
      const realEvent = new Event("vite:preloadError", { cancelable: true });
      page.dispatchEvent(realEvent);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(realEvent.defaultPrevented).toBe(true);
    } finally {
      chunkLoadState.reloadScheduled = false;
      vi.unstubAllGlobals();
    }
  });

  it("still reloads on vite:preloadError when a required load overlaps a speculative preload", async () => {
    const { page, reload } = stubWindowWithGuard();
    try {
      const speculative = Promise.withResolvers<void>();
      const required = Promise.withResolvers<void>();
      preloadChunk(() => speculative.promise);
      const requiredPromise = trackRequiredChunkLoad(() => required.promise);

      const event = new Event("vite:preloadError", { cancelable: true });
      page.dispatchEvent(event);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(event.defaultPrevented).toBe(true);

      speculative.resolve();
      required.resolve();
      await requiredPromise;
    } finally {
      chunkLoadState.reloadScheduled = false;
      vi.unstubAllGlobals();
    }
  });
});
