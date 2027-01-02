import {
  AssetSourceControlMediaUrlValidationError,
  type AssetCreateUrlResult,
  type AssetResource,
} from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SnapShotSource } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";

import type { ComposerFileAttachment } from "../../composerDraftStore";
import { type ChatFileAttachment, type ChatImageAttachment, isVideoAttachment } from "../../types";
import { imageMimeType } from "@t3tools/shared/image";
import { videoMimeType } from "@t3tools/shared/video";
import { getMessages, msg } from "gt-react";

import { resolveMediaSource } from "@t3tools/client-runtime/media-source";
import { pullRequestMediaResource } from "@t3tools/client-runtime/pull-request-markdown";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { resolveExternalWebLinkHost } from "./externalLinkContextMenu";
import type { MediaActionSource } from "../media/MediaActions";
import { resolveProtocolRelativeMediaUrl } from "../media/mediaContent";
import { isHeicImageFile } from "../../lib/imageCompression";
import type { EditedImage, ImageAnnotationTarget } from "./ImageAnnotationOverlay";

const isUnsupportedMediaHost = Schema.is(AssetSourceControlMediaUrlValidationError);

export interface ExpandedImageItem {
  mermaidSource?: string;
  src: string | null;
  name: string;
  mimeType?: string;
  type?: "video";
  /** Revoke this owned object URL; other blob URLs belong to the timeline. */
  ownsSrc?: boolean;
  source?: SnapShotSource;
  onCopySnapshot?: (() => Promise<void>) | undefined;
  /** Draft images can be drawn on in place; only they have bytes to replace. */
  edit?: ImageAnnotationTarget | undefined;
  autoPlay?: boolean;
  originalUrl?: string;
  srcFragment?: string;
  actionsSource?: MediaActionSource;
}

export interface ExpandedImagePreview {
  images: ExpandedImageItem[];
  index: number;
}

/** The item's URL signed again after `item.src` failed to load, or null when that cannot help. */
export async function renewExpandedImageSrc(
  item: ExpandedImageItem,
  refresh: () => Promise<string | null>,
): Promise<string | null> {
  if (!item.actionsSource?.asset) return null;
  const url = await refresh().catch(() => null);
  const src = url && url + (item.srcFragment ?? "");
  return src === item.src ? null : src;
}

export async function resolveMarkdownMediaPreview(input: {
  source: string;
  resolvedFilePath?: string | undefined;
  cwd?: string | undefined;
  threadRef?: ScopedThreadRef | undefined;
  environmentId?: EnvironmentId | undefined;
  sourceControlMedia?: boolean | undefined;
  sourceControlMediaRepository?: string | undefined;
  sourceControlMediaHost?: string | undefined;
  httpBaseUrl?: string | undefined;
  onOpenFile?: ((relativePath: string) => void) | undefined;
  createAssetUrl: (input: {
    environmentId: EnvironmentId;
    input: { resource: AssetResource };
  }) => Promise<AtomCommandResult<AssetCreateUrlResult, unknown>>;
}): Promise<ExpandedImagePreview | null> {
  const m = await getMessages();
  const media = resolveMediaSource(input.source, {
    threadId: input.threadRef?.threadId,
    workspaceRoot: input.cwd,
    resolvedFilePath: input.resolvedFilePath,
  });
  if (media === null) return null;
  const { kind, name, reference } = media;
  const relativePath = reference?.kind === "file" ? reference.relativePath : undefined;

  let src: string;
  let asset: MediaActionSource["asset"];
  const resource =
    media.access === "environment"
      ? media.resource
      : media.access === "direct" && input.sourceControlMedia && input.cwd
        ? pullRequestMediaResource(
            media.uri,
            input.cwd,
            input.sourceControlMediaRepository,
            input.sourceControlMediaHost,
          )
        : null;
  const environmentId = input.threadRef?.environmentId ?? input.environmentId;
  if (media.access === "direct" && resource === null) {
    src = resolveProtocolRelativeMediaUrl(media.uri);
  } else {
    if (resource === null || environmentId === undefined || !input.httpBaseUrl) {
      throw new Error(m(msg("Reconnect to this environment and open the media again.")));
    }
    asset = { environmentId, resource };
    const result = await input.createAssetUrl({
      environmentId: asset.environmentId,
      input: { resource: asset.resource },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      if (media.access !== "direct" || !isUnsupportedMediaHost(error)) throw error;
      src = resolveProtocolRelativeMediaUrl(media.uri);
      asset = undefined;
    } else {
      const assetUrl = resolveAssetUrl(input.httpBaseUrl, result.value.relativeUrl);
      if (assetUrl === null) {
        throw new Error(m(msg("The environment returned an invalid media URL.")));
      }
      src = assetUrl + media.srcFragment;
    }
  }
  return {
    images: [
      {
        src,
        name,
        ...(kind === "video" ? { type: "video", autoPlay: false } : {}),
        ...(media.access === "direct" && resolveExternalWebLinkHost(media.uri) !== null
          ? { originalUrl: media.uri }
          : {}),
        ...(media.srcFragment ? { srcFragment: media.srcFragment } : {}),
        actionsSource: {
          kind,
          name,
          src,
          ...(reference ? { reference } : {}),
          ...(asset ? { asset } : {}),
          ...(relativePath && input.onOpenFile
            ? { onOpenFile: () => input.onOpenFile?.(relativePath) }
            : {}),
        },
      },
    ],
    index: 0,
  };
}

export function buildAttachmentVideoAsset(
  environmentId: EnvironmentId,
  attachment: Pick<ChatFileAttachment, "id" | "name" | "mimeType">,
): NonNullable<MediaActionSource["asset"]> {
  return {
    environmentId,
    resource: {
      _tag: "attachment" as const,
      attachmentId: attachment.id,
      fileName: attachment.name,
      mimeType: videoMimeType(attachment) ?? attachment.mimeType,
    },
  };
}

export function buildAttachmentVideoPreview(
  environmentId: EnvironmentId,
  attachment: ChatFileAttachment,
): ExpandedImagePreview | null {
  if (!isVideoAttachment(attachment)) return null;
  const src = attachment.previewUrl ?? null;
  const asset =
    attachment.downloadable === false
      ? undefined
      : buildAttachmentVideoAsset(environmentId, attachment);
  if (src === null && asset === undefined) return null;
  return {
    images: [
      {
        src,
        name: attachment.name,
        type: "video",
        actionsSource: {
          kind: "video",
          name: attachment.name,
          src,
          ...(asset ? { asset } : {}),
        },
      },
    ],
    index: 0,
  };
}

export function expandedImageKey(preview: ExpandedImagePreview): string {
  const item = preview.images[preview.index];
  const asset = item?.actionsSource?.asset;
  return `${item?.src ?? (asset ? JSON.stringify([asset.environmentId, asset.resource]) : "image")}:${preview.index}`;
}

export function attachVideoThumbnail(video: HTMLVideoElement, file: File): () => void {
  const url = URL.createObjectURL(file);
  video.src = url;
  return () => URL.revokeObjectURL(url);
}

export function buildExpandedImagePreview(
  images: ReadonlyArray<ChatImageAttachment | ComposerFileAttachment>,
  selectedImageId: string,
  onCopySnapshot?: (id: string) => Promise<void>,
  onSaveImageEdit?: (id: string, file: File) => Promise<EditedImage | null>,
): ExpandedImagePreview | null {
  const selected = images.find((image) => image.id === selectedImageId);
  if (selected?.type === "file" && selected.file && isVideoAttachment(selected)) {
    return {
      images: [
        {
          src: URL.createObjectURL(selected.file),
          name: selected.name,
          type: "video",
          ownsSrc: true,
        },
      ],
      index: 0,
    };
  }
  const previewableImages = images.flatMap((image) => {
    // Older messages can hold a photo as a file attachment with a generic MIME type.
    const mimeType = image.type === "image" ? image.mimeType : imageMimeType(image);
    return mimeType && "previewUrl" in image && image.previewUrl
      ? [
          {
            id: image.id,
            src: image.previewUrl,
            name: image.name,
            mimeType,
            source: "source" in image ? image.source : undefined,
            file:
              "file" in image &&
              image.file instanceof File &&
              !isHeicImageFile({ name: image.name, type: image.mimeType })
                ? image.file
                : null,
          },
        ]
      : [];
  });
  if (previewableImages.length === 0) {
    return null;
  }
  const selectedIndex = previewableImages.findIndex((image) => image.id === selectedImageId);
  if (selectedIndex < 0) {
    return null;
  }
  return {
    images: previewableImages.map((image) => ({
      src: image.src,
      name: image.name,
      mimeType: image.mimeType,
      ...(onSaveImageEdit && image.file
        ? {
            edit: {
              file: image.file,
              name: image.name,
              mimeType: image.mimeType,
              save: (file: File) => onSaveImageEdit(image.id, file),
            },
          }
        : {}),
      ...(image.source?.kind === "snap-shot"
        ? {
            source: image.source,
            onCopySnapshot: onCopySnapshot ? () => onCopySnapshot(image.id) : undefined,
          }
        : {}),
    })),
    index: selectedIndex,
  };
}
