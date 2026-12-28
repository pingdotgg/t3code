import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { AssetResource } from "@t3tools/contracts/assets";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { createAssetImageCache, offlineAssetImageCacheKey } from "./assetImageCache.ts";

// Minimal PNG header bytes recognized by `isImage`.
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).buffer;
const envId = EnvironmentId.make("env-nitro-images");

function setup() {
  const diskFiles = new Map<string, ArrayBuffer>();
  const downloadImage = vi.fn<(url: string) => Promise<ArrayBuffer>>().mockResolvedValue(PNG_BYTES);
  const createdLoaders: Array<{
    readonly loadImage: () => Promise<ArrayBuffer>;
    dispose: () => void;
    disposed: boolean;
  }> = [];

  const cache = createAssetImageCache({
    loadStored: async (environmentId, key, download) => {
      const stored = diskFiles.get(`${environmentId}:${key}`);
      if (stored !== undefined) return stored;
      const bytes = await download();
      diskFiles.set(`${environmentId}:${key}`, bytes);
      return bytes;
    },
    downloadImage,
    createLoader: (load) => {
      const loader = {
        loadImage: load,
        disposed: false,
        dispose() {
          loader.disposed = true;
        },
      };
      createdLoaders.push(loader);
      return loader;
    },
    isRegistered: () => true,
  });

  return { cache, diskFiles, downloadImage, createdLoaders };
}

describe("offlineAssetImageCacheKey & createAssetImageCache", () => {
  it("returns null immediately when state is null without allocating a loader", () => {
    const { cache, createdLoaders } = setup();
    const resource: AssetResource = { _tag: "attachment", attachmentId: "non-image-file" };

    expect(offlineAssetImageCacheKey(envId, resource, null, "offline")).toBeUndefined();
    expect(
      cache.resolve({
        environmentId: envId,
        resource,
        state: null,
        connectionPhase: "offline",
      }),
    ).toBeNull();
    expect(createdLoaders).toHaveLength(0);
  });

  it("returns null on an offline cache miss without allocating a loader or calling fetch", () => {
    const { cache, downloadImage, createdLoaders } = setup();
    const resource: AssetResource = { _tag: "attachment", attachmentId: "evicted-offline" };

    const entry = cache.resolve({
      environmentId: envId,
      resource,
      state: { _tag: "Failure" },
      connectionPhase: "offline",
      diskCached: null,
    });

    expect(entry).toBeNull();
    expect(createdLoaders).toHaveLength(0);
    expect(downloadImage).not.toHaveBeenCalled();
  });

  it("loads a disk-cached attachment offline, keeps it while Loading during reconnect, and drops it on connected refusal", async () => {
    const { cache, downloadImage } = setup();
    const resource: AssetResource = { _tag: "attachment", attachmentId: "cached-on-disk" };
    const cacheKey = assetImageCacheKey(envId, resource)!;

    // Before disk read completes: null.
    expect(
      cache.resolve({
        environmentId: envId,
        resource,
        state: { _tag: "Failure" },
        connectionPhase: "offline",
        diskCached: null,
      }),
    ).toBeNull();

    // After disk read confirms cached bytes: returns a disk-backed loader without downloading.
    const offlineEntry = cache.resolve({
      environmentId: envId,
      resource,
      state: { _tag: "Failure" },
      connectionPhase: "offline",
      diskCached: { key: cacheKey, bytes: PNG_BYTES },
    });
    expect(offlineEntry).not.toBeNull();
    expect(await offlineEntry!.loader.loadImage()).toBe(PNG_BYTES);
    expect(downloadImage).not.toHaveBeenCalled();

    // Reconnecting transitions to connected + Loading: keep the same cached loader without blinking.
    const reconnectingEntry = cache.resolve({
      environmentId: envId,
      resource,
      state: { _tag: "Loading" },
      connectionPhase: "connected",
    });
    expect(reconnectingEntry).toBe(offlineEntry);

    // Connected refusal drops the cached loader.
    const refusedEntry = cache.resolve({
      environmentId: envId,
      resource,
      state: { _tag: "Failure" },
      connectionPhase: "connected",
    });
    expect(refusedEntry).toBeNull();
  });

  it("preserves an already-loaded image's URL when another view resolves offline", async () => {
    const { cache, diskFiles, downloadImage } = setup();
    const resource: AssetResource = { _tag: "attachment", attachmentId: "preserve-url" };
    const signedUrl = "https://host.example/api/assets/preserve-url.png";
    const cacheKey = assetImageCacheKey(envId, resource)!;

    const onlineEntry = cache.resolve({
      environmentId: envId,
      resource,
      state: { _tag: "Success", url: signedUrl, expiresAt: 4_102_444_800_000 },
      connectionPhase: "connected",
    });
    expect(onlineEntry).not.toBeNull();
    await onlineEntry!.loader.loadImage();
    expect(downloadImage).toHaveBeenCalledWith(signedUrl);

    // Another view mounts offline and also tries getOrCreate(..., "") directly: URL stays intact.
    const offlineEntry = cache.resolve({
      environmentId: envId,
      resource,
      state: { _tag: "Failure" },
      connectionPhase: "offline",
    });
    expect(offlineEntry).toBe(onlineEntry);
    expect(cache.getOrCreate(envId, cacheKey, "")).toBe(onlineEntry);
    expect(onlineEntry!.source.url).toBe(signedUrl);

    // If re-invoked after disk eviction, the loader still has the real URL, never "".
    diskFiles.clear();
    downloadImage.mockClear();
    await offlineEntry!.loader.loadImage();
    expect(downloadImage).toHaveBeenCalledWith(signedUrl);
  });
});
