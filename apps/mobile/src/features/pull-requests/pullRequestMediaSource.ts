import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  SOURCE_CONTROL_MEDIA_ASSET,
  type AssetResource,
  type EnvironmentId,
} from "@t3tools/contracts";
import type { FilePreviewItem } from "../../components/ui/FilePreviewModal.types";
import type { AssetUrlState } from "../../state/asset-url-state";

export interface PullRequestMediaLocation {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly repository?: string;
}

/** Keep the original resource identity so previewers can resolve and renew its capability. */
export function pullRequestMediaSource(url: string, location: PullRequestMediaLocation | null) {
  const fetchUrl = sourceControlClients.mediaUrl(url)?.fetchUrl;
  return location && fetchUrl
    ? {
        environmentId: location.environmentId,
        resource: {
          _tag: SOURCE_CONTROL_MEDIA_ASSET,
          cwd: location.cwd,
          url: fetchUrl,
          ...(location.repository ? { repository: location.repository } : {}),
        },
      }
    : { uri: url };
}

/**
 * The request for an image the markdown renderer loads itself, matching `PullRequestMedia`: host
 * media goes through the environment's credentials, and null loads the image as written.
 */
export async function pullRequestImageRequest(
  url: string,
  location: PullRequestMediaLocation | null,
  authorize: (environmentId: EnvironmentId, resource: AssetResource) => Promise<AssetUrlState>,
): Promise<{ readonly uri: string } | null> {
  const source = pullRequestMediaSource(url, location);
  const resource = "resource" in source ? source.resource : undefined;
  if (location === null || resource === undefined) return null;
  const media = pullRequestMediaUri(url, true, await authorize(location.environmentId, resource));
  if (!media.proxied) return null;
  if (media.uri === null) throw new Error("Could not authorize pull request image");
  return { uri: media.uri };
}

export function pullRequestImageSource(
  url: string,
  location: PullRequestMediaLocation | null,
): FilePreviewItem {
  return { kind: "image", ...pullRequestMediaSource(url, location) };
}

/**
 * A connected server that refuses to sign the URL cannot fetch that host (an older release, or a
 * host turned off), so load it directly as the web does: public media still shows.
 */
export function pullRequestMediaUri(
  url: string,
  proxied: boolean,
  asset: AssetUrlState,
): { readonly uri: string | null; readonly proxied: boolean; readonly unavailable: boolean } {
  if (!proxied || (asset._tag === "Failure" && asset.reason === "failed")) {
    return { uri: url, proxied: false, unavailable: false };
  }
  return {
    uri: asset._tag === "Success" ? asset.url : null,
    proxied: true,
    unavailable: asset._tag === "Failure",
  };
}
