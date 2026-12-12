import { makeQueuedRunEditStore } from "@t3tools/client-runtime/queued-run-edit";
import type {
  ChatAttachment,
  EnvironmentId,
  MessageId,
  ModelSelection,
  RunId,
  ThreadId,
} from "@t3tools/contracts";

import { appAtomRegistry } from "./registry.ts";

export interface QueuedRunEdit {
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly originalText: string;
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly modelSelection: ModelSelection;
  readonly followsThreadSelection: boolean;
}

export const queuedRunEditKey = (ref: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) => `${ref.environmentId}:${ref.threadId}`;

export const queuedRunEdits = makeQueuedRunEditStore<QueuedRunEdit>({
  registry: appAtomRegistry,
  label: "nitro-queued-run-edits",
});
