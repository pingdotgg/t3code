import {
  resolveViewedImageAsset,
  viewedImageMarkdownSource,
} from "@t3tools/client-runtime/work-log/presentation";
import type { ChatAttachment, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { imageMimeType } from "@t3tools/shared/image";
import type {
  FilePreviewItem,
  FilePreviewSource,
} from "../../components/ui/FilePreviewModal.types";
import { composerImageGallery } from "../../lib/composerImageGallery";
import {
  filePreviewGallery,
  filePreviewKey,
  remoteAttachmentImageSource,
} from "../../lib/filePreviewGallery";
import { markdownImageSources } from "../../lib/markdownImageSources";
import { resolveMarkdownMediaPreview } from "../../lib/markdownMedia";
import type { ThreadFeedRow } from "./pending-thread-feed";

export interface MessageImageGalleryContext {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null | undefined;
}

export function messageImageGallery(
  message: { readonly text: string; readonly attachments?: readonly ChatAttachment[] },
  context: MessageImageGalleryContext,
): FilePreviewItem[] {
  const images: FilePreviewItem[] = [];
  for (const attachment of message.attachments ?? []) {
    if (attachment.type !== "image" && imageMimeType(attachment) === null) continue;
    images.push(remoteAttachmentImageSource(context.environmentId, attachment.id, attachment));
  }
  for (const href of markdownImageSources(message.text)) {
    const preview = resolveMarkdownMediaPreview(href, { ...context, imageEmbed: true });
    if (preview?.kind === "image") images.push(preview.source);
  }
  return images;
}

/** Collects every user and agent image in a thread feed in chronological order. */
export function threadFeedImageGallery(
  feed: readonly ThreadFeedRow[],
  context: MessageImageGalleryContext,
): FilePreviewItem[] {
  const images: FilePreviewItem[] = [];
  const seen = new Set<string>();
  const push = (item: FilePreviewItem) => {
    const key = filePreviewKey(item);
    if (seen.has(key)) return;
    seen.add(key);
    images.push(item);
  };

  for (const entry of feed) {
    if (entry.type === "message") {
      for (const item of messageImageGallery(entry.message, context)) push(item);
      for (const item of composerImageGallery(
        entry.pendingMessage?.attachments ?? [],
        context.environmentId,
      )) {
        push(item);
      }
      continue;
    }
    if (entry.type === "guest-pending") {
      for (const item of messageImageGallery(entry.message, context)) push(item);
      continue;
    }
    if (entry.type === "sent-message") {
      for (const item of messageImageGallery({ text: entry.text }, context)) push(item);
      continue;
    }
    if (entry.type === "viewed-images") {
      for (const { path, pending } of entry.images) {
        if (pending) continue;
        const viewed = resolveViewedImageAsset(path, {
          threadId: context.threadId,
          workspaceRoot: context.workspaceRoot,
        });
        if (!viewed) continue;
        const media = resolveMarkdownMediaPreview(viewedImageMarkdownSource(path), {
          ...context,
          imageEmbed: true,
        });
        const actionsSource = media?.source.actionsSource;
        push({
          kind: "image",
          environmentId: context.environmentId,
          resource: viewed.resource,
          ...(viewed.alt ? { name: viewed.alt } : {}),
          ...(viewed.srcFragment === undefined ? {} : { srcFragment: viewed.srcFragment }),
          ...(actionsSource && "resource" in actionsSource
            ? { actionsSource: { ...actionsSource, resource: viewed.resource } }
            : {}),
        });
      }
    }
  }

  return images;
}

/** Merges a tapped image source into the conversation-wide gallery while preserving any extra local items (e.g. tool output images). */
export function mergeConversationImageGallery(
  source: FilePreviewSource,
  conversationImages: readonly FilePreviewItem[],
): FilePreviewSource {
  if (source.kind !== "image" || conversationImages.length === 0) return source;
  const combined = source.gallery ? [...conversationImages, ...source.gallery] : conversationImages;
  const { gallery: _existing, ...selected } = source;
  return {
    ...selected,
    gallery: filePreviewGallery(selected, combined),
  };
}
