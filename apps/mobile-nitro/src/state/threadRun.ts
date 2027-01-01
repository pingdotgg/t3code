import { useAtomValue } from "@effect/atom-react";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  makeQueuedRunEditStore,
  makeQueuedRunsAtom,
  pinnedQueuedEditModel,
  resolveQueuedEditExit,
  withoutRemovedScreenshots,
} from "@t3tools/client-runtime/queued-run-edit";
import { resumeThread } from "@t3tools/client-runtime/state/resume-thread";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import {
  canResumeThread,
  deriveResumableRunId,
  deriveThreadRuntime,
  deriveThreadStructureRuntime,
  threadRuntimeHasInterruptibleRun,
} from "@t3tools/client-runtime/state/thread-execution";
import { runStopRequested } from "@t3tools/client-runtime/state/thread-workflows";
import {
  type EnvironmentId,
  type RunId,
  type ThreadId,
  MessageId,
} from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
  restoreAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import { modelSelectionsEqual, trimMessageText } from "@t3tools/shared/model";
import { subscribeMovedThreadDrafts } from "@t3tools/client-runtime/state/peerLinks";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useMemo } from "react";

import { armLiveActivityForLocalWork } from "../features/notifications/pushRegistration.ts";
import { inlineReferencedAttachmentIds } from "../features/thread/userMessageText.ts";
import { globalVoiceSession } from "../features/voice/voiceSession.ts";
import { m as mNow } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import {
  clearDraftAttachments,
  type DraftAttachment,
  attachmentImportKeysAtom,
  draftAttachmentKeysAtom,
  draftImportsPending,
  draftPastePending,
  moveDraftAttachments,
  moveDraftImports,
  readDraftAttachments,
  uploadAttachmentsForSend,
} from "./composerAttachments.ts";
import {
  clearComposerDraft,
  composerDraftsAtom,
  composerDraftsReadyAtom,
  isEmptyComposerDraft,
  moveComposerDraft,
  queuedEditDraftKey,
  readComposerDraft,
  restoreComposerDraft,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { environmentCatalog } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  moveReviewComments,
  readPendingReviewComments,
  reviewCommentsReadyAtom,
  reviewCommentThreadKeysAtom,
  waitForReviewCommentsLoaded,
} from "./reviewComments.ts";
import {
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
  setComposerModelSelection,
  selectThreadModel,
  threadEnvironment,
} from "./threads.ts";

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

const threadKey = (ref: ThreadRef) => `${ref.environmentId}:${ref.threadId}`;

/** What the composer offers while a thread works or waits: Stop, Steer, Resume and the queue. */
export interface ThreadRunControls {
  readonly busy: boolean;
  readonly interruptibleRunId: RunId | null;
  readonly canSteer: boolean;
  readonly canResume: boolean;
  readonly queuedCount: number;
}

const IDLE: ThreadRunControls = {
  busy: false,
  interruptibleRunId: null,
  canSteer: false,
  canResume: false,
  queuedCount: 0,
};

export function useThreadRunControls(ref: ThreadRef): ThreadRunControls {
  const workflow = useAtomValue(environmentThreadDetails.queueWorkflowAtom(ref));
  const queuedCount = useAtomValue(environmentThreadDetails.queuedCountAtom(ref));
  const canPromoteToSteer = workflow?.canPromoteToSteer === true;
  const queueHeld = workflow?.isHeld === true;
  // Read as one held value, so a tool call's start and finish does not render the screen.
  const select = useMemo(
    () => (projection: ThreadStructure | null) => {
      if (projection === null) return null;
      const runtime = deriveThreadStructureRuntime(projection);
      const busy = threadRuntimeIsActive(runtime);
      const activeRunId = busy ? (runtime?.activeRunId ?? null) : null;
      return {
        busy,
        interruptibleRunId: threadRuntimeHasInterruptibleRun(runtime)
          ? (runtime?.activeRunId ?? null)
          : null,
        canSteer: canSteerRun(projection, { canPromoteToSteer }, activeRunId),
        canResume: canResumeThread(
          projection,
          deriveResumableRunId(projection, runtime),
          queueHeld,
        ),
      };
    },
    [canPromoteToSteer, queueHeld],
  );
  const controls = useAtomValue(environmentThreadDetails.structureValueAtom(ref, select));
  return { ...(controls ?? IDLE), queuedCount };
}

function canSteerRun(
  projection: Parameters<typeof runStopRequested>[0],
  workflow: { readonly canPromoteToSteer: boolean } | null | undefined,
  activeRunId: RunId | null,
) {
  return workflow?.canPromoteToSteer === true && !runStopRequested(projection, activeRunId);
}

/** `useThreadRunControls().canSteer` outside React, for sends that bypass the composer. */
export function readThreadCanSteer(ref: ThreadRef): boolean {
  const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref));
  if (thread === null) return false;
  const runtime = deriveThreadRuntime(thread.projection);
  const activeRunId = threadRuntimeIsActive(runtime) ? (runtime?.activeRunId ?? null) : null;
  return canSteerRun(
    thread.projection,
    appAtomRegistry.get(environmentThreadDetails.queueWorkflowAtom(ref)),
    activeRunId,
  );
}

/** Arms the iOS Live Activity for work just started on `ref`, titled from its shell and project. */
export function armLiveActivityForThread(ref: ThreadRef, fallbackTitle = "") {
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  const project = shell
    ? appAtomRegistry
        .get(environmentProjects.projectsAtom)
        .find((entry) => entry.environmentId === ref.environmentId && entry.id === shell.projectId)
    : undefined;
  armLiveActivityForLocalWork({
    environmentId: ref.environmentId,
    threadTitle: shell?.title || fallbackTitle,
    projectTitle: project?.title ?? "",
  });
}

export function stopThread(ref: ThreadRef, runId: RunId) {
  return runAtomCommand(appAtomRegistry, threadEnvironment.interruptTurn, {
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId, runId },
  });
}

/** apps/mobile's Resume: continues a stopped or usage-limited run, else releases the held queue. */
export async function resumeThreadRun(ref: ThreadRef, modelSelection: ModelSelection | null) {
  const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref));
  if (thread === null) return null;
  const { projection } = thread;
  const runtime = deriveThreadRuntime(projection);
  const workflow = appAtomRegistry.get(environmentThreadDetails.queueWorkflowAtom(ref));
  const command =
    <W, A, E>(atom: Parameters<typeof runAtomCommand<W, A, E>>[1]) =>
    (request: W) =>
      runAtomCommand(appAtomRegistry, atom, request);
  const result = await resumeThread({
    thread: {
      environmentId: ref.environmentId,
      id: ref.threadId,
      runtimeMode: projection.thread.runtimeMode,
      interactionMode: projection.thread.interactionMode,
    },
    resumableRunId: deriveResumableRunId(projection, runtime),
    queueHeld: workflow?.isHeld === true,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    modelSelection,
    messageId: MessageId.make(randomUUID()),
    createdAt: new Date().toISOString(),
    setRuntimeMode: command(threadEnvironment.setRuntimeMode),
    setInteractionMode: command(threadEnvironment.setInteractionMode),
    startTurn: command(threadEnvironment.startTurn),
    resumeQueue: command(threadEnvironment.resumeThreadQueue),
  });
  if (result._tag === "Success") armLiveActivityForThread(ref);
  return result;
}

/** Manually continues an interrupted or usage-limited T3 subagent on the next eligible provider. */
export async function continueSubagentOnNextProvider(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}) {
  const ref = { environmentId: input.environmentId, threadId: input.threadId };
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.startTurn,
    {
      environmentId: input.environmentId,
      input: {
        creationSource: "mobile",
        threadId: input.threadId,
        manualContinuationOfRunId: input.runId,
        useProviderFallback: true,
        message: {
          messageId: MessageId.make(randomUUID()),
          role: "user",
          text: "",
          attachments: [],
        },
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        dispatchMode: "start",
      },
    },
    { reportFailure: false },
  );
  if (result._tag === "Success") {
    const queueHeld = appAtomRegistry.get(environmentThreadDetails.queueWorkflowAtom(ref))?.isHeld;
    if (queueHeld === true) {
      await resumeQueue(ref);
    } else {
      armLiveActivityForThread(ref);
    }
  }
  return result;
}

export async function resumeQueue(ref: ThreadRef) {
  const result = await runAtomCommand(appAtomRegistry, threadEnvironment.resumeThreadQueue, {
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId },
  });
  if (result._tag === "Success") armLiveActivityForThread(ref);
  return result;
}

/** The queue sheet's Send now: starts the run when the thread is idle, else steers it in. */
export function sendQueuedRunNow(ref: ThreadRef, runId: RunId) {
  const workflow = appAtomRegistry.get(environmentThreadDetails.queueWorkflowAtom(ref));
  if (workflow?.canSendNow) {
    return runAtomCommand(appAtomRegistry, threadEnvironment.resumeThreadQueue, {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, runId },
    });
  }
  if (workflow?.activeRun && workflow.canPromoteToSteer) {
    return runAtomCommand(appAtomRegistry, threadEnvironment.promoteQueuedRun, {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, queuedRunId: runId, targetRunId: workflow.activeRun.id },
    });
  }
  return Promise.resolve(null);
}

export function removeQueuedRun(ref: ThreadRef, runId: RunId) {
  return runAtomCommand(appAtomRegistry, threadEnvironment.cancelQueuedRun, {
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId, runId },
  });
}

export function reorderQueuedRun(ref: ThreadRef, runId: RunId, beforeRunId: RunId | null) {
  return runAtomCommand(appAtomRegistry, threadEnvironment.reorderQueuedRun, {
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId, runId, beforeRunId },
  });
}

export interface QueuedRunEdit {
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly originalText: string;
  /** Includes files whose chips the user deleted; read `keptQueuedEditAttachments` instead. */
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly modelSelection: ModelSelection;
  readonly followsThreadSelection: boolean;
  /** Picked while editing; the thread's own model stays as it is. */
  readonly pickedModel?: ModelSelection;
}

const queuedRunEdits = makeQueuedRunEditStore<QueuedRunEdit>({
  registry: appAtomRegistry,
  label: "nitro-queued-run-edits",
});

const NO_EDIT = Atom.make<QueuedRunEdit | null>(null);
const editAtomFamily = Atom.family((key: string) =>
  Atom.make((get) => get(queuedRunEdits.atom)[key] ?? null),
);
const savingAtomFamily = Atom.family((key: string) =>
  Atom.make((get) => key in get(queuedRunEdits.savingAtom)),
);

/** An edit can end while the user is elsewhere, so its notice waits on the thread for the composer. */
const queuedEditExitNoticesAtom = Atom.make<Readonly<Record<string, string>>>({}).pipe(
  Atom.keepAlive,
);
const NO_NOTICE = Atom.make<string | null>(null);
const exitNoticeAtomFamily = Atom.family((key: string) =>
  Atom.make((get) => get(queuedEditExitNoticesAtom)[key] ?? null),
);

export function useQueuedEditExitNotice(ref: ThreadRef | null): string | null {
  return useAtomValue(ref === null ? NO_NOTICE : exitNoticeAtomFamily(threadKey(ref)));
}

export function clearQueuedEditExitNotice(ref: ThreadRef) {
  const key = threadKey(ref);
  const notices = appAtomRegistry.get(queuedEditExitNoticesAtom);
  if (!(key in notices)) return;
  const { [key]: _shown, ...rest } = notices;
  appAtomRegistry.set(queuedEditExitNoticesAtom, rest);
}

export function useQueuedRunEdit(ref: ThreadRef | null): QueuedRunEdit | null {
  return useAtomValue(ref === null ? NO_EDIT : editAtomFamily(threadKey(ref)));
}

export function isCurrentQueuedRunEdit(ref: ThreadRef, edit: QueuedRunEdit | null): boolean {
  return queuedRunEdits.get(threadKey(ref)) === edit;
}

export function isQueuedRunEditSaving(ref: ThreadRef): boolean {
  return threadKey(ref) in appAtomRegistry.get(queuedRunEdits.savingAtom);
}

export function useQueuedRunEditSaving(ref: ThreadRef): boolean {
  return useAtomValue(savingAtomFamily(threadKey(ref)));
}

/** The draft the thread's composer holds now: its open queued edit's own, else the thread's. */
export function composerDraftKey(ref: ThreadRef): string {
  const key = threadKey(ref);
  const edit = queuedRunEdits.get(key);
  return edit === null ? key : queuedEditDraftKey(key, edit.runId);
}

/** `text` without the chips of the queued message's attachments that `dropped` picks. */
function withoutAttachmentChips(
  text: string,
  edit: QueuedRunEdit,
  dropped: (attachmentId: string) => boolean = () => true,
): string {
  const chipIds = new Set(
    edit.context?.records.flatMap((record) =>
      "attachmentId" in record && dropped(record.attachmentId) ? [record.contextId] : [],
    ),
  );
  return replaceComposerContextReferences(text, (reference) =>
    chipIds.has(reference.contextId) ? "" : reference.source,
  );
}

// The composer reads the kept list on every keystroke; the edit's own text never changes.
const startedChipIds = new WeakMap<QueuedRunEdit, ReadonlySet<string>>();

/**
 * A server file that had a chip in the original text is dropped while the draft holds no chip for
 * it, and kept again once one is back. Images outlive their chips, as on web and in apps/mobile.
 */
export function keptQueuedEditAttachments(
  edit: QueuedRunEdit,
  text: string,
): ReadonlyArray<ChatAttachment> {
  let started = startedChipIds.get(edit);
  if (started === undefined) {
    started = inlineReferencedAttachmentIds({ text: edit.originalText, context: edit.context });
    startedChipIds.set(edit, started);
  }
  if (started.size === 0) return edit.existingAttachments;
  const live = inlineReferencedAttachmentIds({ text, context: edit.context });
  const kept = edit.existingAttachments.filter(
    (attachment) =>
      attachment.type !== "file" || !started.has(attachment.id) || live.has(attachment.id),
  );
  // Keep the array identity while nothing is dropped so the strip sees no change.
  return kept.length === edit.existingAttachments.length ? edit.existingAttachments : kept;
}

export function readQueuedEditAttachmentCount(ref: ThreadRef, draftKey: string): number {
  const key = threadKey(ref);
  const edit = queuedRunEdits.get(key);
  if (edit === null || queuedEditDraftKey(key, edit.runId) !== draftKey) return 0;
  return keptQueuedEditAttachments(edit, readComposerDraft(draftKey).text).length;
}

function discardEditDraft(ref: ThreadRef, runId: RunId) {
  const editKey = queuedEditDraftKey(threadKey(ref), runId);
  clearComposerDraft(editKey);
  clearDraftAttachments(editKey, ref.environmentId);
}

/**
 * The run started or was removed elsewhere. A changed edit moves into the thread's own draft when
 * that is empty and is dropped otherwise; the message keeps its own attachments either way.
 */
function exitQueuedRunEdit(ref: ThreadRef, edit: QueuedRunEdit) {
  const key = threadKey(ref);
  // Dictation begun in the edit would otherwise land in the thread's draft, and send it if queued.
  globalVoiceSession.cancel(key);
  const editKey = queuedEditDraftKey(key, edit.runId);
  const draft = readComposerDraft(editKey);
  const attachments = readDraftAttachments(editKey);
  const threadDraft = readComposerDraft(key);
  // The started message keeps its own attachments, so their chips must not follow the edit back.
  const recoveredText = withoutAttachmentChips(draft.text, edit);
  const pasting = draftPastePending(editKey);
  const modelChanged =
    edit.pickedModel !== undefined && !modelSelectionsEqual(edit.pickedModel, edit.modelSelection);
  const threadDraftEmpty =
    isEmptyComposerDraft(threadDraft) &&
    readDraftAttachments(key).length === 0 &&
    !draftImportsPending(key);
  const exit = resolveQueuedEditExit({
    editChanged:
      modelChanged || draft.text !== edit.originalText || attachments.length > 0 || pasting,
    // A cleared edit has nothing to put back, so it can only be discarded.
    threadDraftEmpty:
      (recoveredText.trim() !== "" || attachments.length > 0 || pasting) && threadDraftEmpty,
  });
  if (exit !== "clean") {
    appAtomRegistry.set(queuedEditExitNoticesAtom, {
      ...appAtomRegistry.get(queuedEditExitNoticesAtom),
      [key]:
        exit === "kept"
          ? mNow(msg("That message already started. Your edit is back in the composer."))
          : mNow(msg("That message already started, so the edit was discarded.")),
    });
  }
  if (exit !== "kept") {
    // An open picker is no change yet, but what the user picks in it should still arrive.
    if (exit === "clean" && threadDraftEmpty) moveDraftImports(editKey, key, ref.environmentId);
    discardEditDraft(ref, edit.runId);
    return;
  }
  if (edit.pickedModel) setComposerModelSelection(ref, edit.pickedModel);
  setComposerDraftText(editKey, recoveredText);
  moveComposerDraft(editKey, key);
  moveDraftAttachments(editKey, key, ref.environmentId);
}

const unsentDraftKeysAtom = Atom.make((get) => {
  if (!get(composerDraftsReadyAtom) || !get(reviewCommentsReadyAtom)) return [];
  const keys = new Set([
    ...get(draftAttachmentKeysAtom),
    ...get(attachmentImportKeysAtom),
    ...get(reviewCommentThreadKeysAtom),
  ]);
  for (const [key, draft] of Object.entries(get(composerDraftsAtom))) {
    if (!isEmptyComposerDraft(draft)) keys.add(key);
  }
  return [...keys];
});

/** Takes a thread's unsent draft, attachments and review comments along when it moves to another machine. */
export function installMovedThreadDrafts(): () => void {
  void waitForComposerDraftsLoaded();
  void waitForReviewCommentsLoaded();
  return subscribeMovedThreadDrafts({
    registry: appAtomRegistry,
    draftKeysAtom: unsentDraftKeysAtom,
    threadRefsAtom: environmentThreadShells.threadRefsAtom,
    threadShellAtom: environmentThreadShells.quietThreadShellAtom,
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    move: (from, to) => {
      const fromKey = threadKey(from);
      const toKey = threadKey(to);
      const destination = readComposerDraft(toKey);
      if (
        !isEmptyComposerDraft(destination) ||
        readDraftAttachments(toKey).length > 0 ||
        draftImportsPending(toKey) ||
        readPendingReviewComments(to).length > 0
      ) {
        return;
      }
      const source = readComposerDraft(fromKey);
      Atom.batch(() => {
        if (source.text !== "" || source.records.length > 0) {
          moveComposerDraft(fromKey, toKey);
        }
        moveDraftAttachments(fromKey, toKey, to.environmentId);
        moveReviewComments(from, to);
      });
    },
  });
}

/**
 * Opens a queued message in the composer, in a draft of its own; the edit ends by itself if the
 * run starts.
 */
export function beginQueuedRunEdit(ref: ThreadRef, edit: QueuedRunEdit) {
  const key = threadKey(ref);
  if (isQueuedRunEditSaving(ref)) return;
  // Only Save or Cancel ends an edit, so asking again, from its own row or another message's,
  // keeps what was typed and attached.
  if (queuedRunEdits.get(key) !== null) return;
  globalVoiceSession.cancel(key);
  clearQueuedEditExitNotice(ref);
  discardEditDraft(ref, edit.runId);
  const referenced = new Set(
    collectComposerContextReferences(edit.originalText).map((reference) => reference.contextId),
  );
  // The message keeps its own attachments; its mentions travel with the edit draft.
  restoreComposerDraft(
    queuedEditDraftKey(key, edit.runId),
    edit.originalText,
    (edit.context?.records ?? []).filter(
      (record) => !("attachmentId" in record) && referenced.has(record.contextId),
    ),
  );
  queuedRunEdits.begin(key, edit, {
    runs: makeQueuedRunsAtom({
      threadId: ref.threadId,
      snapshot: threadEnvironment.snapshotAtom(ref.environmentId),
      detailStatus: environmentThreadDetails.statusAtom(ref),
      runs: Atom.make(
        (get) => get(environmentThreadDetails.quietThreadAtom(ref))?.projection.runs ?? null,
      ),
    }),
    onRunLeftQueue: (_key, left) => exitQueuedRunEdit(ref, left),
  });
}

/** Cancels the edit: its draft goes, and the composer is back on the thread's own. */
export function endQueuedRunEdit(ref: ThreadRef) {
  if (isQueuedRunEditSaving(ref)) return;
  const edit = queuedRunEdits.get(threadKey(ref));
  if (edit === null) return;
  discardEditDraft(ref, edit.runId);
  queuedRunEdits.end(threadKey(ref));
}

/** Sets the model the composer's text runs with: the open queued edit's, else the thread's. */
export function selectComposerModel(ref: ThreadRef, modelSelection: ModelSelection) {
  if (isQueuedRunEditSaving(ref)) return;
  const key = threadKey(ref);
  if (queuedRunEdits.get(key) === null) selectThreadModel(ref, modelSelection);
  else queuedRunEdits.update(key, (edit) => ({ ...edit, pickedModel: modelSelection }));
}

/** Drops one of the queued message's attachments from the edit; saving sends the rest. */
export function removeQueuedRunEditAttachment(ref: ThreadRef, attachmentId: string) {
  if (isQueuedRunEditSaving(ref)) return;
  const edit = queuedRunEdits.get(threadKey(ref));
  if (edit === null) return;
  // Its chip goes too, or the saved message keeps a reference to an attachment it no longer has.
  const editKey = queuedEditDraftKey(threadKey(ref), edit.runId);
  const text = readComposerDraft(editKey).text;
  setComposerDraftText(
    editKey,
    withoutAttachmentChips(text, edit, (id) => id === attachmentId),
  );
  queuedRunEdits.update(threadKey(ref), (edit) => ({
    ...edit,
    existingAttachments: edit.existingAttachments.filter(
      (attachment) => attachment.id !== attachmentId,
    ),
  }));
}

/**
 * Saves the composer's text over the queued message, its kept attachments followed by `added`,
 * with the mentions the composer sent, then drops the edit's draft; resolves an error to show, or
 * null.
 */
export async function saveQueuedRunEdit(
  ref: ThreadRef,
  text: string,
  added: ReadonlyArray<DraftAttachment>,
  addedRecords: ReadonlyArray<ComposerContextRecord>,
): Promise<string | null> {
  const key = threadKey(ref);
  const edit = queuedRunEdits.get(key);
  if (edit === null) return null;
  const keptAttachments = keptQueuedEditAttachments(edit, text);
  const count = keptAttachments.length + added.length;
  if (text.trim().length === 0 && count === 0) {
    return mNow(msg("A queued message cannot be left empty."));
  }
  if (count > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    return mNow(
      msg`Remove attachments until there are at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}.`,
    );
  }
  // Cancelling would discard the draft and its files while the upload is in flight.
  const finish = queuedRunEdits.startSave(key);
  if (finish === null) return null;
  const uploaded = await uploadAttachmentsForSend(ref.environmentId, added).catch(
    (error: unknown) => {
      finish(false);
      throw error;
    },
  );
  if (uploaded._tag === "Failed") return finish(false) ? uploaded.message : null;
  const attachments = [...keptAttachments, ...uploaded.references];
  // The composer sends the mentions its text still names, so only attachment records come from here.
  const keptRecords = (edit.context?.records ?? []).filter(
    (record) =>
      "attachmentId" in record &&
      attachments.some((attachment) => attachment.id === record.attachmentId),
  );
  const recordsChanged =
    addedRecords.length > 0 || keptRecords.length !== (edit.context?.records.length ?? 0);
  const modelSelection = pinnedQueuedEditModel(edit);
  const result = await runAtomCommand(appAtomRegistry, threadEnvironment.editQueuedRun, {
    environmentId: ref.environmentId,
    input: {
      threadId: ref.threadId,
      runId: edit.runId,
      text: restoreAttachmentOnlyBootstrapPrompt(trimMessageText(text), attachments.length > 0),
      ...(modelSelection ? { modelSelection } : {}),
      edit: {
        messageId: edit.messageId,
        attachments,
        ...(recordsChanged
          ? {
              context: {
                version: 1,
                records: withoutRemovedScreenshots([
                  ...new Map(
                    [...keptRecords, ...addedRecords].map(
                      (record) => [record.contextId, record] as const,
                    ),
                  ).values(),
                ]),
              },
            }
          : {}),
      },
    },
  });
  if (result._tag === "Success") {
    if (finish(true)) discardEditDraft(ref, edit.runId);
    return null;
  }
  return finish(false)
    ? mNow(msg("It may have already started. Your edit is still in the composer."))
    : null;
}
