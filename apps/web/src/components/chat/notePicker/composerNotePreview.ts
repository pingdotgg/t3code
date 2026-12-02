import {
  IssueTrackerKind,
  type IssueAttachmentFile,
  type IssueDetail,
  type IssueRef,
} from "@t3tools/contracts";

import { noteIssueState, type NoteChipRef } from "~/lib/noteContext";
import type { NotePreviewData } from "../notePreview/notePreviewData";

export function composerNoteIssueRef({
  projectId,
  tracker,
  host,
  scope,
  key,
}: NoteChipRef): IssueRef {
  return { projectId, tracker: IssueTrackerKind.make(tracker), host, scope, key };
}

export function noteImageFiles(
  detail: IssueDetail | null | undefined,
): ReadonlyArray<IssueAttachmentFile> {
  return detail?.attachments?.filter((file) => file.mimeType.startsWith("image/")) ?? [];
}

export function composerNotePreview(
  ref: NoteChipRef,
  detail: IssueDetail | null | undefined,
  previewUrls: ReadonlyMap<string, string | null>,
): NotePreviewData {
  return {
    key: ref.key,
    title: detail?.title ?? ref.title,
    state: detail ? noteIssueState(detail.state.name) : null,
    repository: detail?.repository ?? null,
    body: detail?.body ?? "",
    truncated: false,
    images: noteImageFiles(detail).map(({ name }) => ({
      id: name,
      name,
      previewUrl: previewUrls.get(name) ?? null,
    })),
    sentAt: null,
  };
}
