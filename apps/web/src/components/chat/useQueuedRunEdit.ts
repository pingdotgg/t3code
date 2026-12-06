import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { useAtomValue } from "@effect/atom-react";
import {
  makeQueuedRunEditStore,
  makeQueuedRunsAtom,
} from "@t3tools/client-runtime/queued-run-edit";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { deriveThreadQueueWorkflowState } from "@t3tools/client-runtime/state/thread-workflows";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatAttachment,
  type ComposerContextRecord,
  type EnvironmentContextRecord,
  type ResponseContextRecord,
  type EnvironmentId,
  type MessageId,
  type ModelSelection,
  type OrchestrationMessageContext,
  type PreviewAnnotationPayload,
  type RunId,
  type ScopedThreadRef,
  type ThreadContextRecord,
  type ThreadId,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  restoreAttachmentOnlyBootstrapPrompt,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import { restoreTrailingTokenSpace } from "@t3tools/shared/composerInlineTokens";
import { Atom } from "effect/reactivity";
import { useEffect, type RefObject } from "react";
import { useAssetUrls } from "../../assets/assetUrls";
import {
  composerDraftHasUserContent,
  DraftId,
  parseQueuedRunEditDraftKey,
  queuedRunEditDraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
  releaseDraftAttachments,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { collectComposerPromptInlineTokens } from "../../composer-editor-mentions";
import { buildMessageContext, isResponseContextRecord } from "../../lib/composerContextRecords";
import {
  collectInlineContextIds,
  removeInlineContextReference,
} from "../../lib/composerContextReferences";
import { readFileAsDataUrl } from "../../lib/imageCompression";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ComposerSubmissionIntent } from "../../composer-logic";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../../state/server";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ChatComposerHandle } from "./ChatComposer";
import { fileAttachmentCapabilityBlockReason } from "./composerAttachmentFiles";
import { composerDraftContentChanged } from "./composerSend.logic";
import {
  attachmentContextIdsForRecord,
  discardQueuedEditDraft,
  prepareQueuedEditAttachments,
  recoverQueuedMessageEdit,
  retryPendingQueuedMessageEdit,
} from "./queuedMessageEdit";
import type { EditQueuedRunRequest } from "./QueuedRunsControl";
import type { QueuedMessageStashMove } from "./useComposerStash";

interface EditingQueuedRun {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly originalText: string;
  readonly originalModelSelection?: ModelSelection;
  readonly followsThreadSelection: boolean;
  readonly originalAttachments: ReadonlyArray<ChatAttachment>;
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly originalReplyContextId?: ResponseContextRecord["contextId"] | undefined;
}

// Keyed by the route thread, so an edit survives navigating away and back.
const queuedRunEdits = makeQueuedRunEditStore<EditingQueuedRun>({
  registry: appAtomRegistry,
  label: "web-queued-run-edits",
});

const EMPTY_QUIET_THREAD_ATOM = Atom.make<null>(null).pipe(Atom.keepAlive);

interface PendingQueuedEditRecovery {
  readonly runId: RunId;
  readonly editTarget: ComposerThreadTarget;
  readonly threadTarget: ComposerThreadTarget;
  readonly originalText: string;
  readonly originalModelSelection?: ModelSelection;
  readonly preserveExplicitModelSelection?: boolean;
  readonly originalReplyTo: ResponseContextRecord | null;
  readonly removedExistingAttachment: boolean;
  readonly existingAttachmentContextIds: ReadonlyArray<string>;
  readonly reason: "storage" | "limit" | "occupied";
}

// Tracks edits whose run left the queue but whose move into the thread draft failed (quota,
// capacity, or another tab's draft) so returning or retrying recovers them instead of stranding.
const pendingQueuedEditRecoveriesAtom = Atom.make<
  Readonly<Record<string, PendingQueuedEditRecovery>>
>({}).pipe(Atom.keepAlive, Atom.withLabel("web-queued-run-edit-recoveries"));

function writePendingQueuedEditRecovery(
  threadKey: string,
  recovery: PendingQueuedEditRecovery | null,
) {
  const current = appAtomRegistry.get(pendingQueuedEditRecoveriesAtom);
  if (recovery === null) {
    if (!(threadKey in current)) return;
    const next = { ...current };
    delete next[threadKey];
    appAtomRegistry.set(pendingQueuedEditRecoveriesAtom, next);
    return;
  }
  appAtomRegistry.set(pendingQueuedEditRecoveriesAtom, { ...current, [threadKey]: recovery });
}

function retryStoredPendingRecovery(
  threadKey: string,
  expectedRunId?: RunId,
): "kept" | "clean" | "occupied" | "limit" | "storage" | null {
  const pending = appAtomRegistry.get(pendingQueuedEditRecoveriesAtom)[threadKey];
  if (!pending) return null;
  if (expectedRunId !== undefined && pending.runId !== expectedRunId) return null;
  const result = retryPendingQueuedMessageEdit(pending);
  if (result === "kept" || result === "clean") {
    writePendingQueuedEditRecovery(threadKey, null);
    return result;
  }
  if (pending.reason !== result) {
    writePendingQueuedEditRecovery(threadKey, { ...pending, reason: result });
  }
  return result;
}

interface QueuedRunEditContent {
  readonly modelSelection: ModelSelection;
  readonly prompt: string;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly terminalContexts: ReadonlyArray<TerminalContextDraft>;
  readonly reviewComments: ReadonlyArray<ReviewCommentContext>;
  readonly previewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly environmentContexts: ReadonlyArray<EnvironmentContextRecord>;
  readonly replyTo?: ResponseContextRecord | null;
}

const isDraftOwnedRecord = (record: ComposerContextRecord) =>
  record.kind === "thread" || record.kind === "environment";

async function submitQueuedRunEdit(input: {
  readonly environmentId: EnvironmentId;
  readonly draftTarget: ComposerThreadTarget;
  readonly editing: EditingQueuedRun;
  readonly content: QueuedRunEditContent;
  readonly modelSelection?: ModelSelection;
  readonly editQueuedRun: ReturnType<typeof useEditQueuedRunCommand>;
  readonly draftChanged: () => boolean;
}): Promise<string | null> {
  const { environmentId, draftTarget, editing, content } = input;
  const editText = content.prompt.trim();
  const newAttachments = [...content.images, ...content.files];
  const uploadFiles = async (files: ReadonlyArray<ComposerFileAttachment>) => {
    const validateFiles = () => {
      const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId) ?? null;
      const reason = fileAttachmentCapabilityBlockReason({
        files,
        attachmentUploadsCapabilityKnown: config !== null,
        supportsAttachmentUploads: config !== null,
        maxFileAttachmentBytes:
          config?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null,
      });
      if (reason !== null) throw new Error(reason);
    };
    validateFiles();
    for (const file of files) startAttachmentUpload({ environmentId, image: file, draftTarget });
    await awaitAttachmentUploads(files.map((file) => file.id));
    await refreshExpiredAttachmentUploads({ environmentId, images: files, draftTarget });
    validateFiles();
    const uploaded = getUploadedAttachments({ environmentId, images: files });
    if (uploaded === null) throw new Error(m(msg("Retry or remove failed uploads before saving.")));
    return uploaded;
  };
  try {
    const uploads = await prepareQueuedEditAttachments({
      existingAttachments: editing.existingAttachments,
      images: content.images,
      files: content.files,
      readImage: readFileAsDataUrl,
      uploadFiles,
    });
    if (input.draftChanged())
      return m(msg("Draft changed while preparing this message. Review it and save again."));
    // The edit draft owns thread and machine mentions, so a chip removed while editing is dropped.
    const keptRecords = (editing.context?.records ?? []).filter(
      (record) =>
        !isDraftOwnedRecord(record) &&
        (!("attachmentId" in record) ||
          editing.existingAttachments.some((attachment) => attachment.id === record.attachmentId)),
    );
    const newRecords =
      buildMessageContext({
        terminalContexts: content.terminalContexts.filter(
          (context) => context.text.trim().length > 0,
        ),
        reviewComments: content.reviewComments,
        previewAnnotations: content.previewAnnotations,
        threadContexts: content.threadContexts,
        environmentContexts: content.environmentContexts,
        replyTo: content.replyTo ?? null,
        attachments: newAttachments.map((attachment, index) => ({
          attachment,
          attachmentId: uploads[editing.existingAttachments.length + index]?.id ?? attachment.id,
        })),
      })?.records ?? [];
    const result = await input.editQueuedRun({
      environmentId,
      input: {
        threadId: editing.threadId,
        runId: editing.runId,
        text: restoreAttachmentOnlyBootstrapPrompt(editText, uploads.length > 0),
        ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
        edit: {
          messageId: editing.messageId,
          attachments: uploads,
          context: {
            version: 1,
            records: [
              ...new Map(
                [...keptRecords, ...newRecords].map(
                  (record) => [record.contextId, record] as const,
                ),
              ).values(),
            ],
          },
        },
      },
    });
    return result._tag === "Failure" ? m(msg("Could not save the edited queued message.")) : null;
  } catch (error) {
    return thrownErrorMessage(error, m) ?? m(msg("Could not save the edited queued message."));
  }
}

function useEditQueuedRunCommand() {
  return useAtomCommand(threadEnvironment.editQueuedRun, { reportFailure: false });
}

/** Edits preserve the thread draft; attachment removals stay local until save. */
export function useQueuedRunEdit(input: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly threadDraftTarget: ComposerThreadTarget;
  readonly activeThreadId: ThreadId | null;
  readonly serverProjection: ThreadStructure | null;
  readonly promptRef: { current: string };
  readonly composerRef: RefObject<ChatComposerHandle | null>;
}) {
  const {
    environmentId,
    routeThreadRef,
    currentRouteThreadKeyRef,
    threadDraftTarget,
    activeThreadId,
    serverProjection,
    promptRef,
    composerRef,
  } = input;
  const editQueuedRunCommand = useEditQueuedRunCommand();
  const promoteQueuedRun = useAtomCommand(threadEnvironment.promoteQueuedRun);
  const cancelQueuedRun = useAtomCommand(threadEnvironment.cancelQueuedRun);
  const editKey = scopedThreadKey(routeThreadRef);
  const storedEdit = useAtomValue(queuedRunEdits.atom)[editKey] ?? null;
  const editing = activeThreadId === null ? null : storedEdit;
  const isSaving = useAtomValue(queuedRunEdits.savingAtom)[editKey] === true;
  const storedPendingRecovery = useAtomValue(pendingQueuedEditRecoveriesAtom)[editKey] ?? null;
  const pendingRecoveryDraft = useComposerDraftStore((state) =>
    storedPendingRecovery ? state.getComposerDraft(storedPendingRecovery.editTarget) : null,
  );
  const pendingRecoveryHasContent = composerDraftHasUserContent(pendingRecoveryDraft);
  const pendingRecovery =
    activeThreadId !== null && storedPendingRecovery !== null && pendingRecoveryHasContent
      ? storedPendingRecovery
      : null;
  const draftTarget =
    editing !== null
      ? queuedRunEditDraftId(routeThreadRef, editing.runId)
      : pendingRecovery !== null
        ? pendingRecovery.editTarget
        : threadDraftTarget;

  const syncRecoveredDraftPrompt = useStableCallback(
    (targetThreadKey: string, target: ComposerThreadTarget) => {
      if (currentRouteThreadKeyRef.current !== targetThreadKey) return;
      const activeEdit = appAtomRegistry.get(queuedRunEdits.atom)[targetThreadKey] ?? null;
      if (activeEdit !== null) {
        const activeEditTarget = queuedRunEditDraftId(routeThreadRef, activeEdit.runId);
        if (target !== activeEditTarget) return;
      } else {
        const activePending =
          appAtomRegistry.get(pendingQueuedEditRecoveriesAtom)[targetThreadKey] ?? null;
        if (
          activePending !== null &&
          composerDraftHasUserContent(
            useComposerDraftStore.getState().getComposerDraft(activePending.editTarget),
          ) &&
          target !== activePending.editTarget
        ) {
          return;
        }
      }
      const prompt = useComposerDraftStore.getState().getComposerDraft(target)?.prompt ?? "";
      promptRef.current = prompt;
      composerRef.current?.resetCursorState({ prompt });
    },
  );

  const quietThreadAtom =
    activeThreadId === null
      ? EMPTY_QUIET_THREAD_ATOM
      : environmentThreadDetails.quietThreadAtom(routeThreadRef);
  const quietThreadRuns = useAtomValue(quietThreadAtom)?.projection.runs ?? null;
  const activeQueuedRuns =
    serverProjection === null && quietThreadRuns === null
      ? null
      : serverProjection !== null && quietThreadRuns !== null
        ? serverProjection.runs.filter(
            (run) =>
              run.status === "queued" &&
              quietThreadRuns.some(
                (candidate) => candidate.id === run.id && candidate.status === "queued",
              ),
          )
        : (serverProjection?.runs ?? quietThreadRuns ?? []).filter(
            (run) => run.status === "queued",
          );
  const queuedRunIdsKey =
    activeQueuedRuns === null
      ? null
      : activeQueuedRuns
          .map((run) => run.id)
          .toSorted()
          .join("\0");
  const hasOrphanedEditDraft = useComposerDraftStore((state) =>
    Object.entries(state.draftsByThreadKey).some(([draftKey, draft]) => {
      const parsed = parseQueuedRunEditDraftKey(draftKey);
      return (
        parsed !== null &&
        parsed.threadRef.environmentId === routeThreadRef.environmentId &&
        parsed.threadRef.threadId === routeThreadRef.threadId &&
        composerDraftHasUserContent(draft)
      );
    }),
  );
  const threadDraftEmpty = useComposerDraftStore(
    (state) => !composerDraftHasUserContent(state.getComposerDraft(threadDraftTarget)),
  );

  const attemptPendingRecovery = useStableCallback(
    (targetEditKey: string, currentQueuedRunIdsKey: string | null) => {
      if (activeThreadId === null || editing !== null) return;
      const result = retryStoredPendingRecovery(targetEditKey);
      if (result === "kept") {
        syncRecoveredDraftPrompt(targetEditKey, threadDraftTarget);
        return;
      }
      if (result !== null) return;
      if (currentQueuedRunIdsKey === null) return;
      const store = useComposerDraftStore.getState();
      const queuedRunIds = new Set(
        currentQueuedRunIdsKey.length === 0 ? [] : currentQueuedRunIdsKey.split("\0"),
      );
      for (const [draftKey, draft] of Object.entries(store.draftsByThreadKey)) {
        const parsed = parseQueuedRunEditDraftKey(draftKey);
        if (
          parsed === null ||
          parsed.threadRef.environmentId !== routeThreadRef.environmentId ||
          parsed.threadRef.threadId !== routeThreadRef.threadId ||
          !composerDraftHasUserContent(draft)
        ) {
          continue;
        }
        if (queuedRunIds.has(parsed.runId)) continue;
        const orphanedEditTarget = DraftId.make(draftKey);
        const explicitModelSelection =
          draft.modelSelectionExplicit === true && draft.activeProvider !== null
            ? draft.modelSelectionByProvider[draft.activeProvider]
            : undefined;
        const moveResult = store.moveComposerContent(
          orphanedEditTarget,
          threadDraftTarget,
          explicitModelSelection ? { explicitModelSelection } : undefined,
        );
        if (moveResult === "ok") {
          store.clearComposerContent(orphanedEditTarget);
          store.clearDraftThread(orphanedEditTarget);
          syncRecoveredDraftPrompt(targetEditKey, threadDraftTarget);
          return;
        }
        writePendingQueuedEditRecovery(targetEditKey, {
          runId: parsed.runId,
          editTarget: orphanedEditTarget,
          threadTarget: threadDraftTarget,
          originalText: "",
          preserveExplicitModelSelection: true,
          originalReplyTo: null,
          removedExistingAttachment: false,
          existingAttachmentContextIds: [],
          reason: moveResult,
        });
        return;
      }
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending recovery record once the user clears or sends its draft
  useEffect(() => {
    if (storedPendingRecovery !== null && !pendingRecoveryHasContent) {
      writePendingQueuedEditRecovery(editKey, null);
    }
  }, [editKey, pendingRecoveryHasContent, storedPendingRecovery]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retries preserved queued-edit recovery when queue membership, thread, or draft occupancy changes
  useEffect(() => {
    if (activeThreadId === null || editing !== null) return;
    if (!hasOrphanedEditDraft && storedPendingRecovery === null) return;
    if (storedPendingRecovery !== null && !threadDraftEmpty) return;
    attemptPendingRecovery(editKey, queuedRunIdsKey);
  }, [
    activeThreadId,
    editKey,
    editing,
    queuedRunIdsKey,
    hasOrphanedEditDraft,
    storedPendingRecovery,
    threadDraftEmpty,
    attemptPendingRecovery,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retries pending queued-edit recovery when browser storage or window focus changes
  useEffect(() => {
    if (pendingRecovery === null || editing !== null) return;
    const onRetry = () => {
      attemptPendingRecovery(editKey, queuedRunIdsKey);
    };
    window.addEventListener("focus", onRetry);
    window.addEventListener("storage", onRetry);
    return () => {
      window.removeEventListener("focus", onRetry);
      window.removeEventListener("storage", onRetry);
    };
  }, [pendingRecovery, editing, editKey, queuedRunIdsKey, attemptPendingRecovery]);

  const imageResources = (editing?.existingAttachments ?? [])
    .filter((attachment) => attachment.type === "image")
    .map((attachment) => ({ _tag: "attachment" as const, attachmentId: attachment.id }));
  const imageUrls = useAssetUrls(environmentId, imageResources);
  const urlByAttachmentId = new Map(
    imageResources.map((resource, index) => [resource.attachmentId, imageUrls[index] ?? null]),
  );
  const originalReferencedContextIds =
    editing === null ? null : new Set(collectInlineContextIds(editing.originalText));
  const attachmentContextIds = (attachment: ChatAttachment) =>
    editing === null
      ? []
      : attachmentContextIdsForRecord(editing.context, attachment).filter((contextId) =>
          originalReferencedContextIds!.has(contextId),
        );
  // A stash entry holds only the draft, so it must hold everything a save would keep: thread and
  // machine records and the referenced reply live in the draft; any other kept record does not.
  const canMoveEditToStash =
    editing !== null &&
    editing.existingAttachments.length === 0 &&
    (editing.context?.records ?? []).every(
      (record) =>
        isDraftOwnedRecord(record) ||
        "attachmentId" in record ||
        (record.kind === "response" && record.contextId === editing.originalReplyContextId),
    );
  const editingAttachments =
    editing === null
      ? null
      : editing.existingAttachments.map((attachment) => ({
          attachment,
          url: urlByAttachmentId.get(attachment.id) ?? null,
          contextIds: attachmentContextIds(attachment),
        }));
  const existingAttachmentIds = new Set(
    (editing?.existingAttachments ?? []).map((attachment) => attachment.id),
  );
  const removedEditingAttachments =
    editing === null
      ? []
      : editing.originalAttachments
          .filter((attachment) => !existingAttachmentIds.has(attachment.id))
          .map((attachment) => ({
            attachment,
            contextIds: attachmentContextIds(attachment),
          }));

  const focusComposerSoon = () => {
    window.requestAnimationFrame(() => {
      if (currentRouteThreadKeyRef.current === editKey) composerRef.current?.focusAtEnd();
    });
  };
  const clearEditDraft = (runId: RunId) => {
    const target = queuedRunEditDraftId(routeThreadRef, runId);
    // A save in flight still sends these uploads.
    if (isSaving) {
      const store = useComposerDraftStore.getState();
      store.clearComposerContent(target);
      store.clearDraftThread(target);
    } else discardQueuedEditDraft(target);
  };

  const beginEdit = useStableCallback((request: EditQueuedRunRequest) => {
    if (activeThreadId === null) return;
    if (editing !== null && editing.runId !== request.runId) clearEditDraft(editing.runId);
    if (appAtomRegistry.get(pendingQueuedEditRecoveriesAtom)[editKey]?.runId === request.runId) {
      writePendingQueuedEditRecovery(editKey, null);
    }
    const target = queuedRunEditDraftId(routeThreadRef, request.runId);
    const sentText = stripAttachmentOnlyBootstrapPrompt(request.text);
    const message = serverProjection?.messages.find((message) => message.id === request.messageId);
    const context = message?.context;
    const referenced = new Set(collectInlineContextIds(sentText));
    const records = (context?.records ?? []).filter((record) => referenced.has(record.contextId));
    // A reply shows above the composer while its message is edited, not as a chip in the text.
    // Only the reply the text still points at: a removed or replaced one stays behind as a record.
    const reply = records.find(isResponseContextRecord);
    const text = restoreTrailingTokenSpace(
      reply ? removeInlineContextReference(sentText, reply.contextId).prompt : sentText,
      collectComposerPromptInlineTokens,
    );
    const store = useComposerDraftStore.getState();
    const run = serverProjection?.runs.find((run) => run.id === request.runId);
    const followsThreadSelection = message?.followsThreadSelection === true;
    const originalModelSelection = followsThreadSelection
      ? serverProjection?.thread.modelSelection
      : run?.modelSelection;
    const existingDraft = store.getComposerDraft(target);
    const hasSavedEditDraft =
      existingDraft !== null &&
      (composerDraftHasUserContent(existingDraft) ||
        (existingDraft.modelSelectionExplicit === true &&
          existingDraft.activeProvider !== null &&
          existingDraft.modelSelectionByProvider[existingDraft.activeProvider] !== undefined));
    if (hasSavedEditDraft) {
      if (run && !followsThreadSelection && existingDraft.activeProvider === null) {
        store.setModelSelection(target, run.modelSelection, {
          explicit: true,
          replaceOptions: true,
        });
      }
    } else {
      store.clearComposerContent(target);
      store.clearDraftThread(target);
      store.setPrompt(target, text);
      if (run && !followsThreadSelection)
        store.setModelSelection(target, run.modelSelection, {
          explicit: true,
          replaceOptions: true,
        });
      store.setThreadContexts(
        target,
        records.filter((record): record is ThreadContextRecord => record.kind === "thread"),
      );
      store.setEnvironmentContexts(
        target,
        records.filter(
          (record): record is EnvironmentContextRecord => record.kind === "environment",
        ),
      );
      if (reply) store.setReplyTo(target, reply);
    }
    const threadRef = { environmentId, threadId: activeThreadId };
    queuedRunEdits.begin(
      editKey,
      {
        threadId: activeThreadId,
        runId: request.runId,
        messageId: request.messageId,
        originalText: text,
        followsThreadSelection,
        ...(originalModelSelection ? { originalModelSelection } : {}),
        originalAttachments: request.attachments,
        existingAttachments: request.attachments,
        context,
        originalReplyContextId: reply?.contextId,
      },
      {
        runs: makeQueuedRunsAtom({
          threadId: activeThreadId,
          snapshot: threadEnvironment.snapshotAtom(environmentId),
          detailStatus: environmentThreadDetails.statusAtom(threadRef),
          runs: Atom.make(
            (get) =>
              get(environmentThreadDetails.quietThreadAtom(threadRef))?.projection.runs ?? null,
          ),
        }),
        // The run started or was cancelled from another client. A changed
        // edit moves into the thread's own draft when that draft is empty;
        // otherwise it is dropped. Edits outlive navigation, so the toast is
        // unscoped and names the thread: the user may be anywhere by now.
        onRunLeftQueue: (_, edit) => {
          const recoveryInput = {
            editTarget: queuedRunEditDraftId(routeThreadRef, edit.runId),
            threadTarget: threadDraftTarget,
            originalText: edit.originalText,
            ...(edit.originalModelSelection
              ? { originalModelSelection: edit.originalModelSelection }
              : {}),
            originalReplyTo: reply ?? null,
            removedExistingAttachment:
              edit.existingAttachments.length < edit.originalAttachments.length,
            existingAttachmentContextIds: (edit.context?.records ?? []).flatMap((record) =>
              (record.kind === "image" || record.kind === "file") && "attachmentId" in record
                ? [record.contextId]
                : [],
            ),
          };
          const recovery = recoverQueuedMessageEdit(recoveryInput);
          if (recovery === "clean") {
            writePendingQueuedEditRecovery(editKey, null);
            return;
          }
          const retryable =
            recovery === "storage" || recovery === "limit" || recovery === "occupied";
          if (retryable) {
            writePendingQueuedEditRecovery(editKey, {
              runId: edit.runId,
              ...recoveryInput,
              preserveExplicitModelSelection: true,
              reason: recovery,
            });
          } else {
            writePendingQueuedEditRecovery(editKey, null);
            if (recovery === "kept") {
              syncRecoveredDraftPrompt(editKey, threadDraftTarget);
            }
          }
          const title = appAtomRegistry.get(
            environmentThreadShells.threadShellAtom(threadRef),
          )?.title;
          const toastId = toastManager.add(
            stackedThreadToast({
              type:
                recovery === "kept"
                  ? "info"
                  : recovery === "discarded" || recovery === "occupied"
                    ? "warning"
                    : "error",
              title: m(msg("Queued message is no longer queued")),
              description:
                recovery === "limit"
                  ? m(msg("The attachment limit has been reached."))
                  : recovery === "storage"
                    ? m(
                        msg(
                          "Local storage is unavailable or full. Try again after freeing space or allowing storage.",
                        ),
                      )
                    : recovery === "occupied"
                      ? m(
                          msg(
                            "Another tab already has a draft for this thread. Your unsaved edit is still here.",
                          ),
                        )
                      : title === undefined
                        ? recovery === "kept"
                          ? m(msg("Your unsaved edit was kept in the composer."))
                          : m(msg("Your unsaved edit was discarded."))
                        : recovery === "kept"
                          ? m(msg`Your unsaved edit in “${{ title }}” was kept in the composer.`)
                          : m(msg`Your unsaved edit in “${{ title }}” was discarded.`),
              ...(retryable
                ? {
                    actionProps: {
                      children: m(msg("Retry")),
                      onClick: () => {
                        const retried = retryStoredPendingRecovery(editKey, edit.runId);
                        if (retried === "kept") {
                          syncRecoveredDraftPrompt(editKey, threadDraftTarget);
                          toastManager.close(toastId);
                        } else if (retried === "clean" || retried === null) {
                          toastManager.close(toastId);
                        }
                      },
                    },
                  }
                : {}),
            }),
          );
        },
      },
    );
    focusComposerSoon();
  });
  const cancelEdit = useStableCallback(() => {
    if (editing === null) return;
    clearEditDraft(editing.runId);
    queuedRunEdits.end(editKey);
    focusComposerSoon();
  });
  /** Cancels the queued run of an edit already written to the stash. */
  const removeEditedRun = useStableCallback(async (move: QueuedMessageStashMove) => {
    // Keeps the edit open, and out of the run-left-queue recovery, until the cancel settles.
    const finishRemoval = editing === null ? null : queuedRunEdits.startSave(editKey);
    if (editing === null || finishRemoval === null) {
      move.unstash();
      return false;
    }
    const { threadId, runId } = editing;
    const draftBeforeCancel = useComposerDraftStore.getState().getComposerDraft(draftTarget);
    const result = await cancelQueuedRun({ environmentId, input: { threadId, runId } });
    if (result._tag !== "Success") {
      move.unstash();
      finishRemoval(false);
      toastManager.add({
        type: "error",
        title: m(msg("Could not move the queued message to the stash")),
        description: m(msg("The message is still queued.")),
      });
      return false;
    }
    // Typing during the cancel is not in the stash entry; the run-left-queue recovery keeps it.
    const changedDuringCancel = composerDraftContentChanged(
      draftBeforeCancel,
      useComposerDraftStore.getState().getComposerDraft(draftTarget),
    );
    if (changedDuringCancel) {
      // The stash entry holds these uploads, so the recovery must not release them.
      for (const file of draftBeforeCancel?.files ?? []) {
        useComposerDraftStore.getState().removeFile(draftTarget, file.id);
      }
    }
    if (finishRemoval(!changedDuringCancel) && !changedDuringCancel) {
      // Clears the draft without releasing the uploads the stash entry now holds.
      move.clearComposer();
      discardQueuedEditDraft(queuedRunEditDraftId(routeThreadRef, runId));
      focusComposerSoon();
    }
    return true;
  });
  const removeEditingAttachment = useStableCallback((attachmentId: string) => {
    const removed = editing?.existingAttachments.find(
      (attachment) => attachment.id === attachmentId,
    );
    const contextIds = removed ? attachmentContextIdsForRecord(editing?.context, removed) : [];
    queuedRunEdits.update(editKey, (current) => ({
      ...current,
      existingAttachments: current.existingAttachments.filter(
        (attachment) => attachment.id !== attachmentId,
      ),
    }));
    if (editing !== null && contextIds.length > 0) {
      const target = queuedRunEditDraftId(routeThreadRef, editing.runId);
      const store = useComposerDraftStore.getState();
      const currentPrompt = store.getComposerDraft(target)?.prompt ?? "";
      const nextPrompt = contextIds.reduce(
        (prompt, contextId) => removeInlineContextReference(prompt, contextId).prompt,
        currentPrompt,
      );
      if (nextPrompt !== currentPrompt) store.setPrompt(target, nextPrompt);
    }
  });
  const restoreEditingAttachment = useStableCallback((attachment: ChatAttachment) => {
    queuedRunEdits.update(editKey, (current) => {
      const keptIds = new Set([
        ...current.existingAttachments.map((entry) => entry.id),
        attachment.id,
      ]);
      // Filtering the originals keeps the restored attachment in its original position.
      return {
        ...current,
        existingAttachments: current.originalAttachments.filter((entry) => keptIds.has(entry.id)),
      };
    });
  });

  // The same move as the queued row's "Send now" while a turn runs.
  const steerSavedRun = async (edited: EditingQueuedRun) => {
    const projection = appAtomRegistry.get(
      environmentThreadDetails.quietThreadAtom({ environmentId, threadId: edited.threadId }),
    )?.projection;
    if (!projection) return;
    const workflow = deriveThreadQueueWorkflowState(projection);
    const queued = workflow.queuedRuns.find(({ run }) => run.id === edited.runId);
    if (
      queued === undefined ||
      workflow.activeRun === null ||
      !workflow.canPromoteToSteer ||
      queued.stopBlocksPromotion ||
      (queued.run.freshContext === true && !workflow.promoteSkipsCompaction)
    ) {
      return;
    }
    await promoteQueuedRun({
      environmentId,
      input: {
        threadId: edited.threadId,
        queuedRunId: edited.runId,
        targetRunId: workflow.activeRun.id,
      },
    });
  };

  const saveEdit = async (
    content: QueuedRunEditContent,
    setThreadError: (threadId: ThreadId, error: string | null) => void,
    submission?: {
      readonly dispatchMode: ComposerDispatchMode;
      readonly submissionIntent: ComposerSubmissionIntent;
    },
  ) => {
    if (editing === null || isSaving) return;
    const newAttachments = [...content.images, ...content.files];
    if (
      editing.existingAttachments.length + newAttachments.length >
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    ) {
      setThreadError(
        editing.threadId,
        m(
          msg`A message can have at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments.`,
        ),
      );
      return;
    }
    // `onSend` puts the reply's reference before the text; a reply with no text is not a message.
    const promptWithoutReply = content.replyTo
      ? removeInlineContextReference(content.prompt, content.replyTo.contextId).prompt
      : content.prompt;
    if (
      promptWithoutReply.trim().length === 0 &&
      editing.existingAttachments.length === 0 &&
      newAttachments.length === 0
    ) {
      return;
    }
    // The save's result decides the edit's fate, even if the run starts meanwhile.
    const finishSave = queuedRunEdits.startSave(editKey);
    if (finishSave === null) return;
    const draftBeforeSave = useComposerDraftStore.getState().getComposerDraft(draftTarget);
    const draftChanged = () =>
      appAtomRegistry.get(queuedRunEdits.atom)[editKey] !== editing ||
      draftBeforeSave?.modelSelectionByProvider !==
        useComposerDraftStore.getState().getComposerDraft(draftTarget)?.modelSelectionByProvider ||
      composerDraftContentChanged(
        draftBeforeSave,
        useComposerDraftStore.getState().getComposerDraft(draftTarget),
      );
    const error = await submitQueuedRunEdit({
      environmentId,
      draftTarget,
      editing,
      content,
      ...(!editing.followsThreadSelection || draftBeforeSave?.modelSelectionExplicit
        ? { modelSelection: content.modelSelection }
        : {}),
      editQueuedRun: editQueuedRunCommand,
      draftChanged,
    });
    const changedAfterSave = error === null && draftChanged();
    setThreadError(
      editing.threadId,
      changedAfterSave
        ? m(msg("The earlier edit was saved. Review your newer changes and save again."))
        : error,
    );
    const current = finishSave(error === null && !changedAfterSave);
    if (!current) {
      // A failed save can recover into the thread draft; a newer edit can also retain resources.
      const drafts = Object.values(useComposerDraftStore.getState().draftsByThreadKey);
      const retainedIds = new Set(
        drafts.flatMap((draft) =>
          [...draft.images, ...draft.files].map((attachment) => attachment.id),
        ),
      );
      releaseDraftAttachments(
        newAttachments.filter((attachment) => !retainedIds.has(attachment.id)),
      );
      const retainedPreviews = new Set(
        drafts.flatMap((draft) => draft.images.map((image) => image.previewUrl)),
      );
      for (const image of content.images) {
        if (image.previewUrl.startsWith("blob:") && !retainedPreviews.has(image.previewUrl)) {
          URL.revokeObjectURL(image.previewUrl);
        }
      }
      return;
    }
    if (error !== null) return;
    if (changedAfterSave) return;
    releaseDraftAttachments(newAttachments);
    clearEditDraft(editing.runId);
    if (currentRouteThreadKeyRef.current === editKey) {
      promptRef.current = "";
      composerRef.current?.resetCursorState();
      focusComposerSoon();
    }
    // A plain submit means "Update queued message"; only the opposite-action shortcut or
    // modifier-click asks to steer, as it does for a new follow-up.
    if (submission?.submissionIntent === "alternate" && submission.dispatchMode === "steer") {
      await steerSavedRun(editing);
    }
  };

  return {
    editingRunId: editing?.runId ?? null,
    isEditing: editing !== null,
    isSaving,
    draftTarget,
    editingAttachments,
    removedEditingAttachments,
    beginEdit,
    cancelEdit,
    canMoveEditToStash,
    removeEditedRun,
    removeEditingAttachment,
    restoreEditingAttachment,
    saveEdit,
  };
}
