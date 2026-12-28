import { useAtomValue } from "@effect/atom-react";
import type { AssetUrlState } from "@t3tools/client-runtime/state/assets";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ImageLoader } from "nitro-ui-renderer/hybrids";
import { useEffect, useLayoutEffect, useState } from "react";

import { imageStore } from "../connection/cache.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { useInspectorPane } from "../navigation/splitView.ts";
import { NO_CONNECTION_PHASE_ATOM } from "../state/assets.ts";
import { environmentCatalog } from "../state/environmentCatalog.ts";
import { environmentPresentations } from "../state/environments.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { createAssetImageCache, offlineAssetImageCacheKey } from "./assetImageCache.ts";
import { downloadImage, imageLoaderFor } from "./RemoteImage.tsx";

const isRegistered = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.has(environmentId);

const assetImages = createAssetImageCache({
  loadStored: imageStore.load,
  downloadImage,
  createLoader: (load) => new ImageLoader(load, { allowCaching: true }),
  isRegistered,
});

clearWhenEnvironmentRemoved(assetImages.clearEnvironment);

/**
 * The loader of an environment's image. Attachment images can reuse a disk cache while offline
 * or reconnecting, while other images wait for a freshly authorized URL.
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
  const connectionPhase = useAtomValue(
    state?._tag === "Failure" && resource._tag === "attachment"
      ? environmentPresentations.connectionPhaseAtom(environmentId)
      : NO_CONNECTION_PHASE_ATOM,
  );
  const offlineKey = offlineAssetImageCacheKey(environmentId, resource, state, connectionPhase);
  const hasKnownOffline =
    offlineKey !== undefined && assetImages.getLoaded(offlineKey) !== undefined;
  const [diskCached, setDiskCached] = useState<{
    readonly key: string;
    readonly bytes: ArrayBuffer;
  } | null>(null);
  if ((offlineKey === undefined || hasKnownOffline) && diskCached !== null) {
    setDiskCached(null);
  }
  useEffect(() => {
    if (offlineKey === undefined || hasKnownOffline) return;
    let active = true;
    void imageStore
      .read(environmentId, offlineKey)
      .then((bytes) => {
        if (!active) return;
        setDiskCached(bytes === undefined ? null : { key: offlineKey, bytes });
      })
      .catch(() => {
        if (active) setDiskCached(null);
      });
    return () => {
      active = false;
    };
  }, [environmentId, hasKnownOffline, offlineKey]);
  const image = assetImages.resolve({
    environmentId,
    resource,
    state,
    connectionPhase,
    diskCached,
  });
  // Before the next task, so an image that a view has just taken is never freed.
  useLayoutEffect(() => (image === null ? undefined : assetImages.hold(image)), [image]);
  return image ? image.loader : asset ? imageLoaderFor(asset.url) : null;
}
