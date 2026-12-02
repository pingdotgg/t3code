import type { ComposerContextRecord } from "@t3tools/contracts";

import { decodeSentNote, noteIssueState } from "~/lib/noteContext";
import type { ChatImageAttachment } from "~/types";

import type { NotePreviewData, NotePreviewImage } from "./notePreviewData";

export function sentNotePreview(input: {
  contextId: string;
  recordsById: ReadonlyMap<string, ComposerContextRecord>;
  images: ReadonlyArray<ChatImageAttachment>;
  sentAt: string;
}): NotePreviewData | undefined {
  const sent = decodeSentNote(input.recordsById.get(input.contextId));
  if (sent === undefined) return undefined;

  const images: NotePreviewImage[] = [];
  for (const record of input.recordsById.values()) {
    // The send remaps attachmentId but keeps contextId, so only contextId still names the owner.
    if (
      record.kind !== "image" ||
      !("attachmentId" in record) ||
      !sent.fileContextIds.includes(record.contextId)
    ) {
      continue;
    }
    images.push({
      id: record.attachmentId,
      name: record.name,
      previewUrl:
        input.images.find((image) => image.id === record.attachmentId)?.previewUrl ?? null,
    });
  }

  return {
    key: sent.key,
    title: sent.title,
    state: noteIssueState(sent.state),
    repository: sent.repository,
    body: sent.text,
    truncated: sent.truncated,
    images,
    sentAt: input.sentAt,
  };
}
