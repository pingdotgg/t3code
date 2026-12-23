import { PastedTextAttachmentSource } from "@t3tools/contracts/chatAttachment";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import type { PickedAttachment } from "app-t3uikit";
import * as Schema from "effect/Schema";

import { t3Platform } from "../platform/native.ts";

export const SavedDraftAttachment = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["image", "video", "file"]),
  path: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
  thumbnailPath: Schema.String,
  source: Schema.optionalKey(PastedTextAttachmentSource),
});

/** Where the draft preview keeps its UTF-8 marked copy of an HTML attachment; null for other files. */
export function htmlPreviewCopyPath(attachment: PickedAttachment): string | null {
  return filePreviewKind(attachment) === "html" ? `${attachment.path}.preview.html` : null;
}

/** Deletes the attachments' cached copies. */
export function discardAttachmentFiles(attachments: ReadonlyArray<PickedAttachment>): void {
  for (const attachment of attachments) {
    void t3Platform()
      .removeCacheFiles(attachment.path)
      .catch(() => undefined);
    const previewCopy = htmlPreviewCopyPath(attachment);
    if (previewCopy !== null) {
      void t3Platform()
        .removeCacheFiles(previewCopy)
        .catch(() => undefined);
    }
    if (attachment.thumbnailPath !== "") {
      void t3Platform()
        .removeCacheFiles(attachment.thumbnailPath)
        .catch(() => undefined);
    }
  }
}
