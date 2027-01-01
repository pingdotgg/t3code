import { getMessages, useMessages, msg } from "gt-react";
import { trimMessageText } from "@t3tools/shared/model";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useAtomValue } from "@effect/atom-react";
import {
  makeQueuedRunsAtom,
  queuedRunEditBlockedReason,
  withoutRemovedScreenshots,
} from "@t3tools/client-runtime/queued-run-edit";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { deriveThreadQueueWorkflowState } from "@t3tools/client-runtime/state/thread-workflows";
import {
  CommandId,
  type EnvironmentId,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { randomUUID } from "~/lib/utils";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextRecord,
  EnvironmentContextRecord,
  ResponseContextRecord,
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
  queuedRunEditDraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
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
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../../state/server";
import { readPreparedConnection } from "../../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { queueBusyRunAtom, useSendQueuedRun } from "./useSendQueuedRun";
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
  queuedRunEdits,
  type EditingQueuedRun,
} from "./queuedMessageEdit";
import type { QueuedMessageStashMove } from "./useComposerStash";

// An empty edit can still own a server hold. Its revision isn't sendable content.
function hasSavedEdit(draft: ComposerThreadDraftState | null | undefined) {
  return draft?.queuedSteerRevision !== undefined || composerDraftHasUserContent(draft);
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
  readonly commandId?: CommandId;
  readonly environmentId: EnvironmentId;
  readonly draftTarget: ComposerThreadTarget;
  readonly editing: EditingQueuedRun;
  readonly content: QueuedRunEditContent;
  readonly modelSelection?: ModelSelection;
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
        ...(input.commandId ? { commandId: input.commandId } : {}),
        threadId: editing.threadId,
        runId: editing.runId,
        ...(editing.expectedSteerRevision !== undefined
          ? { expectedSteerRevision: editing.expectedSteerRevision }
          : {}),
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
    return result._tag === "Failure"
      ? (errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          m(msg("Could not save the edited queued message.")))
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
  const editQueuedRunCommand = useEditQueuedRunCommand();
  const sendQueuedRun = useSendQueuedRun();
  const cancelQueuedRun = useAtomCommand(threadEnvironment.cancelQueuedRun, {
    reportFailure: false,
  });
  const holdQueuedSteer = useAtomCommand(threadEnvironment.holdQueuedSteer, {
    reportFailure: false,
  });
  const editKey = scopedThreadKey(routeThreadRef);
  const storedEdit = useAtomValue(queuedRunEdits.atom)[editKey] ?? null;
  const editing = activeThreadId === null ? null : storedEdit;
  const isSaving = useAtomValue(queuedRunEdits.savingAtom)[editKey] === true;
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
    if (isSaving) {
      const store = useComposerDraftStore.getState();
      store.clearComposerContent(target);
      store.clearDraftThread(target);
    } else discardQueuedEditDraft(target);
  };

  const isSaveInFlight = () => editKey in appAtomRegistry.get(queuedRunEdits.savingAtom);

  // `resume` reopens an edit whose draft outlived it, keeping what the draft holds.
  const openEdit = (
    runId: RunId,
    resume: boolean,
    projection = serverProjection,
    acquiredRevision?: CommandId,
  ) => {
    if (activeThreadId === null || isSaveInFlight() || !projection) return;
    const run = projection.runs.find((candidate) => candidate.id === runId);
    if (!run || (!resume && run.status !== "queued")) return;
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    if (!message || message.context?.guest !== undefined) return;
    const target = queuedRunEditDraftId(routeThreadRef, runId);
    const savedDraft = useComposerDraftStore.getState().getComposerDraft(target);
    // Another mount of the thread, or a StrictMode replay, may have reopened or settled it already.
    if (resume && (queuedRunEdits.get(editKey) !== null || !hasSavedEdit(savedDraft))) return;
    // Only Save or Cancel ends an edit; opening another would drop what was typed.
    if (editing !== null && editing.runId !== runId) return;
    const expectedSteerRevision = resume
      ? savedDraft?.queuedSteerRevision
      : (acquiredRevision ?? run.pendingSteer?.revision);
    const sentText = stripAttachmentOnlyBootstrapPrompt(message.text);
    const context = message.context;
    const referenced = new Set(collectInlineContextIds(sentText));
    const hydrated = hydrateQueuedEditContext({ threadId: activeThreadId, sentText, context });
    const followsThreadSelection = message.followsThreadSelection === true;
    const originalModelSelection = followsThreadSelection
      ? projection.thread.modelSelection
      : run.modelSelection;
    if (!resume) {
      const store = useComposerDraftStore.getState();
      store.clearComposerContent(target);
      store.clearDraftThread(target);
      store.setPrompt(
        target,
        hydrated.text,
        expectedSteerRevision ? { queuedSteerRevision: expectedSteerRevision } : undefined,
      );
      if (!followsThreadSelection)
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
        ? message.attachments
        : message.attachments.filter((attachment) => {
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
        threadId: activeThreadId,
        runId,
        messageId: message.id,
        ...(expectedSteerRevision ? { expectedSteerRevision } : {}),
        originalText,
        followsThreadSelection,
        ...(originalModelSelection ? { originalModelSelection } : {}),
        originalAttachments: message.attachments,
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
        // The run started or was cancelled from another client. A changed
        // edit moves into the thread's own draft when that draft is empty;
        // otherwise it is dropped. Edits outlive navigation, so the toast is
        // unscoped and names the thread: the user may be anywhere by now.
        onRunLeftQueue: (_, edit) => {
          const recovery = recoverQueuedMessageEdit({
            editTarget: queuedRunEditDraftId(routeThreadRef, edit.runId),
            threadTarget: threadDraftTarget,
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
          if (recovery === "clean") return;
          const title = appAtomRegistry.get(
            environmentThreadShells.threadShellAtom(threadRef),
          )?.title;
          toastManager.add(
            stackedThreadToast({
              type: recovery === "kept" ? "info" : "warning",
              title: m(msg("Queued message is no longer queued")),
              description:
                title === undefined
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
  const openHeldEdit = useStableCallback(
    (runId: RunId, revision: CommandId, acquired: CommandId) => {
      // Another client may have removed or saved the message while the hold was in flight.
      const latest = appAtomRegistry.get(
        environmentThreadDetails.quietThreadAtom(routeThreadRef),
      )?.projection;
      const run = latest?.runs.find((candidate) => candidate.id === runId);
      if (
        run?.status === "queued" &&
        (run.pendingSteer?.revision === revision || run.pendingSteer?.revision === acquired) &&
        openQuestionCount === 0 &&
        editing === null
      )
        openEdit(runId, false, latest, acquired);
    },
  );
  const beginEdit = useStableCallback(async (runId: RunId) => {
    const run = serverProjection?.runs.find((candidate) => candidate.id === runId);
    if (
      !serverProjection ||
      run?.status !== "queued" ||
      !serverProjection.messages.some((message) => message.id === run.userMessageId)
    )
      return;
    if (editing !== null) return;
    if (!run.pendingSteer) {
      openEdit(runId, false);
      return;
    }
    // An unread provider receipt alone never grants an edit. The server has to stop delivery first.
    const busy = queueBusyRunAtom(editKey);
    if (appAtomRegistry.get(busy) !== null) return;
    appAtomRegistry.set(busy, run.id);
    const result = await holdQueuedSteer({
      environmentId,
      input: {
        threadId: routeThreadRef.threadId,
        runId: run.id,
        revision: run.pendingSteer.revision,
        ...(run.pendingSteer.editing ? { takeover: true } : {}),
      },
    });
    appAtomRegistry.set(busy, null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title:
            errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            m(msg("An error occurred.")),
        });
      }
      return;
    }
    const acquired = run.pendingSteer.editing ? result.value.revision : run.pendingSteer.revision;
    if (currentRouteThreadKeyRef.current === editKey)
      openHeldEdit(runId, run.pendingSteer.revision, acquired);
    if (queuedRunEdits.get(editKey)?.expectedSteerRevision !== acquired) {
      // A navigation or a new question can prevent opening after the hold was accepted.
      await holdQueuedSteer({
        environmentId,
        input: {
          threadId: routeThreadRef.threadId,
          runId,
          revision: acquired,
          release: true,
        },
      });
    }
  });
  const resumeEdit = useStableCallback((runId: RunId) => openEdit(runId, true));

  // The open edit lives in memory but its draft is saved, so after a reload or crash only the
  // draft is left. Reopen its edit; a run that left the queue meanwhile settles it as usual.
  const findMessage = (run: { readonly userMessageId: MessageId }) =>
    serverProjection?.messages.find((message) => message.id === run.userMessageId);
  // Only runs whose message is loaded: one that is not cannot reopen and must not hide one that can.
  const savedEditRun = useComposerDraftStore((store) =>
    storedEdit === null
      ? serverProjection?.runs.find(
          (run) =>
            hasSavedEdit(store.draftsByThreadKey[queuedRunEditDraftId(routeThreadRef, run.id)]) &&
            findMessage(run) !== undefined,
        )
      : undefined,
  );
  const savedEditMessage = savedEditRun && findMessage(savedEditRun);
  // Edit refuses to open while a question owns the composer, so the resume waits for its answer.
  const resumeBlocked =
    savedEditRun !== undefined &&
    serverProjection !== null &&
    queuedRunEditBlockedReason({ openQuestionCount }) !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the saved draft and its message load from outside React
  useEffect(() => {
    if (savedEditRun === undefined || savedEditMessage === undefined) return;
    if (activeThreadId === null || resumeBlocked) return;
    resumeEdit(savedEditRun.id);
  }, [savedEditRun, savedEditMessage, activeThreadId, resumeBlocked, resumeEdit]);

  const cancelEdit = useStableCallback(async () => {
    if (editing === null || isSaveInFlight()) return;
    const { runId, threadId, expectedSteerRevision: revision } = editing;
    if (revision !== undefined) {
      const finish = queuedRunEdits.startSave(editKey);
      if (finish === null) return;
      const result = await holdQueuedSteer({
        environmentId,
        input: { threadId, runId, revision, release: true },
      });
      if (!finish(result._tag === "Success")) return;
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          toastManager.add({
            type: "error",
            title:
              errorDisplayMessage(squashAtomCommandFailure(result), m) ??
              m(msg("An error occurred.")),
          });
        }
        return;
      }
    } else {
      queuedRunEdits.end(editKey);
    }
    clearEditDraft(runId);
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
    const { threadId, runId, expectedSteerRevision } = editing;
    const draftBeforeCancel = useComposerDraftStore.getState().getComposerDraft(draftTarget);
    const result = await cancelQueuedRun({
      environmentId,
      input: {
        threadId,
        runId,
        ...(expectedSteerRevision !== undefined ? { expectedSteerRevision } : {}),
      },
    });
    if (result._tag !== "Success") {
      move.unstash();
      finishRemoval(false);
      toastManager.add({
        type: "error",
        title: m(msg("Could not move the queued message to the stash")),
        description:
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          (expectedSteerRevision
            ? m(msg("An error occurred."))
            : m(msg("The message is still queued."))),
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
    await sendQueuedRun(environmentId, edited.threadId, edited.runId, workflow.activeRun);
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
    const savedRevision = editing.expectedSteerRevision ? CommandId.make(randomUUID()) : undefined;
    const error = await submitQueuedRunEdit({
      ...(savedRevision ? { commandId: savedRevision } : {}),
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
    // Keep the save lock until the server holds our own revision. Never adopt another client's edit.
    const held =
      changedAfterSave && savedRevision
        ? await holdQueuedSteer({
            environmentId,
            input: { threadId: editing.threadId, runId: editing.runId, revision: savedRevision },
          })
        : undefined;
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
    if (changedAfterSave) {
      if (savedRevision && held?._tag === "Success" && !replacedByAnotherEdit) {
        queuedRunEdits.update(editKey, (edit) => ({
          ...edit,
          expectedSteerRevision: savedRevision,
        }));
        const store = useComposerDraftStore.getState();
        const draft = store.getComposerDraft(draftTarget);
        if (draft)
          store.setPrompt(draftTarget, draft.prompt, { queuedSteerRevision: savedRevision });
      }
      return;
    }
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
