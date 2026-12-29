import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import {
  type AssetAuthorizationOutcome,
  createStoredImageRefusals,
} from "@t3tools/client-runtime/state/assets";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { imageStore } from "../connection/cache.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";

type RefusalListener = (environmentId: EnvironmentId, key: string) => void;

const refusalListeners = new Set<RefusalListener>();

export const storedAttachmentImageRefusals = createStoredImageRefusals();

clearWhenEnvironmentRemoved((environmentId) => {
  storedAttachmentImageRefusals.clearEnvironment(environmentId);
});

export function onStoredAttachmentImageRefused(listener: RefusalListener): () => void {
  refusalListeners.add(listener);
  return () => {
    refusalListeners.delete(listener);
  };
}

export function observeStoredAttachmentImageAuthorization(input: {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
}): ((outcome: AssetAuthorizationOutcome | "ignore") => void) | undefined {
  if (input.resource._tag !== "attachment") return undefined;
  const key = assetImageCacheKey(input.environmentId, input.resource);
  if (key === undefined) return undefined;
  return storedAttachmentImageRefusals.begin(input.environmentId, key, () => {
    for (const listener of refusalListeners) {
      listener(input.environmentId, key);
    }
    void imageStore.remove(input.environmentId, key);
  });
}
