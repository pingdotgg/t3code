import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import { storedImageUse } from "@t3tools/client-runtime/state/assets";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Image } from "expo-image";
import { useEffect, useState } from "react";

import { type AssetUrlState, useImageAssetUrlState } from "../state/assets";
import { useEnvironmentConnection } from "../state/presentation";

/** The image cache's file of an attachment whose `state` has no URL while its environment is away. */
export function useStoredAttachmentImageUri(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  state: AssetUrlState,
): string | null {
  const phase = useEnvironmentConnection(environmentId).connection?.phase;
  const cacheKey =
    environmentId !== null && resource?._tag === "attachment"
      ? assetImageCacheKey(environmentId, resource)
      : undefined;
  const use = cacheKey === undefined ? "none" : storedImageUse(state, phase);
  const [stored, setStored] = useState<{ readonly key: string; readonly uri: string } | null>(null);
  if (use === "none" && stored !== null) setStored(null);
  const lookUpKey = use === "look-up" ? cacheKey : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the native image cache for its file
  useEffect(() => {
    if (lookUpKey === undefined) return;
    let active = true;
    Image.getCachePathAsync(lookUpKey).then(
      (path) => {
        if (!active || !path) return;
        // Both platforms answer with a bare path.
        setStored({ key: lookUpKey, uri: path.startsWith("file:") ? path : `file://${path}` });
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [lookUpKey]);
  return use !== "none" && stored !== null && stored.key === cacheKey ? stored.uri : null;
}

/** An attachment image's URL, or its cached file while its environment is away. */
export function useAttachmentImageUri(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): string | null {
  const state = useImageAssetUrlState(environmentId, resource);
  const storedUri = useStoredAttachmentImageUri(environmentId, resource, state);
  return state._tag === "Success" ? state.url : storedUri;
}
