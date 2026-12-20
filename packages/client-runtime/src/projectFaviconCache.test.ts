import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";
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
const image = "data:image/png;base64,aWNvbg==";
const signal = () => new AbortController().signal;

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

  it("does not return or repopulate icons cleared concurrently with resolve", async () => {
    for (const clear of [
      (cache: ReturnType<typeof createProjectFaviconCache>) =>
        cache.clearEnvironment(target.environmentId),
      (cache: ReturnType<typeof createProjectFaviconCache>) => cache.clearAll(),
    ]) {
      const miss = fixture();
      const [missResolved] = await Promise.all([
        miss.cache.resolve(target, url, signal()),
        clear(miss.cache),
      ]);
      await miss.cache.flush();
      expect(missResolved).toBeNull();
      expect(miss.cache.peek(target)).toBeNull();
      expect(await miss.storage.list()).toHaveLength(0);
      expect(await miss.cache.resolve(target, url, signal())).toBe(image);

      const hit = fixture();
      expect(await hit.cache.resolve(target, url, signal())).toBe(image);
      await hit.cache.flush();
      const [hitResolved] = await Promise.all([
        hit.cache.resolve(target, url, signal()),
        clear(hit.cache),
      ]);
      await hit.cache.flush();
      expect(hitResolved).toBeNull();
      expect(hit.cache.peek(target)).toBeNull();
      expect(await hit.storage.list()).toHaveLength(0);
    }
  });

  it("returns null when clearEnvironment runs during slow hydration", async () => {
    const { storage, load, records } = fixture();
    let releaseHydration!: () => void;
    const hydrationGate = new Promise<void>((resolve) => {
      releaseHydration = resolve;
    });
    const cache = createProjectFaviconCache({
      storage: {
        ...storage,
        list: async () => {
          await hydrationGate;
          return [...records.values()];
        },
      },
      load,
    });
    records.set(getProjectFaviconResourceKey(target.environmentId, target.cwd, null), {
      ...target,
      faviconPath: null,
      revision: "saved",
      dataUrl: image,
    });

    const resolving = cache.resolve(target, url, signal());
    const clearing = cache.clearEnvironment(target.environmentId);
    releaseHydration();
    const [resolved] = await Promise.all([resolving, clearing]);
    await cache.flush();
    expect(resolved).toBeNull();
    expect(cache.peek(target)).toBeNull();
    expect(records.size).toBe(0);
  });

  it("returns null instead of a stale icon when load fails after a concurrent clear", async () => {
    const { storage, load, records } = fixture();
    const cache = createProjectFaviconCache({ storage, load });
    expect(await cache.resolve(target, url, signal())).toBe(image);
    await cache.flush();

    let markLoadStarted!: () => void;
    const loadStarted = new Promise<void>((resolve) => {
      markLoadStarted = resolve;
    });
    let rejectLoad!: (reason?: unknown) => void;
    load.mockImplementationOnce(() => {
      markLoadStarted();
      return new Promise<string>((_, reject) => {
        rejectLoad = reject;
      });
    });

    const urlV2 = url.replace("vabc", "v2");
    const resolving = cache.resolve(target, urlV2, signal());
    await loadStarted;
    const clearing = cache.clearEnvironment(target.environmentId);
    rejectLoad(new Error("offline"));
    const [resolved] = await Promise.all([resolving, clearing]);
    await cache.flush();
    expect(resolved).toBeNull();
    expect(cache.peek(target)).toBeNull();
    expect(records.size).toBe(0);
  });
});
