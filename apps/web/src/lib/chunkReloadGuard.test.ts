import { describe, expect, it, vi } from "vite-plus/test";

import {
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
  it("only reloads when a required consumer sees the failed preload", async () => {
    const reload = vi.fn();
    vi.stubGlobal("window", { sessionStorage: createStorageStub(), location: { reload } });
    try {
      const error = Object.assign(new Error("Loading chunk 12 failed."), {
        name: "ChunkLoadError",
      });
      const shared = Promise.reject(error);
      preloadChunk(() => shared);
      await expect(shared).rejects.toBe(error);
      expect(reload).not.toHaveBeenCalled();
      await expect(trackRequiredChunkLoad(() => shared)).rejects.toBe(error);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
