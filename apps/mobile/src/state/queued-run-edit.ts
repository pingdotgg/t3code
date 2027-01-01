import { withoutVoiceReferences } from "@t3tools/client-runtime/user-message";
import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment, UploadChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-react-native";
import {
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  restoreTrailingTokenSpace,
} from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { collectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import {
  makeQueuedRunEditStore,
  resolveQueuedEditExit,
  withoutRemovedScreenshots,
  type QueuedRunsAtom,
} from "@t3tools/client-runtime/queued-run-edit";

import { referencedComposerContext, uploadedComposerContext } from "../lib/composerContext";
import { appAtomRegistry } from "./atom-registry";
import {
  abortComposerDraftOperations,
  hasComposerAttachmentImports,
  moveComposerAttachmentImports,
} from "./composerDraftOperations";
import { queuedEditDraftKey } from "./queued-edit-draft-key";
import { setThreadComposerError } from "./thread-composer-error";
import {
  clearComposerDraft,
  getComposerDraftSnapshot,
  mergeComposerDraftContent,
  removeComposerDraftAttachment,
  setComposerDraftContext,
  setComposerDraftText,
  updateComposerDraftSettings,
} from "./use-composer-drafts";

export interface QueuedRunEdit {
  readonly modelSelection?: ModelSelection;
  readonly followsThreadSelection?: boolean;
  readonly followsThreadSelectionOnUsageLimit?: boolean;
  readonly usageLimitObserved?: boolean;
  readonly modelSelectionPicked?: true;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly originalText: string;
  /** Includes files whose chips the user deleted; read `keptQueuedEditAttachments` instead. */
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext;
  /** Removing a server attachment changes the message even when the draft looks untouched. */
  readonly removedExistingAttachment?: true;
}

const queuedRunEdits = makeQueuedRunEditStore<QueuedRunEdit>({
  registry: appAtomRegistry,
  label: "mobile-queued-run-edits",
});

export { queuedEditDraftKey } from "./queued-edit-draft-key";

export const getQueuedRunEdit = queuedRunEdits.get;

export function recordQueuedRunEditModelPick(threadKey: string): void {
  queuedRunEdits.update(threadKey, (edit) => ({ ...edit, modelSelectionPicked: true }));
}

export function observeQueuedRunEditUsageLimit(threadKey: string): void {
  const edit = queuedRunEdits.get(threadKey);
  if (!edit?.followsThreadSelectionOnUsageLimit || edit.usageLimitObserved) return;
  queuedRunEdits.update(threadKey, (current) =>
    current?.runId === edit.runId ? { ...current, usageLimitObserved: true } : current,
  );
}

export function queuedEditDisplayModelSelection(input: {
  readonly edit: QueuedRunEdit | null;
  readonly usageLimitObserved: boolean;
  readonly draftModelSelection?: ModelSelection;
  readonly threadModelSelection?: ModelSelection | null;
}): ModelSelection | null {
  const followsLiveThread =
    input.edit?.modelSelectionPicked !== true &&
    (input.edit?.followsThreadSelection === true ||
      (input.edit?.followsThreadSelectionOnUsageLimit === true && input.usageLimitObserved));
  return followsLiveThread
    ? (input.threadModelSelection ??
        input.draftModelSelection ??
        input.edit?.modelSelection ??
        null)
    : (input.draftModelSelection ??
        input.edit?.modelSelection ??
        input.threadModelSelection ??
        null);
}

export function shouldSendQueuedEditModelSelection(input: {
  readonly followsThreadSelection?: boolean;
  readonly followsThreadSelectionOnUsageLimit?: boolean;
  readonly hasModelSelection: boolean;
  readonly modelSelectionChanged: boolean;
  readonly modelSelectionPicked?: boolean;
}): boolean {
  return input.followsThreadSelection === true
    ? input.hasModelSelection
    : input.followsThreadSelectionOnUsageLimit !== true ||
        input.modelSelectionChanged ||
        input.modelSelectionPicked === true;
}

/** A paste into an edit reuses these instead of copying them, so a failed copy cannot lose one. */
export function queuedEditAttachmentIds(draftKey: string): ReadonlySet<string> {
  for (const [threadKey, edit] of Object.entries(appAtomRegistry.get(queuedRunEdits.atom))) {
    if (queuedEditDraftKey(threadKey, edit.runId) === draftKey)
      return new Set(edit.existingAttachments.map((attachment) => attachment.id));
  }
  return new Set();
}

export const isQueuedRunEditSaving = (threadKey: string): boolean =>
  appAtomRegistry.get(queuedRunEdits.savingAtom)[threadKey] === true;

/**
 * The draft a sheet opened for `requestedKey` should edit now: a queued edit's
 * draft only while that edit is still open, else the thread's own draft.
 */
export function activeComposerDraftKey(
  threadKey: string,
  requestedKey: string,
  edit: QueuedRunEdit | null,
): string {
  if (requestedKey === threadKey) return threadKey;
  return edit !== null && queuedEditDraftKey(threadKey, edit.runId) === requestedKey
    ? requestedKey
    : threadKey;
}

export function useQueuedRunEdit(threadKey: string | null): QueuedRunEdit | null {
  const edits = useAtomValue(queuedRunEdits.atom);
  return threadKey === null ? null : (edits[threadKey] ?? null);
}

export function useQueuedRunEditSaving(threadKey: string | null): boolean {
  const saving = useAtomValue(queuedRunEdits.savingAtom);
  return threadKey !== null && threadKey in saving;
}

/**
 * The run started or was cancelled elsewhere. A changed edit goes back into
 * the thread's composer when that is empty; otherwise it is dropped. Either
 * way the thread says so, wherever the user is when it happens.
 */
function exitQueuedRunEdit(threadKey: string, edit: QueuedRunEdit): void {
  const editDraftKey = queuedEditDraftKey(threadKey, edit.runId);
  const editDraft = getComposerDraftSnapshot(editDraftKey);
  const threadDraft = getComposerDraftSnapshot(threadKey);
  // The started message keeps its own attachments, so their chips must not follow the edit back.
  const startedIds = new Set(
    edit.context?.records.flatMap((record) => ("attachmentId" in record ? [record.contextId] : [])),
  );
  const recoveredText = replaceComposerContextReferences(editDraft.text, (ref) =>
    startedIds.has(ref.contextId) ? "" : ref.source,
  );
  const importing = hasComposerAttachmentImports(editDraftKey);
  const editRestorable =
    recoveredText.trim().length > 0 || editDraft.attachments.length > 0 || importing;
  const modelChanged =
    editDraft.modelSelection !== undefined &&
    (edit.modelSelection === undefined ||
      !modelSelectionsEqual(editDraft.modelSelection, edit.modelSelection));
  const recovery = resolveQueuedEditExit({
    editChanged:
      modelChanged ||
      editDraft.text !== edit.originalText ||
      editDraft.attachments.length > 0 ||
      importing ||
      edit.removedExistingAttachment === true,
    // A cleared edit has nothing to put back, so it can only be discarded.
    threadDraftEmpty:
      editRestorable &&
      threadDraft.text.trim().length === 0 &&
      threadDraft.attachments.length === 0 &&
      !hasComposerAttachmentImports(threadKey),
  });
  if (recovery === "kept") {
    if (modelChanged)
      updateComposerDraftSettings(threadKey, { modelSelection: editDraft.modelSelection });
    // The merge publishes the draft before writing it, so a failed write only delays persistence to the next one.
    mergeComposerDraftContent(threadKey, {
      text: recoveredText,
      attachments: editDraft.attachments,
      ...(editDraft.context ? { context: editDraft.context } : {}),
    }).catch((error: unknown) => {
      console.warn("[queued-run-edit] could not persist the recovered edit", error);
    });
    moveComposerAttachmentImports(editDraftKey, threadKey);
  }
  clearComposerDraft(editDraftKey, { deferAttachmentCleanup: recovery === "kept" });
  if (recovery === "clean") return;
  setThreadComposerError(
    threadKey,
    recovery === "kept"
      ? msg("That message already started. Your edit is back in the composer.")
      : msg("That message already started, so the edit was discarded."),
  );
}

/** `runs` is the thread's runs; the edit ends when its run leaves the queue. */
export function beginQueuedRunEdit(
  threadKey: string,
  edit: QueuedRunEdit,
  runs: QueuedRunsAtom,
): void {
  if (isQueuedRunEditSaving(threadKey)) return;
  const previous = getQueuedRunEdit(threadKey);
  // Only Save or Cancel ends an edit; opening another would drop what was typed.
  if (previous !== null && previous.runId !== edit.runId) return;
  // The composer moves off the thread draft, so a paste or pick still running for it is dropped.
  abortComposerDraftOperations(threadKey);
  const draftKey = queuedEditDraftKey(threadKey, edit.runId);
  const draftText = stripAttachmentOnlyBootstrapPrompt(edit.originalText);
  const withoutVoice = withoutVoiceReferences(draftText, edit.context, edit.existingAttachments);
  const originalText = restoreTrailingTokenSpace(withoutVoice, (text) => [
    ...collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
    ...collectComposerModelMentions(text).filter((mention) => /\s/u.test(text[mention.end] ?? "")),
  ]);
  clearComposerDraft(draftKey);
  setComposerDraftText(draftKey, originalText);
  if (edit.modelSelection && !edit.followsThreadSelection)
    updateComposerDraftSettings(draftKey, { modelSelection: edit.modelSelection });
  setComposerDraftContext(
    draftKey,
    withoutVoice === draftText
      ? edit.context
      : referencedComposerContext(originalText, edit.context),
  );
  queuedRunEdits.begin(
    threadKey,
    { ...edit, originalText },
    { runs, onRunLeftQueue: exitQueuedRunEdit },
  );
}

export function removeQueuedRunEditAttachment(threadKey: string, attachmentId: string): void {
  const edit = getQueuedRunEdit(threadKey);
  if (edit === null) return;
  // Its chip goes too, or the saved message keeps a reference to an attachment it no longer has.
  removeComposerDraftAttachment(queuedEditDraftKey(threadKey, edit.runId), attachmentId);
  queuedRunEdits.update(threadKey, (edit) => ({
    ...edit,
    removedExistingAttachment: true,
    existingAttachments: edit.existingAttachments.filter(
      (attachment) => attachment.id !== attachmentId,
    ),
  }));
}

export function endQueuedRunEdit(
  threadKey: string,
  options?: { readonly deferAttachmentCleanup?: boolean },
): void {
  if (isQueuedRunEditSaving(threadKey)) return;
  const edit = getQueuedRunEdit(threadKey);
  if (edit === null) return;
  clearComposerDraft(queuedEditDraftKey(threadKey, edit.runId), options);
  queuedRunEdits.end(threadKey);
}

/**
 * Claims the open edit for a save; while it runs, the save's result decides the
 * edit's fate. Null when there is no edit or a save is already in flight.
 */
export const startQueuedRunEditSave = queuedRunEdits.startSave;

const attachmentIdsInContext = (context: OrchestrationMessageContext | undefined) =>
  new Set(
    context?.records.flatMap((record) => ("attachmentId" in record ? [record.attachmentId] : [])),
  );

// The composer reads the kept list on every keystroke; the edit's own text never changes.
const startedChipIds = new WeakMap<QueuedRunEdit, ReadonlySet<string>>();

/**
 * A server file that had a chip in the original text is dropped while the draft's context holds
 * no record for it, as a draft drops its own files, and kept again once such a record is back.
 * Images outlive their chips, as in a draft and on web.
 */
export function keptQueuedEditAttachments(
  edit: QueuedRunEdit,
  draftContext: OrchestrationMessageContext | undefined,
): ReadonlyArray<ChatAttachment> {
  let started = startedChipIds.get(edit);
  if (started === undefined) {
    started = attachmentIdsInContext(referencedComposerContext(edit.originalText, edit.context));
    startedChipIds.set(edit, started);
  }
  const live = attachmentIdsInContext(draftContext);
  const kept = edit.existingAttachments.filter(
    (attachment) =>
      attachment.type !== "file" || !started.has(attachment.id) || live.has(attachment.id),
  );
  // Keep the array identity while nothing is dropped so the strip sees no change.
  return kept.length === edit.existingAttachments.length ? edit.existingAttachments : kept;
}

/** Attachments replace wholesale; resend kept server attachments with uploads in composer order. */
export function resolveQueuedEditPayload(input: {
  readonly edit: QueuedRunEdit;
  readonly draftContext: OrchestrationMessageContext | undefined;
  readonly draftAttachments: ReadonlyArray<{ readonly id: string }>;
  readonly uploaded: ReadonlyArray<ChatAttachment | UploadChatAttachment>;
}): {
  readonly attachments: ReadonlyArray<ChatAttachment | UploadChatAttachment>;
  readonly context: OrchestrationMessageContext | undefined;
} {
  const attachments = [
    ...keptQueuedEditAttachments(input.edit, input.draftContext),
    ...input.uploaded,
  ];
  const rebound = uploadedComposerContext(
    input.draftContext,
    input.draftAttachments,
    input.uploaded,
  );
  const liveIds = new Set(
    attachments.flatMap((attachment) =>
      "id" in attachment && attachment.id ? [attachment.id] : [],
    ),
  );
  const records = withoutRemovedScreenshots(
    (rebound?.records ?? []).filter(
      (record) => !("attachmentId" in record) || liveIds.has(record.attachmentId),
    ),
  );
  // An omitted context keeps the message's old records, so clearing the last one is sent explicitly.
  const clearsRecords = records.length === 0 && (input.edit.context?.records.length ?? 0) > 0;
  return {
    attachments,
    context: records.length > 0 || clearsRecords ? { version: 1, records } : undefined,
  };
}
