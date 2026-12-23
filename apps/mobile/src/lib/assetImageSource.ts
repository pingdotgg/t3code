import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import type { ImageSource } from "expo-image";

export function assetImageSource(
  environmentId: EnvironmentId,
  resource: AssetResource,
  uri: string,
  fileRevision?: string,
): ImageSource {
  const cacheKey = assetImageCacheKey(environmentId, resource, fileRevision);
  return cacheKey === undefined ? { uri } : { uri, cacheKey };
}
