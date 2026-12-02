import type { IssueState } from "@t3tools/contracts";

export interface NotePreviewImage {
  readonly id: string;
  readonly name: string;
  readonly previewUrl: string | null;
}

export interface NotePreviewData {
  readonly key: string;
  readonly title: string;
  readonly state: IssueState | null;
  readonly repository: string | null;
  readonly body: string;
  readonly truncated: boolean;
  readonly images: ReadonlyArray<NotePreviewImage>;
  /** ISO time the message was sent; null for a note that has not been sent (composer hover). */
  readonly sentAt: string | null;
}
