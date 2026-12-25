import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import { linkLooksSlow } from "@t3tools/client-runtime/clock";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const drawnInFull = new Set<string>();

/** The server makes a small copy of a PNG for a slow link. It is cached apart from the original. */
export function assetImageSource(
  environmentId: EnvironmentId,
  resource: AssetResource,
  uri: string,
  fileRevision?: string,
) {
  const cacheKey = assetImageCacheKey(environmentId, resource, fileRevision);
  const key = cacheKey ?? uri;
  if (linkLooksSlow() && /\.png$/i.test(uri) && !drawnInFull.has(key)) {
    return { uri: `${uri}?preview`, cacheKey: `${key}?preview` };
  }
  drawnInFull.add(key);
  return { uri, ...(cacheKey === undefined ? {} : { cacheKey }) };
}
