import {
  resolveChangeRequestMediaUrl,
  withHttpsScheme,
} from "@t3tools/client-runtime/pull-request-references";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  SOURCE_CONTROL_MEDIA_ASSET,
  type AssetResource,
  type EnvironmentId,
} from "@t3tools/contracts";

import type { AssetUrlState } from "../../state/assets.ts";

export interface ForgeMediaLocation {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly repository?: string;
}

export type ForgeMediaSource =
  | { readonly environmentId: EnvironmentId; readonly resource: AssetResource }
  | { readonly url: string };

/** Where an image in a change request's body is: a root-relative path is on the forge. */
export function forgeBodyMediaUrl(url: string, changeRequestUrl: string | undefined): string {
  return changeRequestUrl === undefined ? url : resolveChangeRequestMediaUrl(url, changeRequestUrl);
}

/** Resolves a forge media URL to a server-proxied asset resource when the forge requires auth. */
export function forgeMediaSource(
  url: string,
  location: ForgeMediaLocation | null,
): ForgeMediaSource {
  const direct = withHttpsScheme(url);
  const fetchUrl = sourceControlClients.mediaUrl(direct)?.fetchUrl;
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
    : { url: direct };
}

/**
 * A connected server that refuses to sign the URL cannot fetch that host (an older release, or a
 * host turned off), so load it directly as the web does: public media still shows.
 */
export function forgeMediaUri(
  url: string,
  proxied: boolean,
  asset: AssetUrlState,
): { readonly uri: string | null; readonly proxied: boolean; readonly unavailable: boolean } {
  if (!proxied || (asset._tag === "Failure" && asset.reason !== "missing-file-access")) {
    return { uri: withHttpsScheme(url), proxied: false, unavailable: false };
  }
  return {
    uri: asset._tag === "Success" ? asset.url : null,
    proxied: true,
    unavailable: asset._tag === "Failure",
  };
}

/** The page of `gallery` that tapping `url` opens, or undefined to open the image on its own. */
export function forgeGalleryIndex(
  gallery: { items: ReadonlyArray<unknown>; indexByUrl: ReadonlyMap<string, number> },
  url: string,
) {
  return gallery.items.length > 1 ? gallery.indexByUrl.get(url) : undefined;
}
