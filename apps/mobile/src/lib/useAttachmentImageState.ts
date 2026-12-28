import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Image as ExpoImage } from "expo-image";

import { type AssetUrlState, useImageAssetUrlState } from "../state/assets";
import { canUseAttachmentDiskCache, useCachedAssetImageUri } from "./assetImageSource";

const defaultGetCachePathAsync = (cacheKey: string) => ExpoImage.getCachePathAsync(cacheKey);

/**
 * Resolves an attachment image's signed URL, falling back to its disk-cached file while offline
 * or reconnecting and clearing the fallback only on a connected host refusal.
 */
export function useAttachmentImageState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  options?: {
    readonly diskCache?: boolean;
  },
): { readonly state: AssetUrlState; readonly uri: string | null } {
  const state = useImageAssetUrlState(environmentId, resource);
  const cachedUri = useCachedAssetImageUri(
    environmentId,
    resource,
    canUseAttachmentDiskCache(environmentId, resource, state, options?.diskCache),
    defaultGetCachePathAsync,
  );
  return {
    state,
    uri: state._tag === "Success" ? state.url : cachedUri,
  };
}
