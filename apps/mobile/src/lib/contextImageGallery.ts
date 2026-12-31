import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { imageMimeType } from "@t3tools/shared/image";
import type { FilePreviewItem } from "../components/ui/FilePreviewModal.types";
import { composerImageGallery } from "./composerImageGallery";
import type { DraftComposerAttachment } from "./composerImages";
import { remoteAttachmentImageSource } from "./filePreviewGallery";

export function contextImageGallery(
  records: readonly ComposerContextRecord[],
  attachments: readonly DraftComposerAttachment[],
  environmentId?: EnvironmentId,
): FilePreviewItem[] {
  return records.flatMap((record): FilePreviewItem[] => {
    if (!("attachmentId" in record) || (record.kind !== "image" && imageMimeType(record) === null))
      return [];
    const local = attachments.find((item) => item.id === record.attachmentId);
    if (local) return composerImageGallery([local]);
    return environmentId
      ? [remoteAttachmentImageSource(environmentId, record.attachmentId, record)]
      : [];
  });
}
