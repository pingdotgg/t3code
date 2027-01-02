import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";
import type { OrchestrationV2MessageMediaCopies } from "@t3tools/contracts/orchestrationV2";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { imageMimeType } from "@t3tools/shared/image";
import type { FilePreviewItem } from "../../components/ui/FilePreviewModal.types";
import { remoteAttachmentImageSource } from "../../lib/filePreviewGallery";
import { markdownImageSources } from "../../lib/markdownImageSources";
import { resolveMarkdownMediaPreview } from "../../lib/markdownMedia";

export function messageImageGallery(
  message: {
    readonly text: string;
    readonly attachments?: readonly ChatAttachment[];
    readonly mediaCopies?: OrchestrationV2MessageMediaCopies | undefined;
  },
  context: {
    environmentId: EnvironmentId;
    threadId: ThreadId;
    workspaceRoot: string | null | undefined;
  },
): FilePreviewItem[] {
  const images: FilePreviewItem[] = [];
  for (const attachment of message.attachments ?? []) {
    if (attachment.type !== "image" && imageMimeType(attachment) === null) continue;
    images.push(remoteAttachmentImageSource(context.environmentId, attachment.id, attachment));
  }
  for (const href of markdownImageSources(message.text)) {
    const preview = resolveMarkdownMediaPreview(href, {
      ...context,
      imageEmbed: true,
      mediaCopies: message.mediaCopies,
    });
    if (preview?.kind === "image") images.push(preview.source);
  }
  return images;
}

/** The image as its message shows it: the copy kept of it, where there is one. */
export function withImageCopy(source: FilePreviewSource, copy: string | undefined) {
  if (copy === undefined || !("resource" in source) || source.resource._tag !== "media-file") {
    return source;
  }
  const resource = { ...source.resource, copy };
  const { actionsSource } = source;
  return {
    ...source,
    resource,
    ...(actionsSource && "resource" in actionsSource
      ? { actionsSource: { ...actionsSource, resource } }
      : {}),
  };
}
