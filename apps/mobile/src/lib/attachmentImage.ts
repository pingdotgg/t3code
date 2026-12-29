import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import { storedImageUse } from "@t3tools/client-runtime/state/assets";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Image } from "expo-image";
import { useEffect, useState } from "react";

import { type AssetUrlState, useImageAssetUrlState } from "../state/assets";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentPresentations, useEnvironmentConnection } from "../state/presentation";
import {
  observeStoredAttachmentImageAuthorization,
  storedAttachmentImageRefusals,
} from "./storedAttachmentImageRefusals";

// Both platforms answer with a bare path.
const toFileUri = (path: string) => (path.startsWith("file:") ? path : `file://${path}`);

/**
 * Begins tracking a fresh attachment URL authorization request (e.g. full-screen preview refresh).
 * Only the settled outcome of that request may record or clear a refusal.
 */
export function beginStoredAttachmentImageAuthorization(
  environmentId: EnvironmentId,
  resource: AssetResource,
) {
  return observeStoredAttachmentImageAuthorization({ environmentId, resource });
}

/**
 * Looks up the native image cache file for an attachment whose remote URL could not be refreshed,
 * only while the host is away and has not refused it.
 */
export async function readStoredAttachmentImageUri(
  environmentId: EnvironmentId,
  resource: AssetResource,
): Promise<string | null> {
  if (resource._tag !== "attachment") return null;
  const cacheKey = assetImageCacheKey(environmentId, resource);
  if (cacheKey === undefined) return null;
  const phase = appAtomRegistry.get(environmentPresentations.connectionAtom(environmentId))?.phase;
  if (
    storedImageUse(
      { _tag: "Failure" },
      phase,
      storedAttachmentImageRefusals.isRefused(cacheKey),
    ) === "none"
  ) {
    return null;
  }
  const path = await Image.getCachePathAsync(cacheKey).catch(() => null);
  if (!path || storedAttachmentImageRefusals.isRefused(cacheKey)) return null;
  return toFileUri(path);
}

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
  const refused = cacheKey !== undefined && storedAttachmentImageRefusals.isRefused(cacheKey);
  const use = cacheKey === undefined ? "none" : storedImageUse(state, phase, refused);
  const [stored, setStored] = useState<{ readonly key: string; readonly uri: string } | null>(null);
  if (use === "none" && stored !== null) setStored(null);
  const lookUpKey = use === "look-up" ? cacheKey : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the native image cache for its file
  useEffect(() => {
    if (lookUpKey === undefined) return;
    let active = true;
    Image.getCachePathAsync(lookUpKey).then(
      (path) => {
        if (!active || !path || storedAttachmentImageRefusals.isRefused(lookUpKey)) return;
        setStored({ key: lookUpKey, uri: toFileUri(path) });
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
