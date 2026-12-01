import type { ComposerContextRecord } from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";

import { decodeSentNote, NOTE_CONTEXT_KIND, noteIssueState } from "~/lib/noteContext";
import type { ChatImageAttachment } from "~/types";

import type { NotePreviewData, NotePreviewImage } from "./notePreviewData";

// Context ids are folded to a 48-character slug plus a digest of the full producer id. The send
// remaps attachmentId but keeps contextId, so the digest no longer matches; only the slug does.
function imageIdSlugPrefix(noteContextId: string): string {
  return `image_${noteContextId}:`
    .replace(/[^a-z0-9_-]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export function sentNotePreview(input: {
  contextId: string;
  recordsById: ReadonlyMap<string, ComposerContextRecord>;
  images: ReadonlyArray<ChatImageAttachment>;
  sentAt: string;
}): NotePreviewData | undefined {
  const sent = decodeSentNote(input.recordsById.get(input.contextId));
  if (sent === undefined) return undefined;

  const otherNoteIds: string[] = [];
  for (const record of input.recordsById.values()) {
    if (record.kind === NOTE_CONTEXT_KIND && record.contextId !== input.contextId) {
      otherNoteIds.push(record.contextId);
    }
  }
  const prefix = imageIdSlugPrefix(input.contextId);
  const prefixIsUnique = !otherNoteIds.some((id) => imageIdSlugPrefix(id) === prefix);
  const idFor = (noteId: string, attachmentId: string) =>
    toKindScopedComposerContextId("image", `${noteId}:${attachmentId}`);

  const images: NotePreviewImage[] = [];
  for (const record of input.recordsById.values()) {
    if (record.kind !== "image" || !("attachmentId" in record)) continue;
    const isOwn =
      record.contextId === idFor(input.contextId, record.attachmentId) ||
      (prefixIsUnique &&
        record.contextId.startsWith(prefix) &&
        !otherNoteIds.some((id) => record.contextId === idFor(id, record.attachmentId)));
    if (!isOwn) continue;
    images.push({
      id: record.attachmentId,
      name: record.name,
      previewUrl:
        input.images.find((image) => image.id === record.attachmentId)?.previewUrl ?? null,
    });
  }

  return {
    title: sent.title,
    state: noteIssueState(sent.state),
    repository: sent.repository,
    body: sent.text,
    truncated: sent.truncated,
    images,
    sentAt: input.sentAt,
  };
}
