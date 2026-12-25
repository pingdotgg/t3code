import type { ChatAttachment } from "@t2code/contracts/chatAttachment";
import type { ModelSelection } from "@t2code/contracts/modelSelection";
import type {
  ResponseContextRecord,
  OrchestrationMessageContext,
} from "@t2code/contracts/composerContext";
import type { MessageId, RunId, ThreadId } from "@t2code/contracts/baseSchemas";
import { makeQueuedRunEditStore } from "@t2code/client-runtime/queued-run-edit";
import type { ComposerThreadTarget } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";

export interface EditingQueuedRun {
  readonly id: string;
  readonly originalAttachments: ReadonlyArray<ChatAttachment>;
  readonly saveOutcome: "not-sent" | "uncertain" | "accepted";
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly originalText: string;
  readonly originalModelSelection?: ModelSelection;
  readonly followsThreadSelection: boolean;
  readonly originalReplyContextId?: ResponseContextRecord["contextId"] | undefined;
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
}

// Keyed by the route thread, so an edit survives navigating away and back.
export const queuedRunEdits = makeQueuedRunEditStore<EditingQueuedRun>({
  registry: appAtomRegistry,
  label: "web-queued-run-edits",
});

/** Matches `queuedRunEditDraftId`, from the store's thread key. */
export function queuedEditDraftKey(threadKey: string, runId: RunId) {
  return `queued-edit:${threadKey}:${encodeURIComponent(runId)}`;
}

export function isQueuedEditDraftOwned(target: ComposerThreadTarget) {
  return (
    typeof target === "string" &&
    Object.entries(appAtomRegistry.get(queuedRunEdits.atom)).some(
      ([key, edit]) => queuedEditDraftKey(key, edit.runId) === target,
    )
  );
}
