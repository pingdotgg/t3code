import type { ReactElement } from "react";

import type { NoteChipRef } from "~/lib/noteContext";
import { useNoteAttachmentUrls } from "../../notes/noteAttachmentAsset";
import { NotePreviewHoverCard } from "../notePreview/NotePreviewCard";
import { composerNoteIssueRef, composerNotePreview, noteImageFiles } from "./composerNotePreview";
import { OpenNoteAction } from "./OpenNoteAction";
import { useComposerNoteDetail } from "./useComposerNoteDetail";

export function ComposerNoteHoverCard({
  noteRef,
  trigger,
}: {
  noteRef: NoteChipRef;
  trigger: ReactElement;
}) {
  const detail = useComposerNoteDetail(noteRef);
  const images = noteImageFiles(detail);
  const urls = useNoteAttachmentUrls(noteRef.environmentId, composerNoteIssueRef(noteRef), images);
  const previewUrls = new Map(images.map(({ name }, index) => [name, urls[index] ?? null]));
  return (
    <NotePreviewHoverCard
      note={composerNotePreview(noteRef, detail, previewUrls)}
      action={<OpenNoteAction target={noteRef} />}
      trigger={trigger}
    />
  );
}
