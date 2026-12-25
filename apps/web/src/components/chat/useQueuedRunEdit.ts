import { getMessages, useMessages, msg } from "gt-react";
import { trimMessageText } from "@t2code/shared/model";
import { thrownErrorMessage } from "@t2code/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import {
  makeQueuedRunsAtom,
  queuedRunEditBlockedReason,
} from "@t2code/client-runtime/queued-run-edit";
import type { ComposerDispatchMode } from "@t2code/client-runtime/state/composer-dispatch";
import type { ThreadStructure } from "@t2code/client-runtime/state/shell";
import { deriveThreadQueueWorkflowState } from "@t2code/client-runtime/state/thread-workflows";
import type { EnvironmentId, MessageId, RunId, ThreadId } from "@t2code/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatAttachment,
} from "@t2code/contracts/chatAttachment";
import type {
  ComposerContextRecord,
  EnvironmentContextRecord,
  ResponseContextRecord,
  ThreadContextRecord,
  ComposerContextDraft,
} from "@t2code/contracts/composerContext";
import type { ScopedThreadRef } from "@t2code/contracts/environment";
import type { PreviewAnnotationPayload } from "@t2code/contracts/ipc";
import type { ModelSelection } from "@t2code/contracts/modelSelection";
import { scopedThreadKey } from "@t2code/client-runtime/environment";
import {
  restoreAttachmentOnlyBootstrapPrompt,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t2code/shared/composerContextReferences";
import { restoreTrailingTokenSpace } from "@t2code/shared/composerInlineTokens";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, type RefObject } from "react";
import { useAssetUrls } from "../../assets/assetUrls";
import {
  composerDraftHasUserContent,
  queuedRunEditDraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  composerTargetKey,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
  releaseDraftAttachments,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { collectComposerPromptInlineTokens } from "@t2code/client-runtime/composer-editor/mentions";
import { buildMessageContext, isResponseContextRecord } from "../../lib/composerContextRecords";
import {
  collectInlineContextIds,
  removeInlineContextReference,
} from "@t2code/client-runtime/composer-editor/inline-context-references";
import { readFileAsDataUrl } from "../../lib/imageCompression";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ComposerSubmissionIntent } from "../../composer-logic";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../../state/server";
import { readPreparedConnection, readEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ChatComposerHandle } from "./ChatComposer";
import {
  environmentFileUploadLimit,
  fileAttachmentCapabilityBlockReason,
} from "./composerAttachmentFiles";
import { composerDraftContentChanged } from "./composerSend.logic";
import {
  attachmentContextIdsForRecord,
  discardQueuedEditDraft,
  isQueuedFileAttachment,
  prepareQueuedEditAttachments,
  stashExitedQueuedMessageEdit,
} from "./queuedMessageEdit";
import type { EditQueuedRunRequest } from "./QueuedRunsControl";
import type { QueuedMessageStashMove } from "./useComposerStash";
import {
  composerDraftSendGuard,
  prepareComposerSendContext,
} from "../../lib/prepareComposerSendContext";
import { AuthOrchestrationOperateScope } from "@t2code/contracts/auth";
import { useNavigate } from "@tanstack/react-router";
import { usePromptStashStore, MAX_STASH_ENTRIES } from "../../promptStashStore";
import { randomUUID } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { movePendingKeys } from "./pendingKeys";
import { queuedRunEdits, type EditingQueuedRun } from "./queuedRunEditState";

if (typeof window !== "undefined")
  window.addEventListener("beforeunload", (event) => {
    if (
      Object.keys(appAtomRegistry.get(queuedRunEdits.exitedAtom)).length ||
      Object.keys(appAtomRegistry.get(queuedRunEdits.savingAtom)).length
    ) {
      event.preventDefault();
      event.returnValue = "";
    }
  });

async function recoverExitedQueuedRun(input: {
  key: string;
  environmentId: EnvironmentId;
  routeThreadRef: ScopedThreadRef;
  threadTarget: ComposerThreadTarget;
  open: () => void;
}) {
  const m = await getMessages();

  const claim = queuedRunEdits.startRecovery(input.key);
  if (!claim) return;
  const edit = claim.edit;
  const target = queuedRunEditDraftId(input.routeThreadRef, edit.runId);
  const unchanged = composerDraftSendGuard(target);
  let entryId: string | null = null;
  try {
    const recovery = await stashExitedQueuedMessageEdit({
      editTarget: target,
      threadTarget: input.threadTarget,
      environmentId: input.environmentId,
      threadId: edit.threadId,
      runId: edit.runId,
      messageId: edit.messageId,
      originalText: edit.originalText,
      originalAttachments: edit.originalAttachments,
      existingAttachments: edit.existingAttachments,
      context: edit.context,
      saveOutcome: edit.saveOutcome,
      isCurrent: claim.isCurrent,
    });
    entryId = recovery?.entryId ?? null;
    recovery?.assertCurrent();
    if (!claim.isCurrent() || !unchanged())
      throw new Error(
        "The edit changed while recovery was saving. The current edit stays open; retry recovery.",
      );
    // Keys pasted into the edit follow the user to the thread's composer.
    movePendingKeys(composerTargetKey(target), composerTargetKey(input.threadTarget));
    useComposerDraftStore.getState().clearComposerContent(target);
    claim.finish(true);
    if (entryId) usePromptStashStore.getState().settleSendRecovery(entryId, false);
    if (entryId)
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: m(msg("Queued edit recovery saved")),
          timeout: 0,
          description: m(
            msg`The run left the queue. Your exact edit is in the prompt stash in its original thread. Restore it into an empty composer as a new send.${{
              value1: String(
                edit.saveOutcome === "uncertain"
                  ? " The earlier edit request may have committed; check the thread before sending again."
                  : edit.saveOutcome === "accepted"
                    ? " The earlier edit request was accepted; this copy contains later unsaved changes."
                    : " No new queued edit was sent.",
              ),
            }}`,
          ),
          actionProps: { children: m(msg("Open original thread")), onClick: input.open },
        }),
      );
  } catch (error) {
    if (entryId) usePromptStashStore.getState().settleSendRecovery(entryId, false);
    const currentDraft = useComposerDraftStore.getState().getComposerDraft(target);
    const retained = claim.isCurrent() && currentDraft !== null;
    claim.finish(false);
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: retained
          ? m(msg("Queued edit kept open for recovery"))
          : m(msg("Queued edit recovery did not finish")),
        timeout: 0,
        description: `${error instanceof Error ? error.message : "Recovery could not be saved."} ${retained ? "Keep this tab open and review the current edit's attachments before retrying recovery." : "The original edit changed or was removed. Review the current composer and any saved recovery copy before closing this tab."}`,
        actionProps: {
          children: m(msg("Retry recovery")),
          onClick: () => recoverExitedQueuedRun(input),
        },
        data: { secondaryActionProps: { children: m(msg("Open edit")), onClick: input.open } },
      }),
    );
  }
}
export interface QueuedRunEditContent {
  readonly modelSelection: ModelSelection;
  readonly prompt: string;
  readonly replyTo?: ResponseContextRecord | null;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly terminalContexts: ReadonlyArray<TerminalContextDraft>;
  readonly reviewComments: ReadonlyArray<ReviewCommentContext>;
  readonly previewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly environmentContexts: ReadonlyArray<EnvironmentContextRecord>;
  readonly contextDraft?: ComposerContextDraft | undefined;
}

/** The edit draft owns thread and machine mentions; removed chips drop them from the save. */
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
  readonly isCurrentQueued: () => boolean;
  readonly markSaveOutcome: (outcome: "uncertain" | "accepted") => void;
}): Promise<string | null> {
  const m = await getMessages();
  const { environmentId, draftTarget, editing, content } = input;
  const editText = trimMessageText(content.prompt);
  const draftStillCurrent = composerDraftSendGuard(draftTarget);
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
        attachments: newAttachments.map((attachment, index) => ({
          attachment,
          attachmentId: uploads[editing.existingAttachments.length + index]?.id ?? attachment.id,
        })),
      })?.records ?? [];
    const prepared = await prepareComposerSendContext({
      environmentId,
      text: editText,
      contextDraft: content.contextDraft,
      context: {
        version: 1,
        ...(editing.context?.guest ? { guest: editing.context.guest } : {}),
        records: [
          ...new Map(
            [
              ...keptRecords.filter((record) => record.kind !== "page" && record.kind !== "block"),
              ...newRecords,
            ].map((record) => [record.contextId, record] as const),
          ).values(),
        ],
      },
      isCurrentDraft: draftStillCurrent,
    });
    prepared.assertCurrent();
    if (!draftStillCurrent() || !input.isCurrentQueued())
      throw new Error(
        "The queued edit changed or left the queue. The unsaved edit is retained for recovery.",
      );
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      throw new Error("This connection cannot change queued messages.");
    input.markSaveOutcome("uncertain");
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
          ...(prepared.context ? { context: prepared.context } : {}),
        },
      },
    });
    if (result._tag === "Success") input.markSaveOutcome("accepted");
    return result._tag === "Failure"
      ? m(
          msg(
            "Could not save the edited queued message. Check the thread; its outcome may be uncertain.",
          ),
        )
      : null;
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
  const navigate = useNavigate();
  const editQueuedRunCommand = useEditQueuedRunCommand();
  const promoteQueuedRun = useAtomCommand(threadEnvironment.promoteQueuedRun);
  const cancelQueuedRun = useAtomCommand(threadEnvironment.cancelQueuedRun);
  const editKey = scopedThreadKey(routeThreadRef);
  const storedEdit = useAtomValue(queuedRunEdits.atom)[editKey] ?? null;
  const editing = activeThreadId === null ? null : storedEdit;
  const isSaving = useAtomValue(queuedRunEdits.savingAtom)[editKey] === true;
  const hasLeftQueue = useAtomValue(queuedRunEdits.exitedAtom)[editKey] === true;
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

  const recoveryInput = {
    key: editKey,
    environmentId,
    routeThreadRef,
    threadTarget: threadDraftTarget,
    open: () => {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: routeThreadRef.threadId },
      });
    },
  };
  const isSaveInFlight = () => editKey in appAtomRegistry.get(queuedRunEdits.savingAtom);

  // `resume` reopens an edit whose draft outlived it, keeping what the draft holds.
  const openEdit = (request: EditQueuedRunRequest, resume: boolean) => {
    if (activeThreadId === null || isSaveInFlight()) return;
    const target = queuedRunEditDraftId(routeThreadRef, request.runId);
    const savedDraft = useComposerDraftStore.getState().getComposerDraft(target);
    // Another mount of the thread, or a StrictMode replay, may have reopened or settled it already.
    if (
      resume &&
      (queuedRunEdits.get(editKey) !== null || !composerDraftHasUserContent(savedDraft))
    )
      return;
    if (
      appAtomRegistry.get(queuedRunEdits.exitedAtom)[editKey] ||
      (queuedRunEdits.get(editKey) !== null && !queuedRunEdits.isQueued(editKey)) ||
      (!queuedRunEdits.get(editKey) &&
        Object.keys(appAtomRegistry.get(queuedRunEdits.atom)).length >= MAX_STASH_ENTRIES)
    ) {
      toastManager.add({
        type: "warning",
        title: m(msg("Keep the retained queued edit")),
        description: m(
          msg(
            "Finish recovery of the existing edit before opening another. At most {limit} queued edits can stay open.",
          ),
          { limit: MAX_STASH_ENTRIES },
        ),
      });
      return;
    }
    if (editing !== null && editing.runId !== request.runId) clearEditDraft(editing.runId);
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
    const run = serverProjection?.runs.find((run) => run.id === request.runId);
    const followsThreadSelection = message?.followsThreadSelection === true;
    const originalModelSelection = followsThreadSelection
      ? serverProjection?.thread.modelSelection
      : run?.modelSelection;
    if (!resume) {
      const store = useComposerDraftStore.getState();
      store.clearComposerContent(target);
      store.clearDraftThread(target);
      store.setPrompt(target, text);
      if (run && !followsThreadSelection)
        store.setModelSelection(target, run.modelSelection, {
          explicit: true,
          replaceOptions: true,
        });
      store.setReplyTo(target, reply ?? null);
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
      store.setContextDraft(target, {
        selectors: [],
        records: (context?.records ?? []).filter(
          (record) => record.kind === "page" || record.kind === "block",
        ),
      });
    }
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
    const threadRef = { environmentId, threadId: activeThreadId };
    queuedRunEdits.begin(
      editKey,
      {
        id: randomUUID(),
        // A resumed edit may have been mid-save when the app closed.
        saveOutcome: resume ? "uncertain" : "not-sent",
        threadId: activeThreadId,
        runId: request.runId,
        messageId: request.messageId,
        originalText: text,
        followsThreadSelection,
        ...(originalModelSelection ? { originalModelSelection } : {}),
        originalAttachments: request.attachments,
        existingAttachments,
        context,
        originalReplyContextId: reply?.contextId,
      },
      {
        retainOnExit: true,
        runs: makeQueuedRunsAtom({
          threadId: activeThreadId,
          snapshot: threadEnvironment.snapshotAtom(environmentId),
          detailStatus: environmentThreadDetails.statusAtom(threadRef),
          runs: Atom.make(
            (get) =>
              get(environmentThreadDetails.quietThreadAtom(threadRef))?.projection.runs ?? null,
          ),
        }),
        onRunLeftQueue: () => {
          void recoverExitedQueuedRun(recoveryInput);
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
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- the saved draft and its message load from outside React
  useEffect(() => {
    if (savedEditRun === undefined || savedEditMessage === undefined) return;
    if (activeThreadId === null || resumeBlocked) return;
    resumeEdit({
      runId: savedEditRun.id,
      messageId: savedEditMessage.id,
      text: savedEditMessage.text,
      attachments: savedEditMessage.attachments,
    });
  }, [savedEditRun, savedEditMessage, activeThreadId, resumeBlocked, resumeEdit]);

  const cancelEdit = useStableCallback(async () => {
    const current = queuedRunEdits.get(editKey);
    if (!current || appAtomRegistry.get(queuedRunEdits.savingAtom)[editKey]) return;
    if (
      appAtomRegistry.get(queuedRunEdits.exitedAtom)[editKey] &&
      !(await readLocalApi()?.dialogs.confirm(
        m(
          msg(
            "Discard this unsaved queued edit and its local attachment bytes? Recovery has not finished.",
          ),
        ),
      ))
    )
      return;
    if (
      queuedRunEdits.get(editKey) !== current ||
      appAtomRegistry.get(queuedRunEdits.savingAtom)[editKey]
    )
      return;
    clearEditDraft(current.runId);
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
    if (appAtomRegistry.get(queuedRunEdits.exitedAtom)[editKey]) {
      await recoverExitedQueuedRun(recoveryInput);
      return;
    }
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
    const draftStillCurrent = composerDraftSendGuard(draftTarget);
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
      isCurrentQueued: () =>
        !draftChanged() &&
        queuedRunEdits.get(editKey)?.id === editing.id &&
        queuedRunEdits.isQueued(editKey) &&
        JSON.stringify(queuedRunEdits.get(editKey)?.existingAttachments) ===
          JSON.stringify(editing.existingAttachments),
      markSaveOutcome: (outcome) =>
        queuedRunEdits.update(editKey, (current) =>
          current.id === editing.id ? { ...current, saveOutcome: outcome } : current,
        ),
    });
    const unchanged =
      draftStillCurrent() &&
      JSON.stringify(queuedRunEdits.get(editKey)?.existingAttachments) ===
        JSON.stringify(editing.existingAttachments);
    const current = finishSave(error === null && unchanged);
    // A settled save must not overwrite the error state of a different edit opened meanwhile.
    const activeEdit = appAtomRegistry.get(queuedRunEdits.atom)[editKey];
    const replacedByAnotherEdit = activeEdit !== undefined && activeEdit.id !== editing.id;
    if (error !== null) {
      if (!replacedByAnotherEdit) setThreadError(editing.threadId, error);
      return;
    }
    // The edit was cancelled or begun again while this save ran; its drafts are the newer edit's.
    if (!current || !unchanged) return;
    setThreadError(editing.threadId, null);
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
    editingRunId: editing?.runId ?? null,
    isEditing: editing !== null,
    isSaving,
    hasLeftQueue,
    recoverEdit: () => recoverExitedQueuedRun(recoveryInput),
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
