import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { AssetUrlState } from "@t3tools/client-runtime/state/assets";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { isImage } from "../connection/imageStore.ts";

// Below this, images stay after their last view, so that they come back at once.
const MAX_BYTES_IN_MEMORY = 64 * 1024 * 1024;
// About what the picture takes that a loader decodes from its file for the width of a phone.
const DECODED_BYTES = 1024 * 1024;
const MIN_UNSEEN_MS = 1_000;

export interface DisposableImageLoader {
  dispose(): void;
}

export interface AssetImageEntry<Loader extends DisposableImageLoader> {
  readonly environmentId: EnvironmentId;
  readonly key: string;
  readonly loader: Loader;
  /** Apart from the loader: native code keeps the callback that uses it, and with it the loader. */
  readonly source: { url: string; loading: boolean; bytes: number; isImage: boolean };
  views: number;
  unseenSince: number;
}

export interface AssetImageCacheBackend<Loader extends DisposableImageLoader> {
  readonly loadStored: (
    environmentId: EnvironmentId,
    key: string,
    download: () => Promise<ArrayBuffer>,
    mayStay: () => boolean,
  ) => Promise<ArrayBuffer>;
  readonly downloadImage: (url: string) => Promise<ArrayBuffer>;
  readonly createLoader: (load: () => Promise<ArrayBuffer>) => Loader;
  readonly isRegistered: (environmentId: EnvironmentId) => boolean;
}

/**
 * The disk-cache key for an attachment image when no signed URL is available yet.
 * Returns undefined when loading is explicitly disabled (`state === null`), when a signed URL
 * is present, or when the connected host has refused the asset.
 */
export function offlineAssetImageCacheKey(
  environmentId: EnvironmentId,
  resource: AssetResource,
  state: AssetUrlState | null,
  connectionPhase: EnvironmentConnectionPhase | undefined,
): string | undefined {
  if (state === null || state._tag === "Success" || resource._tag !== "attachment") {
    return undefined;
  }
  if (state._tag === "Failure" && connectionPhase === "connected") {
    return undefined;
  }
  return assetImageCacheKey(environmentId, resource);
}

export function createAssetImageCache<Loader extends DisposableImageLoader>(
  backend: AssetImageCacheBackend<Loader>,
) {
  /** Every loader that is not disposed, also one that another took the place of. */
  const images = new Set<AssetImageEntry<Loader>>();
  const imageByKey = new Map<string, AssetImageEntry<Loader>>();
  let freeTimer: ReturnType<typeof setTimeout> | undefined;

  /** Garbage collection comes too late for this: a loader holds its file and its decoded picture. */
  function freeUnseenImages() {
    freeTimer = undefined;
    const now = performance.now();
    let bytes = 0;
    for (const image of images) if (image.views > 0) bytes += image.source.bytes;
    for (const image of [...images].sort((a, b) => b.unseenSince - a.unseenSince)) {
      if (image.views > 0 || image.source.loading) continue;
      bytes += image.source.bytes;
      const isCurrent = imageByKey.get(image.key) === image;
      if (isCurrent && image.source.bytes > 0 && bytes <= MAX_BYTES_IN_MEMORY) continue;
      // Its last view may still be on its way off the screen, and must not ask a disposed loader.
      if (now - image.unseenSince < MIN_UNSEEN_MS) {
        scheduleFree();
        continue;
      }
      images.delete(image);
      if (isCurrent) imageByKey.delete(image.key);
      image.loader.dispose();
    }
  }

  function scheduleFree() {
    freeTimer ??= setTimeout(freeUnseenImages, MIN_UNSEEN_MS);
  }

  function clearEnvironment(environmentId: EnvironmentId) {
    for (const image of images) {
      if (image.environmentId === environmentId) imageByKey.delete(image.key);
    }
    scheduleFree();
  }

  function getLoaded(key: string): AssetImageEntry<Loader> | undefined {
    const known = imageByKey.get(key);
    return known?.source.isImage === true ? known : undefined;
  }

  function getOrCreate(
    environmentId: EnvironmentId,
    key: string,
    url: string,
  ): AssetImageEntry<Loader> {
    const known = imageByKey.get(key);
    // As by URL, what is not here yet, or is no image, is asked for again with its next URL.
    if (known !== undefined && (known.source.isImage || known.source.url === url)) {
      if (url !== "") known.source.url = url;
      return known;
    }
    const source = { url, loading: false, bytes: 0, isImage: false };
    const loader = backend.createLoader(async () => {
      source.loading = true;
      try {
        const bytes = await backend.loadStored(
          environmentId,
          key,
          () =>
            source.url === ""
              ? Promise.reject(new Error("Image is not cached offline"))
              : backend.downloadImage(source.url),
          () => backend.isRegistered(environmentId),
        );
        source.bytes = bytes.byteLength + DECODED_BYTES;
        source.isImage = isImage(bytes);
        return bytes;
      } finally {
        source.loading = false;
        scheduleFree();
      }
    });
    const image = { environmentId, key, loader, source, views: 0, unseenSince: performance.now() };
    images.add(image);
    imageByKey.set(key, image);
    return image;
  }

  function getOrCreateCached(
    environmentId: EnvironmentId,
    key: string,
    bytes: ArrayBuffer,
  ): AssetImageEntry<Loader> {
    const known = getLoaded(key);
    if (known !== undefined) return known;
    const source = {
      url: "",
      loading: false,
      bytes: bytes.byteLength + DECODED_BYTES,
      isImage: true,
    };
    const loader = backend.createLoader(async () => bytes);
    const image = { environmentId, key, loader, source, views: 0, unseenSince: performance.now() };
    images.add(image);
    imageByKey.set(key, image);
    return image;
  }

  function resolve(input: {
    readonly environmentId: EnvironmentId;
    readonly resource: AssetResource;
    readonly state: AssetUrlState | null;
    readonly connectionPhase: EnvironmentConnectionPhase | undefined;
    readonly diskCached?: { readonly key: string; readonly bytes: ArrayBuffer } | null;
  }): AssetImageEntry<Loader> | null {
    const asset = input.state?._tag === "Success" ? input.state : null;
    if (asset !== null) {
      const key = assetImageCacheKey(input.environmentId, input.resource, asset.fileRevision);
      return key === undefined ? null : getOrCreate(input.environmentId, key, asset.url);
    }
    const offlineKey = offlineAssetImageCacheKey(
      input.environmentId,
      input.resource,
      input.state,
      input.connectionPhase,
    );
    if (offlineKey === undefined) return null;
    const known = getLoaded(offlineKey);
    if (known !== undefined) return known;
    return input.diskCached?.key === offlineKey
      ? getOrCreateCached(input.environmentId, offlineKey, input.diskCached.bytes)
      : null;
  }

  function hold(image: AssetImageEntry<Loader>) {
    image.views += 1;
    return () => {
      image.views -= 1;
      image.unseenSince = performance.now();
      scheduleFree();
    };
  }

  return { clearEnvironment, getLoaded, getOrCreate, getOrCreateCached, resolve, hold };
}
