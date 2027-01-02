import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { PROJECT_FAVICON_MAX_DATA_URL_LENGTH } from "@t3tools/client-runtime/project-favicon-cache";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

const native = vi.hoisted(() => ({
  load: vi.fn(async (_url: string, options: { maxWidth: number; maxHeight: number }) => ({
    width: options.maxWidth,
    height: options.maxHeight,
    release: vi.fn(),
  })),
  write: vi.fn(async () => {}),
  path: vi.fn(async () => "/cache/thumbnail"),
  read: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("expo-image", () => ({
  Image: {
    loadAsync: native.load,
    writeToCacheAsync: native.write,
    getCachePathAsync: native.path,
  },
}));
vi.mock("expo-file-system", () => ({
  File: class {
    size = 24_000;
    base64 = native.read;
    delete = native.remove;
  },
}));

import type { MobileDatabase } from "../persistence/mobile-database";
import { downscaleProjectFavicon } from "./projectFaviconDatabaseCache";

const png = "iVBORw0KGgoAAAAA";
const image = { url: "https://remote/icon.png" };

beforeEach(() => {
  vi.clearAllMocks();
  native.read.mockReset().mockResolvedValue(png);
  native.load.mockReset().mockImplementation(async (_url, { maxWidth }) => ({
    width: maxWidth,
    height: maxWidth,
    release: vi.fn(),
  }));
});

describe("mobile project icon thumbnails", () => {
  it("reduces an oversized encoding and deletes temporary thumbnail files", async () => {
    native.read.mockResolvedValueOnce(
      `iVBORw0KGgo${"a".repeat(PROJECT_FAVICON_MAX_DATA_URL_LENGTH)}`,
    );
    const thumbnail = await downscaleProjectFavicon(image, new AbortController().signal);
    expect(thumbnail).toBe(`data:image/png;base64,${png}`);
    expect(native.load.mock.calls.map(([, options]) => options.maxWidth)).toEqual([96, 48]);
    expect(native.remove).toHaveBeenCalledTimes(2);
    for (const call of native.load.mock.results)
      expect((await call.value).release).toHaveBeenCalledOnce();
  });
});

describe("saved project icons at a launch", () => {
  const environmentId = EnvironmentId.make("environment-1");
  const target = { environmentId, cwd: "/repo", faviconPath: null };
  const launch = Promise.withResolvers<void>();
  const load = async () => {
    vi.resetModules();
    const module = await import("./projectFaviconDatabaseCache");
    const entry = { ...target, revision: "1", dataUrl: `data:image/png;base64,${png}` };
    const listCache = vi.fn(() => Effect.succeed([JSON.stringify(entry)]));
    module.attachProjectFaviconDatabase(
      { listCache, removeCache: () => Effect.void } as unknown as MobileDatabase["Service"],
      () => launch.promise,
    );
    return { cache: module.projectFaviconDatabaseCache, listCache, dataUrl: entry.dataUrl };
  };

  it("are read once the live rows are in, unless a clear needs them sooner", async () => {
    const shown = await load();
    void shown.cache.hydrate();
    const icon = shown.cache.resolve(target, null, new AbortController().signal);
    const cleared = await load();
    void cleared.cache.hydrate();

    await cleared.cache.clearEnvironment(environmentId);
    expect(cleared.listCache).toHaveBeenCalledOnce();
    expect(cleared.cache.peek(target)).toBeNull();
    // The other one had the same time to read.
    expect(shown.listCache).not.toHaveBeenCalled();

    launch.resolve();
    expect(await icon).toBe(shown.dataUrl);
    expect(shown.listCache).toHaveBeenCalledOnce();
  });
});
