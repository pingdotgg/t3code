import { useAtomValue } from "@effect/atom-react";
import {
  makeQueuedRunEditStore,
  makeQueuedRunsAtom,
  resolveQueuedEditExit,
} from "@t3tools/client-runtime/queued-run-edit";
import { resumeThread } from "@t3tools/client-runtime/state/resume-thread";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import {
  canResumeThread,
  deriveResumableRunId,
  deriveThreadRuntime,
  threadRuntimeHasInterruptibleRun,
} from "@t3tools/client-runtime/state/thread-execution";
import { runStopRequested } from "@t3tools/client-runtime/state/thread-workflows";
import {
  type ChatAttachment,
  type ComposerContextRecord,
  type EnvironmentId,
  MessageId,
  type ModelSelection,
  type OrchestrationMessageContext,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { restoreAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { trimMessageText } from "@t3tools/shared/model";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import { armLiveActivityForLocalWork } from "../features/notifications/pushRegistration.ts";
import { globalVoiceSession } from "../features/voice/voiceSession.ts";
import { m as mNow } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import {
  clearDraftAttachments,
  moveDraftAttachments,
  readDraftAttachments,
} from "./composerAttachments.ts";
import {
  clearComposerDraft,
  readComposerDraft,
  restoreComposerDraft,
  setComposerDraftText,
} from "./composerDrafts.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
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
  const thread = useAtomValue(environmentThreadDetails.threadAtom(ref));
  const workflow = useAtomValue(environmentThreadDetails.queueWorkflowAtom(ref));
  const queuedCount = useAtomValue(environmentThreadDetails.queuedCountAtom(ref));
  if (thread === null) return { ...IDLE, queuedCount };
  const { projection } = thread;
  const runtime = deriveThreadRuntime(projection);
  const busy = threadRuntimeIsActive(runtime);
  const activeRunId = busy ? (runtime?.activeRunId ?? null) : null;
  return {
    busy,
    interruptibleRunId: threadRuntimeHasInterruptibleRun(runtime)
      ? (runtime?.activeRunId ?? null)
      : null,
    canSteer: canSteerRun(projection, workflow, activeRunId),
    canResume: canResumeThread(
      projection,
      deriveResumableRunId(projection, runtime),
      workflow?.isHeld === true,
    ),
    queuedCount,
  };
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
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly modelSelection: ModelSelection;
  readonly followsThreadSelection: boolean;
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

export function useQueuedRunEdit(ref: ThreadRef | null): QueuedRunEdit | null {
  return useAtomValue(ref === null ? NO_EDIT : editAtomFamily(threadKey(ref)));
}

export function useQueuedRunEditSaving(ref: ThreadRef): boolean {
  return useAtomValue(savingAtomFamily(threadKey(ref)));
}

/** The draft a queued message is edited in, so the thread's own unsent draft stays as it was. */
export function queuedRunEditDraftKey(ref: ThreadRef, runId: RunId): string {
  return `${threadKey(ref)}~queued-edit~${runId}`;
}

/** The draft that text, mentions and files added to the thread's composer go to right now. */
export function activeComposerDraftKey(ref: ThreadRef): string {
  const edit = queuedRunEdits.get(threadKey(ref));
  return edit === null ? threadKey(ref) : queuedRunEditDraftKey(ref, edit.runId);
}

/** The queued text an edit's draft was seeded from, so an untouched copy is never resumed. */
const editBaseKey = (editKey: string) => `${editKey}~base`;

function clearQueuedRunEditDraft(ref: ThreadRef, runId: RunId) {
  const key = queuedRunEditDraftKey(ref, runId);
  clearComposerDraft(key);
  clearComposerDraft(editBaseKey(key));
  clearDraftAttachments(key, ref.environmentId);
}

/**
 * The run started or was cancelled while being edited: a changed edit becomes the thread's draft
 * when that is empty, as in apps/mobile; otherwise it is dropped.
 */
function exitQueuedRunEditDraft(ref: ThreadRef, edit: QueuedRunEdit) {
  const editKey = queuedRunEditDraftKey(ref, edit.runId);
  const threadDraftKey = threadKey(ref);
  // Dictation started in the edit must not land in, or send, the thread's own draft.
  globalVoiceSession.cancel(threadDraftKey);
  globalVoiceSession.cancelPendingSend(threadDraftKey);
  const edited = readComposerDraft(editKey);
  const added = readDraftAttachments(editKey);
  const recovery = resolveQueuedEditExit({
    editChanged: edited.text !== edit.originalText || added.length > 0,
    threadDraftEmpty:
      (edited.text.trim() !== "" || added.length > 0) &&
      readComposerDraft(threadDraftKey).text.trim() === "" &&
      readDraftAttachments(threadDraftKey).length === 0,
  });
  if (recovery === "kept") {
    restoreComposerDraft(threadDraftKey, edited.text, edited.records);
    moveDraftAttachments(editKey, threadDraftKey, ref.environmentId);
  }
  clearQueuedRunEditDraft(ref, edit.runId);
}

/** Opens a queued message in the composer; the edit ends by itself if the run starts. */
export function beginQueuedRunEdit(ref: ThreadRef, edit: QueuedRunEdit) {
  const previous = queuedRunEdits.get(threadKey(ref));
  if (previous !== null && previous.runId !== edit.runId) {
    clearQueuedRunEditDraft(ref, previous.runId);
  }
  // A revision saved before the app was closed resumes, unless the queued text changed since.
  const editKey = queuedRunEditDraftKey(ref, edit.runId);
  const saved = readComposerDraft(editKey).text;
  const base = readComposerDraft(editBaseKey(editKey)).text;
  if (saved === "" || saved === base || base !== edit.originalText) {
    clearComposerDraft(editKey);
    setComposerDraftText(editKey, edit.originalText);
    setComposerDraftText(editBaseKey(editKey), edit.originalText);
  }
  queuedRunEdits.begin(threadKey(ref), edit, {
    runs: makeQueuedRunsAtom({
      threadId: ref.threadId,
      snapshot: threadEnvironment.snapshotAtom(ref.environmentId),
      detailStatus: environmentThreadDetails.statusAtom(ref),
      runs: Atom.make(
        (get) => get(environmentThreadDetails.quietThreadAtom(ref))?.projection.runs ?? null,
      ),
    }),
    onRunLeftQueue: (_, left) => exitQueuedRunEditDraft(ref, left),
  });
}

export function endQueuedRunEdit(ref: ThreadRef) {
  const edit = queuedRunEdits.get(threadKey(ref));
  queuedRunEdits.end(threadKey(ref));
  if (edit !== null) clearQueuedRunEditDraft(ref, edit.runId);
}

/** Drops one of the queued message's attachments from the edit; saving sends the rest. */
export function removeQueuedRunEditAttachment(ref: ThreadRef, attachmentId: string) {
  queuedRunEdits.update(threadKey(ref), (edit) => ({
    ...edit,
    existingAttachments: edit.existingAttachments.filter(
      (attachment) => attachment.id !== attachmentId,
    ),
  }));
}

/**
 * Saves the composer's text over the queued message, its kept attachments followed by `added`,
 * with the mentions the composer sent; resolves an error to show, or null.
 */
export async function saveQueuedRunEdit(
  ref: ThreadRef,
  text: string,
  added: ReadonlyArray<ChatAttachment>,
  addedRecords: ReadonlyArray<ComposerContextRecord>,
): Promise<string | null> {
  const key = threadKey(ref);
  const edit = queuedRunEdits.get(key);
  if (edit === null) return null;
  const attachments = [...edit.existingAttachments, ...added];
  if (text.trim().length === 0 && attachments.length === 0) {
    return mNow(msg("A queued message cannot be left empty."));
  }
  if (attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    return mNow(
      msg`Remove attachments until there are at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}.`,
    );
  }
  // The composer draft holds only the chips added while editing; the message keeps its own.
  const keptRecords = (edit.context?.records ?? []).filter(
    (record) =>
      !("attachmentId" in record) ||
      attachments.some((attachment) => attachment.id === record.attachmentId),
  );
  const finish = queuedRunEdits.startSave(key);
  if (finish === null) return null;
  const result = await runAtomCommand(appAtomRegistry, threadEnvironment.editQueuedRun, {
    environmentId: ref.environmentId,
    input: {
      threadId: ref.threadId,
      runId: edit.runId,
      text: restoreAttachmentOnlyBootstrapPrompt(trimMessageText(text), attachments.length > 0),
      ...(edit.followsThreadSelection ? {} : { modelSelection: edit.modelSelection }),
      edit: {
        messageId: edit.messageId,
        attachments,
        ...(addedRecords.length === 0
          ? {}
          : {
              context: {
                version: 1,
                records: [
                  ...new Map(
                    [...keptRecords, ...addedRecords].map(
                      (record) => [record.contextId, record] as const,
                    ),
                  ).values(),
                ],
              },
            }),
      },
    },
  });
  if (result._tag === "Success") {
    if (finish(true)) clearQueuedRunEditDraft(ref, edit.runId);
    return null;
  }
  return finish(false)
    ? mNow(msg("It may have already started. Your edit is still in the composer."))
    : null;
}
