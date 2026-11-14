import { assetImageCacheKey } from "@t2code/client-runtime/state/asset-image-cache-key";
import type { AssetResource } from "@t2code/contracts/assets";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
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
