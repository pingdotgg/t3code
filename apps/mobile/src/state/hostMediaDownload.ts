import type { AssetResource, EnvironmentId } from "@t3tools/contracts";

import {
  acquireCachedMediaDownload,
  mediaDownloadCacheKey,
  downloadVersionedMedia,
} from "../lib/mediaDownloadCache";
import { mediaVideoPreviewUri, type MediaVideoPreviewSource } from "../lib/videoPreviewSource";
import { refreshAssetUrlState } from "./assets";

/** File chips and media thumbnails can refer to the same original with different signed URLs. */
export async function resolveHostMediaDownload(
  environmentId: EnvironmentId,
  resource: AssetResource,
  attachment: { readonly name: string; readonly mimeType: string },
  signal: AbortSignal,
) {
  const asset = await refreshAssetUrlState(environmentId, resource, signal);
  if (!asset || signal.aborted) return null;
  const key = mediaDownloadCacheKey(
    environmentId,
    resource,
    asset.fileRevision,
    attachment.name,
    attachment.mimeType,
  );
  return {
    uri: asset.url,
    key,
    download:
      key === null
        ? undefined
        : () =>
            downloadVersionedMedia({
              key,
              url: asset.url,
              attachment,
              signal,
              verify: async (transferSignal) =>
                (await refreshAssetUrlState(environmentId, resource, transferSignal))
                  ?.fileRevision === asset.fileRevision,
            }),
  };
}

/** Keep a saved original alive until its viewer closes. A cold preview still streams. */
export async function refreshMediaPreviewUri(
  environmentId: EnvironmentId,
  resource: AssetResource,
  media: { readonly name: string; readonly mimeType: string },
  signal: AbortSignal,
) {
  const host = await resolveHostMediaDownload(environmentId, resource, media, signal);
  if (!host || signal.aborted) return null;
  const file = host.key === null ? null : acquireCachedMediaDownload(host.key);
  if (!file) return host.uri;
  signal.addEventListener("abort", file.dispose, { once: true });
  return file.uri;
}

export async function refreshVideoPlaybackUri(
  source: MediaVideoPreviewSource,
  signal: AbortSignal,
) {
  if ("uri" in source) return source.uri;
  const uri = await refreshMediaPreviewUri(
    source.environmentId,
    source.resource,
    source.actionsSource ?? source,
    signal,
  );
  return mediaVideoPreviewUri(source, uri);
}
