import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ImageSource } from "expo-image";
import { useEffect, useState } from "react";

import type { AssetUrlState } from "../state/asset-url-state";

export function assetImageSource(
  environmentId: EnvironmentId,
  resource: AssetResource,
  uri: string,
  fileRevision?: string,
): ImageSource {
  const cacheKey = assetImageCacheKey(environmentId, resource, fileRevision);
  return cacheKey === undefined ? { uri } : { uri, cacheKey };
}

export function normalizeCachedImageUri(path: string | null): string | null {
  if (!path) return null;
  return path.startsWith("file:") ? path : `file://${path}`;
}

export function canUseAttachmentDiskCache(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  state: AssetUrlState,
  diskCache = true,
): boolean {
  return (
    diskCache &&
    environmentId !== null &&
    resource !== null &&
    resource._tag === "attachment" &&
    (state._tag === "Loading" || (state._tag === "Failure" && state.reason === "disconnected"))
  );
}

/** Finds an attachment's disk-cached image after a reconnect leaves URL minting unavailable. */
export function useCachedAssetImageUri(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  enabled: boolean,
  getCachePathAsync: (cacheKey: string) => Promise<string | null>,
): string | null {
  const [cached, setCached] = useState<{ key: string | null; uri: string | null }>({
    key: null,
    uri: null,
  });
  const cacheKey =
    environmentId !== null && resource !== null
      ? assetImageCacheKey(environmentId, resource)
      : undefined;
  if ((!enabled || cacheKey === undefined) && (cached.key !== null || cached.uri !== null)) {
    setCached({ key: null, uri: null });
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronize the mounted hook with the native image cache lookup
  useEffect(() => {
    if (!enabled || cacheKey === undefined) return;
    let active = true;
    void getCachePathAsync(cacheKey)
      .then((path) => {
        if (active) setCached({ key: cacheKey, uri: normalizeCachedImageUri(path) });
      })
      .catch(() => {
        if (active) setCached({ key: cacheKey, uri: null });
      });
    return () => {
      active = false;
    };
  }, [cacheKey, enabled, getCachePathAsync]);
  return enabled && cacheKey !== undefined && cached.key === cacheKey ? cached.uri : null;
}
