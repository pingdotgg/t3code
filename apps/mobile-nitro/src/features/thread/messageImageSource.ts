import {
  classifyMarkdownImageSource,
  markdownImageSourceFragment,
} from "@t3tools/client-runtime/markdown-images";
import { mediaReferenceFileName, mediaUrlReference } from "@t3tools/client-runtime/media-reference";
import { resolveMediaSource } from "@t3tools/client-runtime/media-source";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import {
  audioMimeTypeFromExtension,
  mediaMimeTypeFromExtension,
} from "@t3tools/shared/mediaPreview";
import { fileBasename } from "@t3tools/shared/path";

import type { ImageGalleryItem } from "../files/FilePreviews.tsx";
import { forgeMediaSource } from "../forge/forgeMediaSource.ts";
import type { MarkdownImage } from "../markdown/markdownDocument.ts";
import type { MessageAudioSource } from "./MessageAudio.tsx";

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
      /** The file is a clip: alone on a line it plays in place, as on apps/mobile. */
      readonly audio?: { readonly name: string; readonly source: MessageAudioSource };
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
      const link = { kind: "file-link", href: normalized, label: alt || basename } as const;
      if (audioMimeTypeFromExtension(ext) === null) return link;
      const { path } = splitFilePathPosition(classified.path);
      const resource: AssetResource | null = context.threadId
        ? { _tag: "media-file", threadId: context.threadId, path }
        : baseRoot !== null
          ? { _tag: "draft-workspace-file", cwd: baseRoot, path }
          : null;
      if (resource === null) return link;
      const source = { resource, srcFragment: markdownImageSourceFragment(normalized) };
      return { ...link, audio: { name: basename, source } };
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
    // Only audio resolves to null here.
    if (media === null) {
      const name = (reference && mediaReferenceFileName(reference)) || title;
      return { kind: "file-link", href: uri, label: title, audio: { name, source: { uri } } };
    }
    if (media.kind === "video") {
      return { kind: "direct-video", uri, name: media.name, mimeType: media.mimeType, title, alt };
    }
    const forgeLocation =
      context.workspaceRoot !== null
        ? { environmentId: context.environmentId, cwd: context.workspaceRoot }
        : null;
    const forge = forgeMediaSource(uri, forgeLocation);
    return {
      kind: "direct-image",
      uri,
      svg: isSvgPathOrUri(uri),
      title,
      alt,
      ...("resource" in forge ? { forgeResource: forge.resource } : {}),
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

/** An inline URL rewrite can also reach a standalone copy of the same image. */
export function createImageHrefResolver(signedByHref: ReadonlyMap<string, string>) {
  const hrefs = new Map<string, string>();
  for (const [href, signed] of signedByHref) {
    if (!hrefs.has(signed)) hrefs.set(signed, href);
  }
  return (url: string) => hrefs.get(url) ?? url;
}

export interface MessageImageGallery {
  readonly items: ReadonlyArray<ImageGalleryItem>;
  readonly indexByUrl: ReadonlyMap<string, number>;
}

/** Collects all viewable images in a message so tapping any opens the swipeable preview gallery. */
export function buildMessageImageGallery(
  images: ReadonlyArray<MarkdownImage>,
  context: MessageImageContext,
): MessageImageGallery {
  const items: ImageGalleryItem[] = [];
  const indexByUrl = new Map<string, number>();

  for (const image of images) {
    if (indexByUrl.has(image.url)) continue;
    const resolved = resolveMessageMedia(image.url, image.alt, context);
    if (resolved.kind === "direct-image") {
      indexByUrl.set(image.url, items.length);
      items.push(
        resolved.forgeResource
          ? { title: resolved.title, resource: resolved.forgeResource, fallbackUrl: resolved.uri }
          : { title: resolved.title, url: resolved.uri },
      );
    } else if (resolved.kind === "environment-image") {
      indexByUrl.set(image.url, items.length);
      items.push({ title: resolved.title, resource: resolved.resource });
    }
  }

  return { items, indexByUrl };
}
