import { withHttpsScheme } from "@t3tools/client-runtime/pull-request-references";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { SOURCE_CONTROL_MEDIA_ASSET, type AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { AssetUrlState } from "../../state/assets.ts";

export interface ForgeMediaLocation {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly repository?: string;
}

export type ForgeMediaSource =
  | { readonly environmentId: EnvironmentId; readonly resource: AssetResource }
  | { readonly url: string };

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

export function galleryAssetUrl(state: AssetUrlState, fallbackUrl?: string): string | null {
  if (fallbackUrl !== undefined) return forgeMediaUri(fallbackUrl, true, state).uri;
  return state._tag === "Success" ? state.url : null;
}

/** The page of `gallery` that tapping `url` opens, or undefined to open the image on its own. */
export function forgeGalleryIndex(
  gallery: { items: ReadonlyArray<unknown>; indexByUrl: ReadonlyMap<string, number> },
  url: string,
) {
  return gallery.items.length > 1 ? gallery.indexByUrl.get(url) : undefined;
}
