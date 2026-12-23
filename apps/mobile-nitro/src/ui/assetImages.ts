import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { AssetUrlState } from "@t3tools/client-runtime/state/assets";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { ImageLoader } from "nitro-ui-renderer/hybrids";
import { useLayoutEffect } from "react";

import { imageStore } from "../connection/cache.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { isImage } from "../connection/imageStore.ts";
import { useInspectorPane } from "../navigation/splitView.ts";
import { environmentCatalog } from "../state/environmentCatalog.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { inspectAsset } from "../state/assets.ts";
import { downloadImage, imageLoaderFor } from "./RemoteImage.tsx";
import { confirmStoredImage, type StoredImage } from "./storedImage.ts";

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

clearWhenEnvironmentRemoved((environmentId) => {
  for (const image of images) {
    if (image.environmentId === environmentId) imageByKey.delete(image.key);
  }
  scheduleFree();
});

const isRegistered = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.has(environmentId);

function assetImage(environmentId: EnvironmentId, key: string, url: string): AssetImage {
  const known = imageByKey.get(key);
  // As by URL, what is not here yet, or is no image, is asked for again with its next URL.
  if (known !== undefined && (known.source.isImage || known.source.url === url)) {
    known.source.url = url;
    return known;
  }
  const source = { url, loading: false, bytes: 0, isImage: false };
  const loader = new ImageLoader(
    async () => {
      source.loading = true;
      try {
        const bytes = await imageStore.load(
          environmentId,
          key,
          () => downloadImage(source.url),
          () => isRegistered(environmentId),
        );
        source.bytes = bytes.byteLength + DECODED_BYTES;
        source.isImage = isImage(bytes);
        return bytes;
      } finally {
        source.loading = false;
        scheduleFree();
      }
    },
    { allowCaching: true },
  );
  const image = { environmentId, key, loader, source, views: 0, unseenSince: performance.now() };
  images.add(image);
  imageByKey.set(key, image);
  return image;
}

// Past this the socket is slower than the download that the stored file would save.
const CONFIRM_TIMEOUT_MS = 1_000;

/**
 * The file that a thread's image left on the phone, for a full-screen viewer to load in place of
 * downloading the original a second time. For the revision `state` names, and answered from
 * memory. `confirmStoredAssetImage` says whether the viewer may load it.
 */
export function storedAssetImage(
  environmentId: EnvironmentId,
  resource: AssetResource,
  state: AssetUrlState,
): StoredImage | undefined {
  if (state._tag !== "Success") return undefined;
  const key = assetImageCacheKey(environmentId, resource, state.fileRevision);
  const file = key === undefined ? undefined : imageStore.storedFile(environmentId, key);
  if (key === undefined || file === undefined) return undefined;
  // Without a revision such a file has no key at all.
  return { ...file, key, mutable: assetImageCacheKey(environmentId, resource) === undefined };
}

/**
 * {@link confirmStoredImage} against the environment: one question to the host for a file that
 * can change. The thread's own URL stays as it is, for the viewer to load when this says null.
 */
export function confirmStoredAssetImage(
  environmentId: EnvironmentId,
  resource: AssetResource,
  stored: StoredImage,
): Promise<string | null> {
  return confirmStoredImage(stored, async () => {
    const fresh = await inspectAsset(environmentId, resource, CONFIRM_TIMEOUT_MS);
    return fresh === null
      ? undefined
      : assetImageCacheKey(environmentId, resource, fresh.fileRevision);
  });
}

function holdImage(image: AssetImage) {
  image.views += 1;
  return () => {
    image.views -= 1;
    image.unseenSince = performance.now();
    scheduleFree();
  };
}

/**
 * The loader of an environment's image, null until it has a URL. An image whose content has a key
 * stays on the phone as a file and leaves the memory after its last view. Others load by URL.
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
  const key =
    asset === null ? undefined : assetImageCacheKey(environmentId, resource, asset.fileRevision);
  const image =
    asset === null || key === undefined ? null : assetImage(environmentId, key, asset.url);
  // Before the next task, so an image that a view has just taken is never freed.
  useLayoutEffect(() => (image === null ? undefined : holdImage(image)), [image]);
  if (asset === null) return null;
  return image === null ? imageLoaderFor(asset.url) : image.loader;
}
