import { officeDocumentMimeType } from "@t3tools/client-runtime/file-preview";
import {
  classifyMarkdownImageSource,
  markdownImageSourceFragment,
} from "@t3tools/client-runtime/markdown-images";
import {
  audioMimeTypeFromExtension,
  mediaMimeTypeFromExtension,
} from "@t3tools/shared/mediaPreview";
import { expandHomePath, splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { parseMarkdownFileLink } from "@t3tools/shared/markdownLinks";
import {
  mediaFileReference,
  mediaUrlReference,
  mediaReferenceFileName,
} from "@t3tools/client-runtime/media-reference";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { normalizeNativeMarkdownUrl, resolveMarkdownLinkPresentation } from "./markdownLinks";
import { resolveMobileMarkdownMediaSource } from "./markdownMediaSource";

import type { FilePreviewSource } from "../components/ui/FilePreviewModal";
import type { MediaVideoPreviewSource } from "./videoPreviewSource";
import type { MediaActionsSource } from "./mediaActionsSource";

const DOCUMENT_MIME_TYPES: Readonly<Record<string, string>> = {
  ".pdf": "application/pdf",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
};

export function resolveMarkdownMediaPreview(
  href: string,
  input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId | undefined;
    readonly workspaceRoot: string | null | undefined;
    readonly readHomeDirectory?: () => string | undefined;
    readonly captured?: boolean;
    readonly imageEmbed?: boolean;
  },
):
  | { readonly kind: "image"; readonly source: FilePreviewSource }
  | { readonly kind: "pdf" | "audio" | "document" | "file"; readonly source: FilePreviewSource }
  | { readonly kind: "video"; readonly source: MediaVideoPreviewSource }
  | null {
  const link = parseMarkdownFileLink(href);
  if (link?.line !== undefined) return null;
  let classified = classifyMarkdownImageSource(href, input.workspaceRoot);
  if (
    classified._tag === "Blocked" &&
    input.readHomeDirectory &&
    input.workspaceRoot &&
    link &&
    /^~[\\/]/.test(link.path) &&
    officeDocumentMimeType(link.path)
  ) {
    const path = expandHomePath(link.path, input.workspaceRoot, input.readHomeDirectory());
    if (path) classified = { _tag: "WorkspaceFile", path };
  }
  if (classified._tag === "Direct" && /^data:(?!image\/|video\/)/i.test(classified.uri))
    return null;
  if (classified._tag !== "Blocked") {
    const path =
      classified._tag === "Direct" ? classified.uri : splitFilePathPosition(classified.path).path;
    const reference =
      classified._tag === "Direct"
        ? mediaUrlReference(path)
        : mediaFileReference(path, input.workspaceRoot);
    const name = reference && mediaReferenceFileName(reference);
    const extension = name?.slice(name.lastIndexOf(".")).toLowerCase() ?? "";
    const officeMime = officeDocumentMimeType(extension);
    const isFile = classified._tag === "WorkspaceFile" || /^\.[a-z0-9]+$/i.test(extension);
    if (
      name &&
      isFile &&
      mediaMimeTypeFromExtension(extension) === null &&
      (classified._tag !== "Direct" ||
        officeMime !== null ||
        Object.hasOwn(DOCUMENT_MIME_TYPES, extension) ||
        audioMimeTypeFromExtension(extension) !== null)
    ) {
      const audioMimeType = audioMimeTypeFromExtension(extension);
      const kind = audioMimeType
        ? "audio"
        : extension === ".pdf"
          ? "pdf"
          : classified._tag === "WorkspaceFile" && !officeMime
            ? "file"
            : "document";
      const mimeType =
        audioMimeType ??
        officeMime ??
        (kind === "file" ? "text/plain" : DOCUMENT_MIME_TYPES[extension]) ??
        "application/octet-stream";
      const common = {
        kind: kind === "pdf" ? ("pdf" as const) : ("document" as const),
        name,
        mimeType,
      };
      if (classified._tag === "Direct") {
        const uri = normalizeNativeMarkdownUrl(path);
        return {
          kind,
          source: {
            ...common,
            uri,
            actionsSource: {
              ...(reference ? { reference } : {}),
              uri,
              name,
              mimeType: common.mimeType,
            },
          },
        };
      }
      if (input.captured) return null;
      const download = officeMime ? { disposition: "attachment" as const } : {};
      const resource = input.threadId
        ? { _tag: "media-file" as const, threadId: input.threadId, path, ...download }
        : input.workspaceRoot
          ? { _tag: "draft-workspace-file" as const, cwd: input.workspaceRoot, path, ...download }
          : null;
      if (!resource) return null;
      return {
        kind,
        source: {
          ...common,
          environmentId: input.environmentId,
          resource,
          srcFragment: markdownImageSourceFragment(href),
          actionsSource: {
            ...(reference ? { reference } : {}),
            environmentId: input.environmentId,
            threadId: input.threadId,
            resource,
            name,
            mimeType: common.mimeType,
          },
        },
      };
    }
  }
  const media = resolveMobileMarkdownMediaSource(href, input);
  if (media === null || media.access === "unavailable") return null;
  if (input.captured && media.access !== "direct") return null;
  const { kind, name, mimeType, reference, srcFragment } = media;

  const target =
    media.access === "direct"
      ? { uri: normalizeNativeMarkdownUrl(media.uri) }
      : {
          environmentId: input.environmentId,
          resource: media.resource,
          ...(srcFragment ? { srcFragment } : {}),
        };
  const actionsSource: MediaActionsSource =
    media.access === "direct"
      ? { reference, uri: media.uri, name, mimeType }
      : {
          reference,
          environmentId: input.environmentId,
          threadId: input.threadId,
          resource: media.resource,
          name,
          mimeType,
        };
  return kind === "video"
    ? { kind, source: { type: "media", name, mimeType, ...target, actionsSource } }
    : { kind, source: { kind, name, ...target, actionsSource } };
}

type MarkdownMediaPreview = NonNullable<ReturnType<typeof resolveMarkdownMediaPreview>>;

export function retargetMarkdownMediaPreview(
  preview: MarkdownMediaPreview,
  path: string,
  workspaceRoot: string | null | undefined,
): MarkdownMediaPreview {
  if (!("resource" in preview.source)) return preview;
  const resource = preview.source.resource;
  if (resource._tag !== "media-file" && resource._tag !== "draft-workspace-file") {
    return preview;
  }
  const nextResource = { ...resource, path };
  const reference = mediaFileReference(path, workspaceRoot);
  const actionsSource = preview.source.actionsSource;
  const nextActionsSource: MediaActionsSource | undefined =
    actionsSource && "resource" in actionsSource
      ? { ...actionsSource, reference, resource: nextResource }
      : actionsSource;
  if (preview.kind === "video") {
    return {
      kind: "video",
      source: {
        ...preview.source,
        resource: nextResource,
        ...(nextActionsSource ? { actionsSource: nextActionsSource } : {}),
      },
    };
  }
  return {
    kind: preview.kind,
    source: {
      ...preview.source,
      resource: nextResource,
      ...(nextActionsSource ? { actionsSource: nextActionsSource } : {}),
    },
  };
}

export function markdownFileEmbedLabel(
  href: string,
  input: Parameters<typeof resolveMarkdownMediaPreview>[1],
  standalone: boolean,
): string | null {
  const media = resolveMarkdownMediaPreview(href, { ...input, imageEmbed: true });
  if (media) {
    if (
      media.kind === "image" ||
      ((media.kind === "video" || media.kind === "audio") && standalone)
    )
      return null;
    return media.source.name ?? null;
  }
  const file = resolveMarkdownLinkPresentation(href);
  if (file.kind === "file" && file.line === undefined) {
    if (mediaMimeTypeFromExtension(file.path.slice(file.path.lastIndexOf("."))) !== null)
      return null;
  }
  return file.kind === "file" ? file.label : null;
}
