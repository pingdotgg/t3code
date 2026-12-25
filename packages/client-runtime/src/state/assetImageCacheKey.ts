import { SOURCE_CONTROL_MEDIA_ASSET, type AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { linkLooksSlow } from "../clock.ts";
import { sourceControlClients } from "../sourceControlClients.ts";

/**
 * Signed URLs change on each mint and reconnect, so a URL-keyed cache misses every time.
 * Content that cannot change caches under its identity, and host files under the revision the
 * server read. Anything else stays keyed by URL.
 */
export function assetImageCacheKey(
  environmentId: EnvironmentId,
  resource: AssetResource,
  fileRevision?: string,
): string | undefined {
  switch (resource._tag) {
    case "attachment":
      return `t3-attachment:${JSON.stringify([environmentId, resource.attachmentId])}`;
    case SOURCE_CONTROL_MEDIA_ASSET: {
      const media = sourceControlClients.mediaUrl(resource.url);
      return media?.immutable
        ? `t3-media:${JSON.stringify([environmentId, media.fetchUrl])}`
        : undefined;
    }
    case "media-file":
    case "workspace-file":
    case "draft-workspace-file":
      return fileRevision === undefined
        ? undefined
        : `t3-file:${JSON.stringify([
            environmentId,
            resource._tag === "draft-workspace-file" ? resource.cwd : resource.threadId,
            resource.path,
            fileRevision,
          ])}`;
    // A tool can replace the image at its index, and nothing cheap identifies its bytes.
    default:
      return undefined;
  }
}

const drawnInFull = new Set<string>();

/**
 * An image to draw in a chat. The server makes a small copy of a PNG for a slow link. It is cached
 * apart from the original, and not asked for once the original was drawn.
 */
export function inlineAssetImage(
  environmentId: EnvironmentId,
  resource: AssetResource,
  uri: string,
  fileRevision?: string,
): { readonly uri: string; readonly cacheKey?: string } {
  const cacheKey = assetImageCacheKey(environmentId, resource, fileRevision);
  const key = cacheKey ?? uri;
  if (linkLooksSlow(environmentId) && /\.png$/i.test(uri) && !drawnInFull.has(key)) {
    return {
      uri: `${uri}?preview`,
      ...(cacheKey === undefined ? {} : { cacheKey: `${cacheKey}?preview` }),
    };
  }
  drawnInFull.add(key);
  return { uri, ...(cacheKey === undefined ? {} : { cacheKey }) };
}
