import { assetImageCacheKey, pngQuery } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ImageSource } from "expo-image";

export function assetImageSource(
  environmentId: EnvironmentId,
  resource: AssetResource,
  uri: string,
  fileRevision?: string,
): ImageSource {
  const cacheKey = assetImageCacheKey(environmentId, resource, fileRevision);
  const query = pngQuery(environmentId, uri);
  const source = { uri: uri + query };
  return cacheKey === undefined ? source : { ...source, cacheKey: cacheKey + query };
}
