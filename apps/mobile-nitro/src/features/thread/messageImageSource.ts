import { classifyMarkdownImageSource } from "@t3tools/client-runtime/markdown-images";
import { mediaReferenceFileName, mediaUrlReference } from "@t3tools/client-runtime/media-reference";
import { freeMediaResource, resolveMediaSource } from "@t3tools/client-runtime/media-source";
import type { AssetResource, EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import { fileBasename } from "@t3tools/shared/path";

import type { ImageGalleryItem } from "../files/FilePreviews.tsx";
import { forgeMediaSource } from "../forge/forgeMediaSource.ts";
import type { MarkdownImage } from "../markdown/markdownDocument.ts";

const DIRECT_SVG_DATA_URL = /^data:image\/svg\+xml\b/i;

export interface MessageImageContext {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | undefined;
  readonly workspaceRoot: string | null;
  readonly directory?: string | null;
}

export type ResolvedMessageMedia =
  | {
      readonly kind: "direct-image";
      readonly uri: string;
      readonly svg: boolean;
      readonly title: string;
      readonly alt: string;
      readonly forgeResource?: AssetResource;
      /** In a chat, what only a tap asks for: it can cost an API request. */
      readonly tapResource?: AssetResource;
    }
  | {
      readonly kind: "environment-image";
      readonly resource: Extract<
        AssetResource,
        { readonly _tag: "media-file" | "draft-workspace-file" }
      >;
      readonly srcFragment: string;
      readonly svg: boolean;
      readonly title: string;
      readonly alt: string;
    }
  | {
      readonly kind: "direct-video";
      readonly uri: string;
      readonly name: string;
      readonly mimeType: string;
      readonly title: string;
      readonly alt: string;
    }
  | {
      readonly kind: "environment-video";
      readonly resource: Extract<
        AssetResource,
        { readonly _tag: "media-file" | "draft-workspace-file" }
      >;
      readonly srcFragment: string;
      readonly name: string;
      readonly mimeType: string;
      readonly title: string;
      readonly alt: string;
    }
  | {
      readonly kind: "file-link";
      readonly href: string;
      readonly label: string;
    }
  | {
      readonly kind: "unavailable";
      readonly alt: string;
    };

function normalizeDirectUri(uri: string): string {
  return uri.startsWith("//") ? `https:${uri}` : uri;
}

function isSvgPathOrUri(value: string): boolean {
  return DIRECT_SVG_DATA_URL.test(value) || /\.svg(?:[?#]|$)/i.test(value);
}

/** Resolves a chat or file Markdown image destination across host paths, remote URLs, Forge proxies, and data URIs. */
export function resolveMessageMedia(
  href: string,
  alt: string,
  context: MessageImageContext,
): ResolvedMessageMedia {
  const normalized = normalizeMarkdownLinkDestination(href);
  const baseRoot = context.directory ?? context.workspaceRoot;

  // A file link with a line number (e.g. `![note](src/app.ts:42)`) opens in the file viewer.
  const fileLink = parseMarkdownFileLink(normalized);
  if (fileLink?.line !== undefined) {
    return { kind: "file-link", href: normalized, label: alt || fileBasename(fileLink.path) };
  }

  const classified = classifyMarkdownImageSource(normalized, baseRoot);
  if (classified._tag === "Blocked") {
    return { kind: "unavailable", alt };
  }

  // Reject non-image/non-video data URIs (e.g. `data:text/html,...`).
  if (classified._tag === "Direct" && /^data:(?!image\/|video\/)/i.test(classified.uri)) {
    return { kind: "unavailable", alt };
  }

  // Non-media workspace files embedded with `![](...)` (e.g. `.pdf`, `Makefile`) stay file links like RN.
  if (classified._tag === "WorkspaceFile") {
    const basename = fileBasename(classified.path);
    const dot = basename.lastIndexOf(".");
    const ext = dot >= 0 ? basename.slice(dot).toLowerCase() : "";
    if (mediaMimeTypeFromExtension(ext) === null) {
      return { kind: "file-link", href: normalized, label: alt || basename };
    }
  }

  const media = resolveMediaSource(normalized, {
    threadId: context.threadId,
    workspaceRoot: baseRoot,
    imageEmbed: true,
  });

  if (classified._tag === "Direct") {
    const uri = normalizeDirectUri(classified.uri);
    const reference = mediaUrlReference(uri);
    const title =
      alt ||
      media?.name ||
      (reference && mediaReferenceFileName(reference)) ||
      fileBasename(uri.split(/[?#]/)[0]!) ||
      "Image";
    // Only audio resolves to null here; like a local audio embed, it opens as a link.
    if (media === null) return { kind: "file-link", href: uri, label: title };
    if (media.kind === "video") {
      return { kind: "direct-video", uri, name: media.name, mimeType: media.mimeType, title, alt };
    }
    const forgeLocation =
      context.workspaceRoot !== null
        ? { environmentId: context.environmentId, cwd: context.workspaceRoot }
        : null;
    const forge = forgeMediaSource(uri, forgeLocation);
    const full = "resource" in forge ? forge.resource : undefined;
    // A file was opened with a tap. In a chat, what costs an API request waits for one.
    const own = full && !context.directory ? freeMediaResource(full) : full;
    return {
      kind: "direct-image",
      uri,
      svg: isSvgPathOrUri(uri),
      title,
      alt,
      ...(own ? { forgeResource: own } : {}),
      ...(full && full !== own ? { tapResource: full } : {}),
    };
  }

  if (media === null) {
    return { kind: "unavailable", alt };
  }

  const resource: Extract<
    AssetResource,
    { readonly _tag: "media-file" | "draft-workspace-file" }
  > | null =
    media.access === "environment"
      ? media.resource
      : baseRoot !== null
        ? { _tag: "draft-workspace-file", cwd: baseRoot, path: classified.path }
        : null;

  if (resource === null) {
    return { kind: "unavailable", alt };
  }

  const title = alt || media.name || fileBasename(resource.path);
  if (media.kind === "video") {
    return {
      kind: "environment-video",
      resource,
      srcFragment: media.srcFragment,
      name: media.name,
      mimeType: media.mimeType,
      title,
      alt,
    };
  }

  return {
    kind: "environment-image",
    resource,
    srcFragment: media.srcFragment,
    svg: isSvgPathOrUri(resource.path),
    title,
    alt,
  };
}

/** Per form: an opened file can have shown the image that a chat still waits for. */
export const directImageKey = (
  image: { readonly environmentId: EnvironmentId; readonly uri: string },
  resource: AssetResource | undefined,
) => JSON.stringify([image.environmentId, resource ?? image.uri]);

export interface MessageImageGallery {
  readonly items: ReadonlyArray<ImageGalleryItem>;
  readonly indexByUrl: ReadonlyMap<string, number>;
}

/** Collects all viewable images in a message so tapping any opens the swipeable preview gallery. */
export function buildMessageImageGallery(
  images: ReadonlyArray<MarkdownImage>,
  context: MessageImageContext,
  hasLoaded: (key: string) => unknown,
): MessageImageGallery {
  const items: ImageGalleryItem[] = [];
  const indexByUrl = new Map<string, number>();

  for (const image of images) {
    if (indexByUrl.has(image.url)) continue;
    const resolved = resolveMessageMedia(image.url, image.alt, context);
    if (resolved.kind === "direct-image") {
      const { title, uri, forgeResource, tapResource } = resolved;
      const tapped = tapResource && hasLoaded(directImageKey({ ...context, uri }, tapResource));
      const resource = tapped ? tapResource : forgeResource;
      // What still waits for a tap is no page of the gallery: there it could not load.
      if (tapResource && !hasLoaded(directImageKey({ ...context, uri }, resource))) continue;
      indexByUrl.set(image.url, items.length);
      items.push(resource ? { title, resource } : { title, url: uri });
    } else if (resolved.kind === "environment-image") {
      indexByUrl.set(image.url, items.length);
      items.push({ title: resolved.title, resource: resolved.resource });
    }
  }

  return { items, indexByUrl };
}
