import { useAtomValue } from "@effect/atom-react";
import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import {
  type AssetUrlState,
  createStoredImageRefusals,
  storedImageUse,
} from "@t3tools/client-runtime/state/assets";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ImageLoader } from "nitro-ui-renderer/hybrids";
import { useEffect, useLayoutEffect, useReducer, useState } from "react";

import { imageStore } from "../connection/cache.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { isImage } from "../connection/imageStore.ts";
import { useInspectorPane } from "../navigation/splitView.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import { NO_CONNECTION_PHASE_ATOM } from "../state/assets.ts";
import { environmentCatalog } from "../state/environmentCatalog.ts";
import { environmentPresentations } from "../state/environments.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { downloadImage, imageLoaderFor } from "./RemoteImage.tsx";

// Below this, images stay after their last view, so that they come back at once.
const MAX_BYTES_IN_MEMORY = 64 * 1024 * 1024;
// About what the picture takes that a loader decodes from its file for the width of a phone.
const DECODED_BYTES = 1024 * 1024;
const MIN_UNSEEN_MS = 1_000;

interface AssetImage {
  readonly environmentId: EnvironmentId;
  readonly key: string;
  readonly loader: ImageLoader;
  /** Apart from the loader: native code keeps the callback that uses it, and with it the loader. */
  readonly source: { url: string; loading: boolean; bytes: number; isImage: boolean };
  views: number;
  unseenSince: number;
}

/** Every loader that is not disposed, also one that another took the place of. */
const images = new Set<AssetImage>();
const imageByKey = new Map<string, AssetImage>();
const refusedImages = createStoredImageRefusals();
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

function evictStoredImage(environmentId: EnvironmentId, key: string) {
  const known = imageByKey.get(key);
  if (known !== undefined) {
    imageByKey.delete(key);
    scheduleFree();
  }
  void imageStore.remove(environmentId, key);
}

clearWhenEnvironmentRemoved((environmentId) => {
  for (const image of images) {
    if (image.environmentId === environmentId) imageByKey.delete(image.key);
  }
  refusedImages.clearEnvironment(environmentId);
  scheduleFree();
});

const isRegistered = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.has(environmentId);

function addImage(
  environmentId: EnvironmentId,
  key: string,
  source: AssetImage["source"],
  load: () => Promise<ArrayBuffer>,
): AssetImage {
  const image = {
    environmentId,
    key,
    loader: new ImageLoader(load, { allowCaching: true }),
    source,
    views: 0,
    unseenSince: performance.now(),
  };
  images.add(image);
  imageByKey.set(key, image);
  return image;
}

function assetImage(environmentId: EnvironmentId, key: string, url: string): AssetImage {
  const known = imageByKey.get(key);
  // As by URL, what is not here yet, or is no image, is asked for again with its next URL.
  if (known !== undefined && (known.source.isImage || known.source.url === url)) {
    known.source.url = url;
    return known;
  }
  const source = { url, loading: false, bytes: 0, isImage: false };
  return addImage(environmentId, key, source, async () => {
    source.loading = true;
    try {
      const bytes = await imageStore.load(
        environmentId,
        key,
        () => downloadImage(source.url),
        () => isRegistered(environmentId) && !refusedImages.isRefused(key),
      );
      source.bytes = bytes.byteLength + DECODED_BYTES;
      source.isImage = isImage(bytes);
      return bytes;
    } finally {
      source.loading = false;
      scheduleFree();
    }
  });
}

/** An image already here, for a view without a URL to load it from. */
function loadedImage(key: string): AssetImage | null {
  const known = imageByKey.get(key);
  return known?.source.isImage === true ? known : null;
}

/** Puts the stored file of `key` in memory, if there is one. */
async function restoreImage(environmentId: EnvironmentId, key: string): Promise<boolean> {
  const bytes = await imageStore.read(environmentId, key);
  if (bytes === undefined || !isRegistered(environmentId) || refusedImages.isRefused(key)) {
    return false;
  }
  if (loadedImage(key) === null) {
    const source = {
      url: "",
      loading: false,
      bytes: bytes.byteLength + DECODED_BYTES,
      isImage: true,
    };
    addImage(environmentId, key, source, async () => bytes);
    scheduleFree();
  }
  return true;
}

function holdImage(image: AssetImage) {
  image.views += 1;
  return () => {
    image.views -= 1;
    image.unseenSince = performance.now();
    scheduleFree();
  };
}

export function clearStoredAttachmentImageRefusal(
  environmentId: EnvironmentId,
  resource: AssetResource,
): void {
  if (resource._tag !== "attachment") return;
  const key = assetImageCacheKey(environmentId, resource);
  if (key !== undefined) refusedImages.clear(key);
}

/** Evaluates stored-image access outside React, keeping refusal tracking in sync. */
export function storedAttachmentImageUse(
  environmentId: EnvironmentId,
  resource: AssetResource,
  state: AssetUrlState,
): "look-up" | "keep" | "none" {
  if (resource._tag !== "attachment") return "none";
  const key = assetImageCacheKey(environmentId, resource);
  if (key === undefined) return "none";
  const connectionPhase = appAtomRegistry.get(
    environmentPresentations.connectionPhaseAtom(environmentId),
  );
  const refused = refusedImages.sync(environmentId, key, state, connectionPhase, () =>
    evictStoredImage(environmentId, key),
  );
  return storedImageUse(state, connectionPhase, refused);
}

async function copyStoredImageKey(
  environmentId: EnvironmentId,
  key: string,
): Promise<{ readonly url: string; readonly dispose: () => void } | null> {
  if (refusedImages.isRefused(key)) return null;
  const storedPath = await imageStore.locatePath(environmentId, key);
  if (storedPath === undefined || !isRegistered(environmentId) || refusedImages.isRefused(key)) {
    return null;
  }
  const copyPath = `image-previews/${randomUUID()}`;
  const url = await t3Platform()
    .copyCacheFile(storedPath, copyPath)
    .catch(() => null);
  if (url === null) return null;
  const dispose = () => {
    void t3Platform()
      .removeCacheFiles(copyPath)
      .catch(() => undefined);
  };
  if (refusedImages.isRefused(key)) {
    dispose();
    return null;
  }
  return { url, dispose };
}

/**
 * Copies a cached attachment image to a temporary file URL for full-screen preview while the host
 * is away and has not refused it. Call `dispose` once the preview closes.
 */
export async function copyStoredAttachmentImageUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
): Promise<{ readonly url: string; readonly dispose: () => void } | null> {
  if (resource._tag !== "attachment") return null;
  const key = assetImageCacheKey(environmentId, resource);
  if (key === undefined) return null;
  return copyStoredImageKey(environmentId, key);
}

/**
 * A temporary file URL for a cached attachment image shown in full-screen preview while its
 * environment is away, removed when the preview closes or the live URL arrives.
 */
export function useStoredAttachmentImageUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
  state: AssetUrlState,
): string | null {
  const asset = state._tag === "Success" ? state : null;
  const key =
    resource._tag === "attachment" ? assetImageCacheKey(environmentId, resource) : undefined;
  const mayUseStored = asset === null && key !== undefined;
  const connectionPhase = useAtomValue(
    mayUseStored
      ? environmentPresentations.connectionPhaseAtom(environmentId)
      : NO_CONNECTION_PHASE_ATOM,
  );
  const refused =
    key !== undefined
      ? refusedImages.sync(environmentId, key, state, connectionPhase, () =>
          evictStoredImage(environmentId, key),
        )
      : false;
  const storedUse = mayUseStored ? storedImageUse(state, connectionPhase, refused) : "none";
  const [stored, setStored] = useState<{ readonly key: string; readonly url: string } | null>(null);
  if (storedUse === "none" && stored !== null) setStored(null);
  const lookUpKey =
    storedUse === "look-up" || (storedUse === "keep" && stored !== null && stored.key === key)
      ? key
      : undefined;
  useEffect(() => {
    if (lookUpKey === undefined) return;
    let active = true;
    let dispose: (() => void) | undefined;
    void copyStoredImageKey(environmentId, lookUpKey).then((copy) => {
      if (copy === null) return;
      if (!active) {
        copy.dispose();
        return;
      }
      dispose = copy.dispose;
      setStored({ key: lookUpKey, url: copy.url });
    });
    return () => {
      active = false;
      dispose?.();
    };
  }, [environmentId, lookUpKey]);
  return storedUse !== "none" && stored !== null && stored.key === key ? stored.url : null;
}

/**
 * The loader of an environment's image, null until it has a URL. An image whose content has a key
 * stays on the phone as a file and leaves the memory after its last view. Others load by URL. While
 * the environment is away, an attachment without a URL shows from its file.
 */
export function useAssetImageLoader(
  environmentId: EnvironmentId,
  resource: AssetResource,
  state: AssetUrlState | null,
): ImageLoader | null {
  // The React Compiler would keep a loader from an earlier render, which may be freed by now.
  "use no memo";
  // A hidden inspector pane stays mounted but runs no effects, so nothing holds its images. This
  // renders them again when it comes back, which takes a loader before the view asks for one.
  useInspectorPane();
  const asset = state?._tag === "Success" ? state : null;
  const key = assetImageCacheKey(environmentId, resource, asset?.fileRevision);
  const mayUseStored = state !== null && asset === null && resource._tag === "attachment";
  const connectionPhase = useAtomValue(
    mayUseStored
      ? environmentPresentations.connectionPhaseAtom(environmentId)
      : NO_CONNECTION_PHASE_ATOM,
  );
  const refused =
    state !== null && key !== undefined && resource._tag === "attachment"
      ? refusedImages.sync(environmentId, key, state, connectionPhase, () =>
          evictStoredImage(environmentId, key),
        )
      : false;
  const storedUse = mayUseStored ? storedImageUse(state, connectionPhase, refused) : "none";
  const image =
    key === undefined
      ? null
      : asset !== null
        ? assetImage(environmentId, key, asset.url)
        : storedUse === "none"
          ? null
          : loadedImage(key);
  const [, showRestored] = useReducer((count: number) => count + 1, 0);
  const restoreKey = storedUse === "look-up" && image === null ? key : undefined;
  useEffect(() => {
    if (restoreKey === undefined) return;
    let active = true;
    void restoreImage(environmentId, restoreKey).then((restored) => {
      if (active && restored) showRestored();
    });
    return () => {
      active = false;
    };
  }, [environmentId, restoreKey]);
  // Before the next task, so an image that a view has just taken is never freed.
  useLayoutEffect(() => (image === null ? undefined : holdImage(image)), [image]);
  if (image !== null) return image.loader;
  return asset === null ? null : imageLoaderFor(asset.url);
}
