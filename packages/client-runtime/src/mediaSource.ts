import type { AssetResource, ThreadId } from "@t3tools/contracts";
import {
  audioMimeTypeFromExtension,
  mediaMimeType,
  mediaMimeTypeFromExtension,
} from "@t3tools/shared/mediaPreview";

import {
  classifyMarkdownImageSource,
  markdownImageSourceFragment,
  type MarkdownImageSource,
} from "./markdownImages.ts";
import { fileBasename } from "@t3tools/shared/path";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { splitMarkdownLinkSearchAndHash } from "@t3tools/shared/markdownLinks";
import {
  mediaFileReference,
  mediaReferenceFileName,
  mediaUrlReference,
  type MediaReference,
} from "./mediaReference.ts";

export type MediaSourceResource = Extract<AssetResource, { readonly _tag: "media-file" }>;

export type ResolvedMediaSource = {
  readonly kind: "image" | "video";
  readonly mimeType: string;
  readonly name: string;
  readonly reference?: MediaReference;
  readonly srcFragment: string;
} & (
  | {
      readonly access: "direct";
      readonly uri: string;
    }
  | {
      readonly access: "environment";
      readonly resource: MediaSourceResource;
    }
  | {
      readonly access: "unavailable";
    }
);

export interface ResolveMediaSourceInput {
  readonly threadId: ThreadId | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly resolvedFilePath?: string | undefined;
  /** Image syntax can target an endpoint without a recognizable extension. */
  readonly imageEmbed?: boolean | undefined;
}

function classify(source: string, input: ResolveMediaSourceInput): MarkdownImageSource {
  return input.resolvedFilePath === undefined
    ? classifyMarkdownImageSource(source, input.workspaceRoot)
    : { _tag: "WorkspaceFile", path: input.resolvedFilePath };
}

export function resolveMediaSource(
  source: string,
  input: ResolveMediaSourceInput,
): ResolvedMediaSource | null {
  const classified = classify(source, input);
  if (classified._tag === "Blocked") return null;

  const path =
    classified._tag === "Direct"
      ? splitMarkdownLinkSearchAndHash(classified.uri).path
      : splitFilePathPosition(classified.path).path;
  // Local paths have already been decoded. Do not interpret literal #, ?, or % characters again.
  // A data URI carries no file name; its last path segment is the payload.
  const basename = /^data:/i.test(path) ? "" : fileBasename(path);
  const extensionIndex = basename.lastIndexOf(".");
  const detectedMimeType =
    classified._tag === "Direct"
      ? mediaMimeType(classified.uri)
      : extensionIndex < 0
        ? null
        : (mediaMimeTypeFromExtension(basename.slice(extensionIndex)) ??
          audioMimeTypeFromExtension(basename.slice(extensionIndex)));
  const mimeType = detectedMimeType ?? (input.imageEmbed ? "image/*" : null);
  if (mimeType === null || mimeType.startsWith("audio/")) return null;
  const kind = mimeType.startsWith("video/") ? "video" : "image";

  const reference =
    classified._tag === "Direct"
      ? mediaUrlReference(classified.uri)
      : mediaFileReference(path, input.workspaceRoot);
  const name = (reference && mediaReferenceFileName(reference)) || basename || kind;
  const common = {
    kind,
    mimeType,
    name,
    ...(reference ? { reference } : {}),
    srcFragment: markdownImageSourceFragment(source),
  } as const;

  if (classified._tag === "Direct") {
    return { ...common, access: "direct", uri: classified.uri };
  }
  if (input.threadId === undefined) return { ...common, access: "unavailable" };
  return {
    ...common,
    access: "environment",
    resource: {
      _tag: "media-file",
      threadId: input.threadId,
      path,
      ...(classified.relative ? { hostOnly: true as const } : {}),
    },
  };
}

const SVG_ROOT = /<svg(?=[\s>])[^<>]*>/i;

/** The size an SVG's root gives itself in pixels; undefined when it has none, or a relative one. */
export function svgIntrinsicSize(
  svg: string,
): { readonly width: number; readonly height: number } | undefined {
  const root = SVG_ROOT.exec(svg)?.[0];
  if (root === undefined) return undefined;
  const side = (name: string) =>
    Number(new RegExp(`\\s${name}=["']([\\d.]+)(?:px)?["']`).exec(root)?.[1]);
  const width = side("width");
  const height = side("height");
  return width > 0 && height > 0 ? { width, height } : undefined;
}
