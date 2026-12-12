import { makeQueuedRunEditStore } from "@t3tools/client-runtime/queued-run-edit";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import type {
  ChatAttachment,
  EnvironmentId,
  MessageId,
  ModelSelection,
  OrchestrationMessageContext,
  RunId,
  ThreadId,
} from "@t3tools/contracts";

import { appAtomRegistry } from "./registry.ts";

export interface QueuedRunEdit {
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly originalText: string;
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  /** The queued message's records; a save keeps the ones whose chips its text still names. */
  readonly context?: OrchestrationMessageContext;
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

/** A save has already taken the edit's comments, so one added now would miss it. */
export const isQueuedRunEditSaving = (ref: Parameters<typeof queuedRunEditKey>[0]) =>
  queuedRunEditKey(ref) in appAtomRegistry.get(queuedRunEdits.savingAtom);

/**
 * The context a save sends. It replaces the message's, so the records whose chips `text` still
 * names go back with the ones `added` during the edit.
 */
export function queuedEditSaveContext(
  original: OrchestrationMessageContext | undefined,
  text: string,
  added: OrchestrationMessageContext | undefined,
): OrchestrationMessageContext | undefined {
  const named = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  for (const record of original?.records ?? []) {
    if (
      named.has(record.contextId) &&
      "screenshotContextId" in record &&
      record.screenshotContextId
    )
      named.add(record.screenshotContextId);
  }
  const records = [
    ...(original?.records ?? []).filter((record) => named.has(record.contextId)),
    ...(added?.records ?? []),
  ];
  return records.length === 0 ? undefined : { ...(original ?? { version: 1 }), records };
}
