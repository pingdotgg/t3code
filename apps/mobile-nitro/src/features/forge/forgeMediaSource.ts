import { tappedImageIndex } from "@t3tools/client-runtime/markdown-images";
import { withHttpsScheme } from "@t3tools/client-runtime/pull-request-references";
import { mediaReferenceFileName } from "@t3tools/client-runtime/media-reference";
import {
  type PullRequestBodySegment,
  pullRequestMediaResource,
} from "@t3tools/client-runtime/pull-request-markdown";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { videoMimeType } from "@t3tools/shared/video";

import type { ImageGalleryItem } from "../../routes.ts";
import type { AssetUrlState } from "../../state/assets.ts";
import { extractInlineMarkdownImageUrls, markdownParts } from "../markdown/markdownDocument.ts";

export const WEB_URL = /^(?:https?:)?\/\//i;

export interface ForgeMediaLocation {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly repository?: string;
  readonly host?: string | undefined;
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
  const resource = location
    ? pullRequestMediaResource(direct, location.cwd, location.repository, location.host)
    : null;
  return location && resource
    ? { environmentId: location.environmentId, resource }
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

/** The images of a pull request or issue body, in order, for the swipeable preview. */
export function forgeImageGallery(
  segments: ReadonlyArray<PullRequestBodySegment>,
  location: ForgeMediaLocation | null,
  resolveUrl: (url: string) => string,
): {
  readonly items: ReadonlyArray<ImageGalleryItem>;
  readonly indexByUrl: ReadonlyMap<string, number>;
} {
  const items: ImageGalleryItem[] = [];
  const indexByUrl = new Map<string, number>();
  const add = (url: string, label?: string) => {
    if (indexByUrl.has(url)) return;
    const source = forgeMediaSource(url, location);
    const title = label || mediaReferenceFileName({ kind: "url", url }) || "Image";
    indexByUrl.set(url, items.length);
    items.push(
      "resource" in source
        ? { title, resource: source.resource, fallbackUrl: url }
        : { title, url: source.url },
    );
  };
  const addWritten = (href: string, alt?: string) => {
    const url = resolveUrl(href);
    const isVideo = videoMimeType({ name: url.split(/[?#]/)[0]!, mimeType: "" }) !== null;
    if (WEB_URL.test(url) && !isVideo) add(url, alt);
  };
  const visit = (list: ReadonlyArray<PullRequestBodySegment>) => {
    for (const seg of list) {
      if (seg.kind === "attachment" && seg.media !== "video") {
        add(seg.url, seg.label);
      } else if (seg.kind === "markdown") {
        // GitHub writes a dropped image as an `<img>` tag, which stays in the markdown.
        for (const part of markdownParts(seg.text)) {
          if (part.kind === "image") addWritten(part.image.url, part.image.alt);
          else if (part.kind === "markdown")
            for (const href of extractInlineMarkdownImageUrls(part.text)) addWritten(href);
        }
      } else if (seg.kind === "table") {
        for (const row of seg.rows) {
          for (const cell of row) visit(cell.segments);
        }
      }
    }
  };
  visit(segments);
  return { items, indexByUrl };
}

/** The page of `gallery` that tapping `url` opens, or undefined to open the image on its own. */
export function forgeGalleryIndex(
  gallery: { items: ReadonlyArray<unknown>; indexByUrl: ReadonlyMap<string, number> },
  url: string,
) {
  return gallery.items.length > 1 ? tappedImageIndex(gallery.indexByUrl, url) : undefined;
}
