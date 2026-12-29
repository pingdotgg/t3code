import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import {
  type AssetAuthorizationOutcome,
  createStoredImageRefusals,
} from "@t3tools/client-runtime/state/assets";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export const storedAttachmentImageRefusals = createStoredImageRefusals();

export function observeStoredAttachmentImageAuthorization(input: {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
}): ((outcome: AssetAuthorizationOutcome | "ignore") => void) | undefined {
  if (input.resource._tag !== "attachment") return undefined;
  const cacheKey = assetImageCacheKey(input.environmentId, input.resource);
  if (cacheKey === undefined) return undefined;
  return storedAttachmentImageRefusals.begin(input.environmentId, cacheKey);
}

export function clearStoredAttachmentImageRefusalsForEnvironment(
  environmentId: EnvironmentId,
): void {
  storedAttachmentImageRefusals.clearEnvironment(environmentId);
}
