import * as Atom from "effect/reactivity/Atom";

import type { DraftComposerAttachment } from "../lib/composerImages";
import { appAtomRegistry } from "./atom-registry";

interface PreparedAttachments {
  readonly draftKey: string;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
}

const preparedByImport = new Map<symbol, PreparedAttachments>();

/** Attachments that are ready while the rest of their batch is prepared, so they upload already. */
export const preparedComposerAttachmentsAtom = Atom.make<ReadonlyArray<PreparedAttachments>>(
  [],
).pipe(Atom.keepAlive);

function setPrepared(id: symbol, prepared: PreparedAttachments | null): void {
  if (prepared) preparedByImport.set(id, prepared);
  else if (!preparedByImport.delete(id)) return;
  appAtomRegistry.set(preparedComposerAttachmentsAtom, [...preparedByImport.values()]);
}

/**
 * Holds a batch's early uploads and files until `finish`. Call it right after the draft takes the
 * attachments: sooner stops their uploads, later keeps the files of rejected ones.
 */
export function trackPreparedAttachments(initialDraftKey: string) {
  const id = Symbol();
  let draftKey = initialDraftKey;
  let finished = false;
  return {
    add: (attachment: DraftComposerAttachment) => {
      if (finished) return;
      const attachments = [...(preparedByImport.get(id)?.attachments ?? []), attachment];
      setPrepared(id, { draftKey, attachments });
    },
    moveTo: (next: string) => {
      draftKey = next;
      const prepared = preparedByImport.get(id);
      if (prepared) setPrepared(id, { ...prepared, draftKey });
    },
    /** The batch with the ids of uploads that already finished. */
    withUploads: <Attachment extends DraftComposerAttachment>(
      attachments: ReadonlyArray<Attachment>,
    ): ReadonlyArray<Attachment> => {
      const prepared = preparedByImport.get(id)?.attachments ?? [];
      return attachments.map((attachment) => {
        const upload = prepared.find((candidate) => candidate.id === attachment.id);
        return upload?.uploadedAttachmentId === undefined
          ? attachment
          : {
              ...attachment,
              uploadedAttachmentId: upload.uploadedAttachmentId,
              uploadEnvironmentId: upload.uploadEnvironmentId,
            };
      });
    },
    finish: () => {
      finished = true;
      setPrepared(id, null);
    },
  };
}

/** Drafts-to-be that still own their files and uploads. */
export const preparedAttachmentOwners = (): ReadonlyArray<PreparedAttachments> => [
  ...preparedByImport.values(),
];

/** Kept out of the atom: the same uploads stay requested, so nothing needs to recompute. */
export function recordPreparedAttachmentUpload(uploaded: DraftComposerAttachment): void {
  for (const [id, prepared] of preparedByImport) {
    if (!prepared.attachments.some((attachment) => attachment.id === uploaded.id)) continue;
    preparedByImport.set(id, {
      ...prepared,
      attachments: prepared.attachments.map((attachment) =>
        attachment.id === uploaded.id ? uploaded : attachment,
      ),
    });
  }
}
