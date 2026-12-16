import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { MessageResolver } from "../../i18n/messages.ts";
import { type DraftAttachment, draftAttachmentsAtom } from "../../state/composerAttachments.ts";
import { composerDraftsAtom } from "../../state/composerDrafts.ts";
import {
  type NewChatDraft,
  newChatComposerKey,
  savedNewChatDraftsAtom,
} from "../../state/newChat.ts";
import type { PendingTask } from "../../state/threadOutbox.ts";

/** apps/mobile's Draft rows under Unsent: a new thread typed but not sent. */
export type DraftTask = {
  readonly kind: "draft";
  readonly key: string;
  readonly draft: NewChatDraft;
  readonly composerKey: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly createdAt: string;
};

export type UnsentTask = PendingTask | DraftTask;

type UntitledDraftTask = Omit<DraftTask, "title"> & {
  readonly text: string;
  readonly attachments: ReadonlyArray<DraftAttachment>;
};

export const draftTasksAtom = Atom.make((get): ReadonlyArray<UntitledDraftTask> => {
  const texts = get(composerDraftsAtom);
  const tasks: UntitledDraftTask[] = [];
  for (const draft of Object.values(get(savedNewChatDraftsAtom))) {
    const composerKey = newChatComposerKey(draft);
    if (composerKey === null || draft.environmentId === null || draft.projectId === null) continue;
    const text = texts[composerKey]?.text ?? "";
    const attachments = get(draftAttachmentsAtom(composerKey));
    if (text.trim() === "" && attachments.length === 0) continue;
    tasks.push({
      kind: "draft",
      key: `draft-task:${draft.threadId}`,
      draft,
      composerKey,
      environmentId: draft.environmentId,
      projectId: draft.projectId,
      createdAt: draft.createdAt,
      text,
      attachments,
    });
  }
  return tasks.toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
}).pipe(Atom.withLabel("nitro:new-chat-draft-tasks"));

export function titledDraftTask(task: UntitledDraftTask, resolve: MessageResolver): DraftTask {
  const { text, attachments, ...rest } = task;
  return {
    ...rest,
    title: deriveThreadTitleSeed(
      {
        text,
        attachments: attachments.map((attachment) => ({
          type: attachment.kind === "image" ? "image" : "file",
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
        })),
      },
      resolve,
    ),
  };
}
