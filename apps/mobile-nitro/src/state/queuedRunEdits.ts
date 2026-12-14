import { makeQueuedRunEditStore } from "@t3tools/client-runtime/queued-run-edit";
import type {
  ChatAttachment,
  EnvironmentId,
  MessageId,
  ModelSelection,
  OrchestrationMessageContext,
  RunId,
  ThreadId,
} from "@t3tools/contracts";

import type { ComposerDraft } from "./composerDrafts.ts";
import { appAtomRegistry } from "./registry.ts";
import type { PendingReviewComment } from "./reviewComments.ts";

export interface QueuedRunEdit {
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly originalText: string;
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly modelSelection: ModelSelection;
  readonly followsThreadSelection: boolean;
  /** Quotes and comments added while editing. They live on the edit so they end with it. */
  readonly reviewComments: ReadonlyArray<PendingReviewComment>;
  /** The thread's unsent draft, set aside while the composer holds this edit and put back after. */
  readonly draft: ComposerDraft;
}

export const queuedRunEditKey = (ref: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) => `${ref.environmentId}:${ref.threadId}`;

export const queuedRunEdits = makeQueuedRunEditStore<QueuedRunEdit>({
  registry: appAtomRegistry,
  label: "nitro-queued-run-edits",
});
