import {
  assetImageCacheKey,
  previewQuery,
} from "@t3tools/client-runtime/state/asset-image-cache-key";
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
  const query = previewQuery(environmentId, uri);
  return cacheKey === undefined
    ? { uri: uri + query }
    : { uri: uri + query, cacheKey: cacheKey + query };
}
