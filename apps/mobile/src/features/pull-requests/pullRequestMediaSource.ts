import {
  AssetSourceControlMediaUrlValidationError,
  type AssetResource,
} from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { pullRequestMediaResource } from "@t3tools/client-runtime/pull-request-markdown";
import {
  resolveChangeRequestMediaUrl,
  withHttpsScheme,
} from "@t3tools/client-runtime/pull-request-references";
import type { FilePreviewItem } from "../../components/ui/FilePreviewModal.types";
import type { AssetUrlState } from "../../state/asset-url-state";

import { markdownImageSources } from "../../lib/markdownImageSources";
import { videoMimeType } from "@t3tools/shared/video";

export interface PullRequestMediaLocation {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly repository?: string;
  readonly host?: string | undefined;
}

/** Keep the original resource identity so previewers can resolve and renew its capability. */
export function pullRequestMediaSource(url: string, location: PullRequestMediaLocation | null) {
  const resource = location
    ? pullRequestMediaResource(url, location.cwd, location.repository, location.host)
    : null;
  return location && resource
    ? {
        environmentId: location.environmentId,
        resource,
      }
    : { uri: url };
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

const isUnproxiedMediaError = Schema.is(AssetSourceControlMediaUrlValidationError);

/** `pullRequestMediaUri` for an image resolved once; rejects while the image should be retried. */
export async function resolvePullRequestImageUri(
  url: string,
  location: PullRequestMediaLocation | null,
  connected: boolean,
  refresh: (environmentId: EnvironmentId, resource: AssetResource) => Promise<string | null>,
): Promise<string> {
  const source = pullRequestMediaSource(url, location);
  if (!("resource" in source) || !source.resource) return url;
  if (!connected) throw new Error("Pull request image is unavailable");
  const uri = await refresh(source.environmentId, source.resource).catch((error: unknown) => {
    if (isUnproxiedMediaError(error)) return url;
    throw error;
  });
  if (uri === null) throw new Error("Pull request image is unavailable");
  return uri;
}

export function resolvePullRequestMediaUrl(
  href: string,
  changeRequest: { readonly provider: string; readonly url: string } | null,
) {
  const url = withHttpsScheme(href);
  return changeRequest ? resolveChangeRequestMediaUrl(url, changeRequest) : url;
}

export function pullRequestImageGallery(
  markdown: string,
  location: PullRequestMediaLocation | null,
  changeRequest: { readonly provider: string; readonly url: string } | null,
): FilePreviewItem[] {
  return markdownImageSources(markdown)
    .map((href) => resolvePullRequestMediaUrl(href, changeRequest))
    .filter(
      (uri) =>
        /^https?:\/\//i.test(uri) &&
        videoMimeType({ name: uri.split(/[?#]/)[0] ?? uri, mimeType: "" }) === null,
    )
    .map((uri) => pullRequestImageSource(uri, location));
}
