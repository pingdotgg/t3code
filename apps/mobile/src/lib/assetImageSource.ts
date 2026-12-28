import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ImageSource } from "expo-image";
import { useEffect, useState } from "react";

export function assetImageSource(
  environmentId: EnvironmentId,
  resource: AssetResource,
  uri: string,
  fileRevision?: string,
): ImageSource {
  const cacheKey = assetImageCacheKey(environmentId, resource, fileRevision);
  return cacheKey === undefined ? { uri } : { uri, cacheKey };
}

/** Finds an attachment's disk-cached image after a reconnect leaves URL minting unavailable. */
export function useCachedAssetImageUri(
  environmentId: EnvironmentId,
  resource: AssetResource,
  enabled: boolean,
  getCachePathAsync: (cacheKey: string) => Promise<string | null>,
): string | null {
  const [cached, setCached] = useState<{ key: string | null; uri: string | null }>({
    key: null,
    uri: null,
  });
  const cacheKey = assetImageCacheKey(environmentId, resource);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronize the mounted hook with the native image cache lookup
  useEffect(() => {
    if (!enabled || cacheKey === undefined) return;
    let active = true;
    void getCachePathAsync(cacheKey).then((path) => {
      if (active) setCached({ key: cacheKey, uri: path });
    });
    return () => {
      active = false;
    };
  }, [cacheKey, enabled, getCachePathAsync]);
  return enabled && cached.key === cacheKey ? cached.uri : null;
}
