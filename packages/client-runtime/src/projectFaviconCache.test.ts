import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { getProjectFaviconResourceKey } from "@t3tools/shared/projectFavicon";

import {
  createProjectFaviconCache,
  createProjectFaviconImageLoader,
  PROJECT_FAVICON_CACHE_MAX_BYTES,
  PROJECT_FAVICON_CACHE_MAX_ENTRIES,
  PROJECT_FAVICON_MAX_DATA_URL_LENGTH,
  type ProjectFaviconEntry,
  type ProjectFaviconStorage,
} from "./projectFaviconCache.ts";

const target = { environmentId: EnvironmentId.make("remote"), cwd: "/workspace" };
const url = "https://remote.test/api/assets/token-a/vabc-icon.svg";
const fallbackUrl = "https://remote.test/api/assets/token-a/project-favicon-missing";
const image = "data:image/png;base64,aWNvbg==";
const signal = () => new AbortController().signal;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fixture() {
  const records = new Map<string, ProjectFaviconEntry>();
  const load = vi.fn(async () => image);
  const storage: ProjectFaviconStorage = {
    list: async () => [...records.values()],
    put: async (key, entry) => {
      records.set(key, entry);
    },
    remove: async (key) => {
      records.delete(key);
    },
  };
  return {
    storage,
    load,
    records,
    cache: createProjectFaviconCache({ storage, load }),
  };
}

describe("persistent project favicon cache", () => {
  it("isolates environments, workspaces, and icon selections", async () => {
    const { cache } = fixture();
    await cache.resolve(target, url, signal());
    expect(cache.peek({ ...target, faviconPath: null })).toBe(image);
    expect(cache.peek({ ...target, faviconPath: "brand.svg" })).toBeNull();
    expect(cache.peek({ ...target, cwd: "/other" })).toBeNull();
    expect(cache.peek({ ...target, environmentId: EnvironmentId.make("other") })).toBeNull();
  });

  it("bounds individual images, total bytes, and entry count in storage", async () => {
    const { cache, load, records } = fixture();
    load.mockResolvedValueOnce(
      `data:image/png;base64,${"a".repeat(PROJECT_FAVICON_MAX_DATA_URL_LENGTH)}`,
    );
    expect(await cache.resolve(target, url, signal())).toBe(url);
    expect(cache.peek(target)).toBeNull();
    const large = `data:image/png;base64,${"a".repeat(PROJECT_FAVICON_MAX_DATA_URL_LENGTH - 32)}`;
    load.mockResolvedValue(large);
    for (let i = 0; i < 40; i++) {
      await cache.resolve({ ...target, cwd: `/large-${i}` }, url, signal());
    }
    await cache.flush();
    expect(
      [...records.values()].reduce((total, entry) => total + entry.dataUrl.length, 0),
    ).toBeLessThanOrEqual(PROJECT_FAVICON_CACHE_MAX_BYTES);
    expect(cache.peek({ ...target, cwd: "/large-0" })).toBeNull();
    expect(cache.peek({ ...target, cwd: "/large-39" })).toBe(large);
    load.mockResolvedValue(image);
    for (let i = 0; i <= PROJECT_FAVICON_CACHE_MAX_ENTRIES; i++) {
      await cache.resolve({ ...target, cwd: `/small-${i}` }, url, signal());
    }
    await cache.flush();
    expect(records.size).toBe(PROJECT_FAVICON_CACHE_MAX_ENTRIES);
    expect(cache.peek({ ...target, cwd: "/small-0" })).toBeNull();
  });

  it("loads saved icons once storage recovers from a failed read, keeping newer ones", async () => {
    const { storage, records } = fixture();
    const saved = (cwd: string) => ({
      ...target,
      cwd,
      faviconPath: null,
      revision: "old",
      dataUrl: image,
    });
    records.set("target", saved(target.cwd));
    for (let i = 0; i < PROJECT_FAVICON_CACHE_MAX_ENTRIES; i++) {
      records.set(`old-${i}`, saved(`/old-${i}`));
    }
    const blocked = new Error("Project icon cache is blocked.");
    const fresh = "data:image/png;base64,bmV3";
    const cache = createProjectFaviconCache({
      storage: {
        ...storage,
        list: vi.fn(storage.list).mockRejectedValueOnce(blocked),
        put: vi.fn(storage.put).mockRejectedValueOnce(blocked),
      },
      load: async () => fresh,
    });
    expect(await cache.resolve(target, url, signal())).toBe(fresh);
    await cache.hydrate();
    expect(cache.peek(target)).toBe(fresh);
    expect(cache.peek({ ...target, cwd: "/old-0" })).toBeNull();
    expect(cache.peek({ ...target, cwd: "/old-1" })).toBe(image);
  });

  it("evicts a stale cached icon when the replacement exceeds cache limits while keeping it on transient failures", async () => {
    const svgHeaders = { "content-type": "image/svg+xml" };
    const fetch = vi.fn(async () => new Response("<svg/>", { headers: svgHeaders }));
    const { storage, records } = fixture();
    const load = createProjectFaviconImageLoader({ fetch, downscale: async () => image });
    const cache = createProjectFaviconCache({ storage, load });
    const urlV2 = url.replace("vabc", "v2");
    const urlV3 = url.replace("vabc-icon.svg", "v3-icon.png");
    const v1DataUrl = await cache.resolve(target, url, signal());
    await cache.flush();
    expect(cache.peek(target)).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(records.size).toBe(1);
    fetch.mockRejectedValueOnce(new Error("offline"));
    expect(await cache.resolve(target, urlV2, signal())).toBe(v1DataUrl);
    expect(cache.peek(target)).toBe(v1DataUrl);
    expect(records.size).toBe(1);
    fetch.mockResolvedValueOnce(
      new Response(new Uint8Array(PROJECT_FAVICON_MAX_DATA_URL_LENGTH), { headers: svgHeaders }),
    );
    expect(await cache.resolve(target, urlV2, signal())).toBe(urlV2);
    await cache.flush();
    expect(cache.peek(target)).toBeNull();
    expect(records.size).toBe(0);
    expect(await cache.resolve(target, url, signal())).toBe(v1DataUrl);
    const largePng = { "content-type": "image/png", "content-length": String(4 * 1024 * 1024 + 1) };
    fetch.mockResolvedValueOnce(new Response(null, { headers: largePng }));
    expect(await cache.resolve(target, urlV3, signal())).toBe(urlV3);
    await cache.flush();
    expect(cache.peek(target)).toBeNull();
    expect(records.size).toBe(0);
  });

  it("serializes per-key storage writes so an in-flight put cannot resurrect a removed or cleared icon", async () => {
    const records = new Map<string, ProjectFaviconEntry>();
    const operations: Array<string> = [];
    const putStarted = deferred();
    const releasePut = deferred();
    let blockFirstPut = true;
    const storage: ProjectFaviconStorage = {
      list: async () => [...records.values()],
      put: async (key, entry) => {
        operations.push(`put:start:${entry.dataUrl}`);
        if (blockFirstPut) {
          blockFirstPut = false;
          putStarted.resolve();
          await releasePut.promise;
        }
        records.set(key, entry);
        operations.push(`put:end:${entry.dataUrl}`);
      },
      remove: async (key) => {
        operations.push("remove");
        records.delete(key);
      },
    };
    const cache = createProjectFaviconCache({ storage, load: async () => image });

    expect(await cache.resolve(target, url, signal())).toBe(image);
    await putStarted.promise;

    expect(await cache.resolve(target, fallbackUrl, signal())).toBeNull();
    expect(operations).toEqual([`put:start:${image}`]);

    releasePut.resolve();
    await cache.flush();

    expect(operations).toEqual([`put:start:${image}`, `put:end:${image}`, "remove"]);
    expect(cache.peek(target)).toBeNull();
    expect(records.size).toBe(0);

    // Also ensure an older slow put cannot overwrite a newer put for the same key.
    const imageV2 = "data:image/png;base64,bmV3";
    const put2Started = deferred();
    const releasePut2 = deferred();
    let blockNextPut = true;
    const orderedRecords = new Map<string, ProjectFaviconEntry>();
    const orderedCache = createProjectFaviconCache({
      storage: {
        list: async () => [...orderedRecords.values()],
        put: async (key, entry) => {
          if (blockNextPut) {
            blockNextPut = false;
            put2Started.resolve();
            await releasePut2.promise;
          }
          orderedRecords.set(key, entry);
        },
        remove: async (key) => {
          orderedRecords.delete(key);
        },
      },
      load: async (requestedUrl) => (requestedUrl === url ? image : imageV2),
    });

    expect(await orderedCache.resolve(target, url, signal())).toBe(image);
    await put2Started.promise;
    const urlV2 = url.replace("vabc", "v2");
    expect(await orderedCache.resolve(target, urlV2, signal())).toBe(imageV2);
    releasePut2.resolve();
    await orderedCache.flush();
    expect([...orderedRecords.values()].map((entry) => entry.dataUrl)).toEqual([imageV2]);
  });

  it("waits for every overlapping clear before resolving a queued icon", async () => {
    const records = new Map<string, ProjectFaviconEntry>();
    const otherTarget = { environmentId: EnvironmentId.make("other"), cwd: "/other" };
    const remove1Started = deferred();
    const releaseRemove1 = deferred();
    const remove2Started = deferred();
    const releaseRemove2 = deferred();
    let removeCount = 0;
    const storage: ProjectFaviconStorage = {
      list: async () => [...records.values()],
      put: async (key, entry) => {
        records.set(key, entry);
      },
      remove: async (key) => {
        removeCount += 1;
        if (removeCount === 1) {
          remove1Started.resolve();
          await releaseRemove1.promise;
        } else if (removeCount === 2) {
          remove2Started.resolve();
          await releaseRemove2.promise;
        }
        records.delete(key);
      },
    };
    const imageV2 = "data:image/png;base64,bmV3";
    const load = vi.fn(async () => image);
    const cache = createProjectFaviconCache({ storage, load });

    await cache.resolve(target, url, signal());
    await cache.resolve(otherTarget, url, signal());
    await cache.flush();
    load.mockClear();
    load.mockResolvedValue(imageV2);

    const clear1 = cache.clearEnvironment(target.environmentId);
    await remove1Started.promise;

    const urlV2 = url.replace("vabc", "v2");
    const queuedResolve = cache.resolve(target, urlV2, signal());
    const clear2 = cache.clearAll();

    releaseRemove1.resolve();
    await remove2Started.promise;
    // While clear2 is still running, the queued resolve must not have started loading or writing.
    expect(load).not.toHaveBeenCalled();
    expect(cache.peek(target)).toBeNull();

    releaseRemove2.resolve();
    await Promise.all([clear1, clear2]);
    expect(await queuedResolve).toBe(imageV2);
    await cache.flush();
    expect(cache.peek(target)).toBe(imageV2);
    expect([...records.values()].map((entry) => entry.dataUrl)).toEqual([imageV2]);
  });

  it("ignores stale concurrent resolves for the same target", async () => {
    const { storage, records } = fixture();
    const slowLoadStarted = deferred();
    const slowLoad = deferred<string | null>();
    const imageV1 = "data:image/png;base64,b2xk";
    const imageV2 = "data:image/png;base64,bmV3";
    const urlV2 = url.replace("vabc", "v2");
    const load = vi.fn(async (requestedUrl: string) => {
      if (requestedUrl === url) {
        slowLoadStarted.resolve();
        return await slowLoad.promise;
      }
      return imageV2;
    });
    const cache = createProjectFaviconCache({ storage, load });

    const first = cache.resolve(target, url, signal());
    await slowLoadStarted.promise;
    const second = cache.resolve(target, urlV2, signal());
    expect(await second).toBe(imageV2);

    slowLoad.resolve(imageV1);
    expect(await first).toBe(imageV2);
    await cache.flush();
    expect(cache.peek(target)).toBe(imageV2);
    expect([...records.values()].map((entry) => entry.dataUrl)).toEqual([imageV2]);

    // A slow resolve must not resurrect an icon removed by a concurrent fallback URL.
    const slowLoad2Started = deferred();
    const slowLoad2 = deferred<string | null>();
    const urlV3 = url.replace("vabc", "v3");
    load.mockImplementationOnce(async () => {
      slowLoad2Started.resolve();
      return await slowLoad2.promise;
    });
    const staleBeforeFallback = cache.resolve(target, urlV3, signal());
    await slowLoad2Started.promise;
    expect(await cache.resolve(target, fallbackUrl, signal())).toBeNull();
    slowLoad2.resolve(imageV1);
    expect(await staleBeforeFallback).toBeNull();
    await cache.flush();
    expect(cache.peek(target)).toBeNull();
    expect(records.size).toBe(0);
  });

  it("refreshes LRU order when updating an existing entry so trim keeps the updated icon", async () => {
    const { storage, records } = fixture();
    const imageV2 = "data:image/png;base64,bmV3";
    const updateStarted = deferred();
    const releaseUpdate = deferred<string | null>();
    const urlV2 = url.replace("vabc", "v2");
    const load = vi.fn(async (requestedUrl: string) => {
      if (requestedUrl === urlV2) {
        updateStarted.resolve();
        return await releaseUpdate.promise;
      }
      return image;
    });
    const cache = createProjectFaviconCache({ storage, load });

    for (let i = 0; i < PROJECT_FAVICON_CACHE_MAX_ENTRIES; i++) {
      await cache.resolve({ ...target, cwd: `/repo-${i}` }, url, signal());
    }

    const repo0 = { ...target, cwd: "/repo-0" };
    const repo1 = { ...target, cwd: "/repo-1" };
    const updatePromise = cache.resolve(repo0, urlV2, signal());
    await updateStarted.promise;

    // Touch every other entry while repo-0 is downloading so repo-0 returns to the oldest slot.
    for (let i = 1; i < PROJECT_FAVICON_CACHE_MAX_ENTRIES; i++) {
      expect(await cache.resolve({ ...target, cwd: `/repo-${i}` }, url, signal())).toBe(image);
    }

    releaseUpdate.resolve(imageV2);
    expect(await updatePromise).toBe(imageV2);

    // Adding one more entry must evict repo-1 (oldest), not the freshly updated repo-0.
    await cache.resolve({ ...target, cwd: "/repo-new" }, url, signal());
    await cache.flush();
    expect(cache.peek(repo0)).toBe(imageV2);
    expect(cache.peek(repo1)).toBeNull();
    expect(records.size).toBe(PROJECT_FAVICON_CACHE_MAX_ENTRIES);
  });

  it("returns null instead of pre-clear entries when a clear races with hydrate or load", async () => {
    const entryV1: ProjectFaviconEntry = {
      ...target,
      faviconPath: null,
      revision: "v1",
      dataUrl: image,
    };
    const key = getProjectFaviconResourceKey(target.environmentId, target.cwd, null);
    const listPending = deferred<ReadonlyArray<unknown>>();
    const records = new Map<string, ProjectFaviconEntry>([[key, entryV1]]);
    const coldCache = createProjectFaviconCache({
      storage: {
        list: () => listPending.promise,
        put: async (k, entry) => {
          records.set(k, entry);
        },
        remove: async (k) => {
          records.delete(k);
        },
      },
      load: async () => image,
    });

    const nullResolve = coldCache.resolve(target, null, signal());
    const urlResolveDuringHydrate = coldCache.resolve(target, url.replace("vabc", "v2"), signal());
    const clearDuringHydrate = coldCache.clearEnvironment(target.environmentId);
    listPending.resolve([entryV1]);

    expect(await nullResolve).toBeNull();
    expect(await urlResolveDuringHydrate).toBeNull();
    await clearDuringHydrate;
    expect(coldCache.peek(target)).toBeNull();
    expect(records.size).toBe(0);

    // Same when resolve(target, urlV2) settles (resolve or reject) while a clear is queued behind another clear.
    const otherTarget = { environmentId: EnvironmentId.make("other"), cwd: "/other" };
    const blockOtherRemove = deferred();
    const otherRemoveStarted = deferred();
    const warmRecords = new Map<string, ProjectFaviconEntry>();
    const loadV2Started = deferred();
    const loadV2 = deferred<string | null>();
    const loadV3Started = deferred();
    const loadV3 = deferred<string | null>();
    const urlV2 = url.replace("vabc", "v2");
    const urlV3 = url.replace("vabc", "v3");
    const warmCache = createProjectFaviconCache({
      storage: {
        list: async () => [...warmRecords.values()],
        put: async (k, entry) => {
          warmRecords.set(k, entry);
        },
        remove: async (k, entry) => {
          if (entry.environmentId === otherTarget.environmentId) {
            otherRemoveStarted.resolve();
            await blockOtherRemove.promise;
          }
          warmRecords.delete(k);
        },
      },
      load: async (requestedUrl) => {
        if (requestedUrl === urlV2) {
          loadV2Started.resolve();
          return await loadV2.promise;
        }
        if (requestedUrl === urlV3) {
          loadV3Started.resolve();
          return await loadV3.promise;
        }
        return image;
      },
    });

    await warmCache.resolve(target, url, signal());
    await warmCache.resolve(otherTarget, url, signal());
    await warmCache.flush();

    const updatingResolve = warmCache.resolve(target, urlV2, signal());
    await loadV2Started.promise;
    const updatingReject = warmCache.resolve(target, urlV3, signal());
    await loadV3Started.promise;

    const clearOther = warmCache.clearEnvironment(otherTarget.environmentId);
    await otherRemoveStarted.promise;
    const clearTarget = warmCache.clearEnvironment(target.environmentId);

    // Settle both loads while clearTarget is still queued behind clearOther.
    loadV2.resolve("data:image/png;base64,bmV3");
    loadV3.reject(new Error("offline"));
    expect(await updatingResolve).toBeNull();
    expect(await updatingReject).toBeNull();
    expect(warmCache.peek(target)).toBeNull();

    blockOtherRemove.resolve();
    await Promise.all([clearOther, clearTarget]);
    expect(warmRecords.size).toBe(0);
  });

  it("fences cross-instance writes so another instance clearing storage cannot be resurrected", async () => {
    const records = new Map<string, ProjectFaviconEntry>();
    let generation = 0;
    const environments = new Map<EnvironmentId, number>();
    const makeSharedStorage = (): ProjectFaviconStorage => ({
      list: async () => [...records.values()],
      readClearToken: async (environmentId) => ({
        generation,
        environmentRevision: environments.get(environmentId) ?? 0,
      }),
      put: async (key, entry, clearToken) => {
        if (
          clearToken &&
          (clearToken.generation !== generation ||
            clearToken.environmentRevision !== (environments.get(entry.environmentId) ?? 0))
        ) {
          return false;
        }
        records.set(key, entry);
        return true;
      },
      remove: async (key) => {
        records.delete(key);
      },
      clear: async (environmentId) => {
        if (environmentId === undefined) {
          generation += 1;
          environments.clear();
          records.clear();
          return;
        }
        environments.set(environmentId, (environments.get(environmentId) ?? 0) + 1);
        for (const [key, entry] of records) {
          if (entry.environmentId === environmentId) records.delete(key);
        }
      },
    });

    const otherTarget = { environmentId: EnvironmentId.make("other"), cwd: "/other" };
    const loadStarted = deferred();
    const releaseLoad = deferred<string | null>();
    const tabA = createProjectFaviconCache({
      storage: makeSharedStorage(),
      load: async () => image,
    });
    const tabB = createProjectFaviconCache({
      storage: makeSharedStorage(),
      load: async (requestedUrl) => {
        if (requestedUrl === url) {
          loadStarted.resolve();
          return await releaseLoad.promise;
        }
        return image;
      },
    });

    const inFlight = tabB.resolve(target, url, signal());
    await loadStarted.promise;
    const unrelated = tabB.resolve(otherTarget, url.replace("vabc", "v2"), signal());

    await tabA.clearEnvironment(target.environmentId);

    releaseLoad.resolve(image);
    await Promise.all([inFlight, unrelated]);
    await tabB.flush();

    expect(tabB.peek(target)).toBeNull();
    expect(tabB.peek(otherTarget)).toBe(image);

    const reloaded = createProjectFaviconCache({
      storage: makeSharedStorage(),
      load: async () => image,
    });
    expect(await reloaded.resolve(target, null, signal())).toBeNull();
    expect(await reloaded.resolve(otherTarget, null, signal())).toBe(image);
  });
});
