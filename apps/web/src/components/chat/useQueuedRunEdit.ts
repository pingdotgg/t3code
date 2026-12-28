import { getMessages, useMessages, msg } from "gt-react";
import { trimMessageText } from "@t3tools/shared/model";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useAtomValue } from "@effect/atom-react";
import {
  makeQueuedRunEditStore,
  makeQueuedRunsAtom,
  queuedRunEditBlockedReason,
  makeQueuedRunEditHolder,
  withoutRemovedScreenshots,
} from "@t3tools/client-runtime/queued-run-edit";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { deriveThreadQueueWorkflowState } from "@t3tools/client-runtime/state/thread-workflows";
import type { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextRecord,
  EnvironmentContextRecord,
  ResponseContextRecord,
  OrchestrationMessageContext,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  restoreAttachmentOnlyBootstrapPrompt,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, type RefObject } from "react";
import { useAssetUrls } from "../../assets/assetUrls";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  queuedRunEditDraftId,
  readComposerDraftPrompt,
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
import { asKnownContextRecord, buildMessageContext } from "../../lib/composerContextRecords";
import {
  collectInlineContextIds,
  removeInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { readFileAsDataUrl } from "../../lib/imageCompression";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ComposerSubmissionIntent } from "../../composer-logic";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../../state/server";
import { readPreparedConnection } from "../../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { randomUUID } from "../../lib/utils";
import { saveVoiceRecording } from "../../lib/voiceRecordingStore";
import { hasActiveVoiceInput, moveVoiceInputToDraft } from "../../speech/voiceInputSession";
import { useAtomCommand } from "../../state/use-atom-command";
import { recordingFile } from "../files/voiceWaveform";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ChatComposerHandle } from "./ChatComposer";
import {
  environmentFileUploadLimit,
  fileAttachmentCapabilityBlockReason,
} from "./composerAttachmentFiles";
import { composerDraftContentChanged } from "./composerSend.logic";
import {
  attachmentContextIdsForRecord,
  backfillResumedQueuedEditDraft,
  discardQueuedEditDraft,
  draftContextRecords,
  hydrateQueuedEditContext,
  isQueuedFileAttachment,
  prepareQueuedEditAttachments,
  recoverQueuedMessageEdit,
  type HydratedQueuedEditContext,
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
  readonly originalContextRecords: ReadonlyArray<ComposerContextRecord>;
  readonly originalPreviewAnnotations: HydratedQueuedEditContext["originalPreviewAnnotations"];
  readonly lossyAnnotationIds: HydratedQueuedEditContext["lossyAnnotationIds"];
}

const NO_WORKFLOW = Atom.make(null);
const NO_SESSION = Atom.make(0);

// Keyed by the route thread, so an edit survives navigating away and back.
const queuedRunEdits = makeQueuedRunEditStore<EditingQueuedRun>({
  registry: appAtomRegistry,
  label: "web-queued-run-edits",
  createClientId: randomUUID,
});

/** Another window or device is editing this queued message. */
export const isQueuedRunHeldElsewhere = queuedRunEdits.isHeldElsewhere;
/** The agent is free and waits for the edit open here, so saving it sends it. */
export const queuedEditHoldsIdleAgent = queuedRunEdits.holdsIdleAgent;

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

/** The edit draft holds these, so one that is no longer in it was removed by the user. */
const isOwnedByEditDraft = (
  record: ComposerContextRecord,
  originalReplyContextId: ResponseContextRecord["contextId"] | undefined,
) => {
  switch (asKnownContextRecord(record)?.kind) {
    case "thread":
    case "environment":
    case "terminal":
    case "review-comment":
    case "preview-annotation":
    case "element":
      return true;
    case "response":
      return record.contextId === originalReplyContextId;
    default:
      return false;
  }
};

async function submitQueuedRunEdit(input: {
  readonly environmentId: EnvironmentId;
  readonly draftTarget: ComposerThreadTarget;
  readonly editing: EditingQueuedRun;
  readonly content: QueuedRunEditContent;
  readonly modelSelection?: ModelSelection;
  readonly holdId: string | undefined;
  readonly editQueuedRun: ReturnType<typeof useEditQueuedRunCommand>;
  readonly draftChanged: () => boolean;
}): Promise<string | null> {
  const m = await getMessages();
  const { environmentId, draftTarget, editing, content } = input;
  const editText = trimMessageText(content.prompt);
  const newAttachments = [...content.images, ...content.files];
  const uploadFiles = async (files: ReadonlyArray<ComposerFileAttachment>) => {
    const m = await getMessages();
    const validateFiles = () => {
      const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId) ?? null;
      const reason = fileAttachmentCapabilityBlockReason(
        {
          files,
          environmentId,
          attachmentUploadsCapabilityKnown: config !== null,
          supportsAttachmentUploads: config !== null,
          ...environmentFileUploadLimit(config, readPreparedConnection(environmentId)),
        },
        m,
      );
      if (reason !== null) throw new Error(reason);
    };
    validateFiles();
    for (const file of files) startAttachmentUpload({ environmentId, image: file, draftTarget });
    await awaitAttachmentUploads(files.map((file) => file.id));
    await refreshExpiredAttachmentUploads({ environmentId, images: files, draftTarget });
    validateFiles();
    const uploaded = getUploadedAttachments({ environmentId, images: files });
    if (uploaded === null)
      throw new Error((await getMessages())(msg("Retry or remove failed uploads before saving.")));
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
    const keptRecords = (editing.context?.records ?? []).filter(
      (record) =>
        !isOwnedByEditDraft(record, editing.originalReplyContextId) &&
        (!("attachmentId" in record) ||
          editing.existingAttachments.some((attachment) => attachment.id === record.attachmentId)),
    );
    const draftRecords =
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
    const newRecords = draftRecords.map((record) => {
      const known = asKnownContextRecord(record);
      if (known?.kind !== "preview-annotation") return record;
      const original = editing.originalPreviewAnnotations.get(known.annotationId);
      if (!original) return record;
      return known.screenshotContextId === undefined
        ? original
        : { ...original, screenshotContextId: known.screenshotContextId };
    });
    const result = await input.editQueuedRun({
      environmentId,
      input: {
        threadId: editing.threadId,
        runId: editing.runId,
        holdId: input.holdId,
        text: restoreAttachmentOnlyBootstrapPrompt(editText, uploads.length > 0),
        ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
        edit: {
          messageId: editing.messageId,
          attachments: uploads,
          context: {
            version: 1,
            records: withoutRemovedScreenshots([
              ...new Map(
                [...keptRecords, ...newRecords].map(
                  (record) => [record.contextId, record] as const,
                ),
              ).values(),
            ]),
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
  readonly serverProjection: Pick<ThreadStructure, "thread" | "runs" | "messages"> | null;
  readonly openQuestionCount: number;
  readonly promptRef: { current: string };
  readonly composerRef: RefObject<ChatComposerHandle | null>;
}) {
  const m = useMessages();
  const {
    environmentId,
    routeThreadRef,
    currentRouteThreadKeyRef,
    threadDraftTarget,
    activeThreadId,
    serverProjection,
    openQuestionCount,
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
  const workflow = useAtomValue(
    editing === null
      ? NO_WORKFLOW
      : environmentThreadDetails.queueWorkflowAtom({ environmentId, threadId: editing.threadId }),
  );
  const draftTarget =
    editing === null ? threadDraftTarget : queuedRunEditDraftId(routeThreadRef, editing.runId);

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
  const holdsLossyAnnotation = useComposerDraftStore(
    (store) =>
      editing !== null &&
      editing.lossyAnnotationIds.size > 0 &&
      (store.draftsByThreadKey[
        queuedRunEditDraftId(routeThreadRef, editing.runId)
      ]?.previewAnnotations.some(({ id }) => editing.lossyAnnotationIds.has(id)) ??
        false),
  );
  // A stash entry holds only the draft, so it must hold everything a save would keep.
  const canMoveEditToStash =
    editing !== null &&
    editing.existingAttachments.length === 0 &&
    !holdsLossyAnnotation &&
    (editing.context?.records ?? []).every(
      (record) =>
        isOwnedByEditDraft(record, editing.originalReplyContextId) || "attachmentId" in record,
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
    if (isSaveInFlight()) {
      const store = useComposerDraftStore.getState();
      store.clearComposerContent(target);
      store.clearDraftThread(target);
    } else discardQueuedEditDraft(target);
  };

  const isSaveInFlight = () => editKey in appAtomRegistry.get(queuedRunEdits.savingAtom);

  // `resume` reopens an edit whose draft outlived it, keeping what the draft holds.
  const openEdit = async (request: EditQueuedRunRequest, resume: boolean) => {
    if (activeThreadId === null || isSaveInFlight()) return;
    const target = queuedRunEditDraftId(routeThreadRef, request.runId);
    const savedDraft = useComposerDraftStore.getState().getComposerDraft(target);
    // Another mount of the thread, or a StrictMode replay, may have reopened or settled it already.
    if (
      resume &&
      (queuedRunEdits.get(editKey) !== null || !composerDraftHasUserContent(savedDraft))
    )
      return;
    const threadRef = { environmentId, threadId: activeThreadId };
    const run = serverProjection?.runs.find((run) => run.id === request.runId);
    // A resumed edit whose message left the queue only settles, so there is nothing to hold.
    const hold =
      resume && run?.status !== "queued"
        ? null
        : await queuedRunEdits.acquireHold(
            editKey,
            request.runId,
            makeQueuedRunEditHolder({
              registry: appAtomRegistry,
              command: threadEnvironment.holdQueuedRunForEdit,
              sessionGenerationAtom: environmentCatalog.sessionGenerationAtom,
              ...threadRef,
              runId: request.runId,
            }),
          );
    if (typeof hold === "string") {
      // A refused message was sent, removed or opened elsewhere, which its row shows by itself.
      if (hold === "unreachable" && !resume)
        toastManager.add({ type: "error", title: m(msg("The environment is not connected.")) });
      return;
    }
    const openRunId = queuedRunEdits.get(editKey)?.runId;
    if (openRunId !== undefined && openRunId !== request.runId) clearEditDraft(openRunId);
    const sentText = stripAttachmentOnlyBootstrapPrompt(request.text);
    const message = serverProjection?.messages.find((message) => message.id === request.messageId);
    const context = message?.context;
    const referenced = new Set(collectInlineContextIds(sentText));
    const hydrated = hydrateQueuedEditContext({ threadId: activeThreadId, sentText, context });
    const followsThreadSelection = message?.followsThreadSelection === true;
    const originalModelSelection = followsThreadSelection
      ? serverProjection?.thread.modelSelection
      : run?.modelSelection;
    if (!resume) {
      const store = useComposerDraftStore.getState();
      store.clearComposerContent(target);
      store.clearDraftThread(target);
      store.setPrompt(target, hydrated.text);
      if (run && !followsThreadSelection)
        store.setModelSelection(target, run.modelSelection, {
          explicit: true,
          replaceOptions: true,
        });
      store.setThreadContexts(target, hydrated.threadContexts);
      store.setEnvironmentContexts(target, hydrated.environmentContexts);
      store.setTerminalContexts(target, hydrated.terminalContexts);
      store.setReviewComments(target, hydrated.reviewComments);
      store.setPreviewAnnotations(target, hydrated.previewAnnotations);
      if (hydrated.reply) store.setReplyTo(target, hydrated.reply);
    } else {
      backfillResumedQueuedEditDraft(target, hydrated);
    }
    // Loading a record can relabel its chip, so the untouched edit is what the draft now holds.
    const hydratedDraft = resume ? null : useComposerDraftStore.getState().getComposerDraft(target);
    const originalText = hydratedDraft?.prompt ?? hydrated.text;
    const originalContextRecords = draftContextRecords(hydratedDraft ?? hydrated);
    // Only the prompt was saved. As in the composer, a file goes with its last chip; an image stays.
    const savedChipIds = resume ? new Set(collectInlineContextIds(savedDraft?.prompt ?? "")) : null;
    const existingAttachments =
      savedChipIds === null
        ? request.attachments
        : request.attachments.filter((attachment) => {
            if (!isQueuedFileAttachment(attachment)) return true;
            const chips = attachmentContextIdsForRecord(context, attachment).filter((contextId) =>
              referenced.has(contextId),
            );
            return chips.length === 0 || chips.some((contextId) => savedChipIds.has(contextId));
          });
    queuedRunEdits.begin(
      editKey,
      {
        threadId: activeThreadId,
        runId: request.runId,
        messageId: request.messageId,
        originalText,
        followsThreadSelection,
        ...(originalModelSelection ? { originalModelSelection } : {}),
        originalAttachments: request.attachments,
        existingAttachments,
        context,
        originalReplyContextId: hydrated.reply?.contextId,
        originalContextRecords,
        originalPreviewAnnotations: hydrated.originalPreviewAnnotations,
        lossyAnnotationIds: hydrated.lossyAnnotationIds,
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
        hold,
        // Sent or cancelled from another client, or sent after this one lost
        // its connection and with it the hold. What was typed or is still being
        // said goes on in the thread's own draft. Edits outlive navigation, so
        // the toast is unscoped and names the thread: the user may be anywhere.
        onRunLeftQueue: (_, edit, originalSent) => {
          const editTarget = queuedRunEditDraftId(routeThreadRef, edit.runId);
          const recovery = recoverQueuedMessageEdit({
            editTarget,
            threadTarget: threadDraftTarget,
            dictating: hasActiveVoiceInput(composerTargetKey(editTarget)),
            originalText: edit.originalText,
            ...(edit.originalModelSelection
              ? { originalModelSelection: edit.originalModelSelection }
              : {}),
            originalReplyTo: hydrated.reply,
            originalContextRecords: edit.originalContextRecords,
            removedExistingAttachment:
              edit.existingAttachments.length < edit.originalAttachments.length,
            existingAttachmentContextIds: (edit.context?.records ?? []).flatMap((record) =>
              (record.kind === "image" || record.kind === "file") && "attachmentId" in record
                ? [record.contextId]
                : [],
            ),
          });
          moveVoiceInputToDraft(composerTargetKey(editTarget), {
            ownerKey: composerTargetKey(threadDraftTarget),
            readStoredText: () => readComposerDraftPrompt(threadDraftTarget),
            commitStoredText: (text) =>
              useComposerDraftStore.getState().setPrompt(threadDraftTarget, text),
            attachRecording: async (wav, addition) => {
              const file = recordingFile(wav);
              const { addedIds } = useComposerDraftStore.getState().addFiles(
                threadDraftTarget,
                [
                  {
                    type: "file",
                    id: randomUUID(),
                    name: file.name,
                    mimeType: file.type,
                    sizeBytes: file.size,
                    file,
                  },
                ],
                { addition },
              );
              if (addedIds.length === 0) throw new Error("The thread draft has no room left.");
              saveVoiceRecording(file);
            },
          });
          if (recovery === "clean") return;
          const title = appAtomRegistry.get(
            environmentThreadShells.threadShellAtom(threadRef),
          )?.title;
          toastManager.add(
            stackedThreadToast({
              type: recovery === "discarded" ? "warning" : "info",
              title: !originalSent
                ? m(msg("Queued message is no longer queued"))
                : title === undefined
                  ? m(msg("The original message was already sent"))
                  : m(msg`The original message in “${{ title }}” was already sent`),
              description:
                recovery === "kept" && originalSent
                  ? m(
                      msg(
                        "Your full edit is in the composer. Check it before you send, so the agent doesn't get the same text twice.",
                      ),
                    )
                  : title === undefined
                    ? recovery === "kept"
                      ? m(msg("Your unsaved edit was kept in the composer."))
                      : m(msg("Your unsaved edit was discarded."))
                    : recovery === "kept"
                      ? m(msg`Your unsaved edit in “${{ title }}” was kept in the composer.`)
                      : m(msg`Your unsaved edit in “${{ title }}” was discarded.`),
            }),
          );
        },
      },
    );
    if (!resume) focusComposerSoon();
  };
  const beginEdit = useStableCallback((request: EditQueuedRunRequest) => openEdit(request, false));
  const resumeEdit = useStableCallback((request: EditQueuedRunRequest) => openEdit(request, true));

  // The open edit lives in memory but its draft is saved, so after a reload or crash only the
  // draft is left. Reopen its edit; a run that left the queue meanwhile settles it as usual.
  const findMessage = (run: { readonly userMessageId: MessageId }) =>
    serverProjection?.messages.find((message) => message.id === run.userMessageId);
  // Only runs whose message is loaded: one that is not cannot reopen and must not hide one that can.
  const savedEditRun = useComposerDraftStore((store) =>
    storedEdit === null
      ? serverProjection?.runs.find(
          (run) =>
            composerDraftHasUserContent(
              store.draftsByThreadKey[queuedRunEditDraftId(routeThreadRef, run.id)],
            ) && findMessage(run) !== undefined,
        )
      : undefined,
  );
  const savedEditMessage = savedEditRun && findMessage(savedEditRun);
  // Edit refuses to open while a question owns the composer, so the resume waits for its answer.
  const resumeBlocked =
    savedEditRun !== undefined &&
    serverProjection !== null &&
    queuedRunEditBlockedReason({ openQuestionCount }) !== null;
  // The saved draft can load before the connection its edit needs a hold over.
  const sessionGeneration = useAtomValue(
    savedEditRun === undefined
      ? NO_SESSION
      : environmentCatalog.sessionGenerationAtom(environmentId),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the saved draft and its message load from outside React
  useEffect(() => {
    if (savedEditRun === undefined || savedEditMessage === undefined) return;
    if (activeThreadId === null || resumeBlocked) return;
    if (savedEditRun.status === "queued" && sessionGeneration === 0) return;
    void resumeEdit({
      runId: savedEditRun.id,
      messageId: savedEditMessage.id,
      text: savedEditMessage.text,
      attachments: savedEditMessage.attachments,
    });
  }, [
    savedEditRun,
    savedEditMessage,
    activeThreadId,
    resumeBlocked,
    resumeEdit,
    sessionGeneration,
  ]);

  const cancelEdit = useStableCallback(() => {
    if (editing === null || isSaveInFlight()) return;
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
      (queued.startsOwnTurn && !workflow.promoteSkipsCompaction)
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
      holdId: queuedRunEdits.holdId(editKey),
      editQueuedRun: editQueuedRunCommand,
      draftChanged,
    });
    const changedAfterSave = error === null && draftChanged();
    const current = finishSave(error === null && !changedAfterSave);
    const activeEdit = appAtomRegistry.get(queuedRunEdits.atom)[editKey];
    const replacedByAnotherEdit = activeEdit !== undefined && activeEdit !== editing;
    // Once the edit has closed, there are no newer changes left to save again.
    // Nor should a settled save overwrite a different edit's error state.
    if (!replacedByAnotherEdit && (current || !changedAfterSave)) {
      setThreadError(
        editing.threadId,
        changedAfterSave
          ? m(msg("The earlier edit was saved. Review your newer changes and save again."))
          : error,
      );
    }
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
    }
    // A plain submit means "Update queued message"; only the opposite-action shortcut or
    // modifier-click asks to steer, as it does for a new follow-up.
    if (submission?.submissionIntent === "alternate" && submission.dispatchMode === "steer") {
      await steerSavedRun(editing);
    }
  };

  return {
    /** The agent is free and waits for this edit, so saving it sends it. */
    holdsIdleAgent: queuedEditHoldsIdleAgent(workflow, editing?.runId ?? null),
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
