import { useComposerAttachmentActions } from "./use-composer-attachment-actions";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import * as Effect from "effect/Effect";
import * as Dialog from "../components/ui/Dialog";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import { readEnvironmentScope } from "./session";
import { useAtomValue } from "@effect/atom-react";
import { compactBeforeSendTokens } from "@t3tools/client-runtime/state/context-window";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import {
  runStopRequested,
  threadSteersDuringCompaction,
} from "@t3tools/client-runtime/state/thread-workflows";
import { resolvePendingHandoff } from "@t3tools/client-runtime/handoff";
import {
  announcedRun,
  isDetailBehindShell,
  offeredPromptSuggestion,
} from "@t3tools/client-runtime/state/thread-activity-announcement";
import { orchestrationEnvironment } from "./orchestration";
import { useEnvironmentQuery } from "./query";
import {
  isCachedDetailStaleWorkingBehindShell,
  isThreadRunActive,
  resolveAsleepThreadActivity,
} from "@t3tools/client-runtime/state/thread-status";
import {
  canResumeThread,
  deriveProviderSubagentStatus,
  reconcileSuppressedProviderSubagentStatus,
  deriveProviderExtensionStatuses,
  deriveResumableRunId,
  deriveLatestThreadRun,
  deriveRunlessWorkStartedAt,
  deriveThreadActivityRun,
  deriveThreadStructureRuntime,
  threadRuntimeHasInterruptibleRun,
} from "@t3tools/client-runtime/state/thread-execution";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  parseCodexFeedbackCommand,
  submitCodexFeedback,
  type CodexFeedbackSubmission,
} from "@t3tools/client-runtime/state/threads";
import {
  resolveThreadWorkingStartedAt,
  type ThreadStructure,
  type ThreadStructureVisibleTurnItem,
} from "@t3tools/client-runtime/state/models";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import type { UpgradedLegacyContext } from "@t3tools/shared/composerContextLegacy";
import { restoreAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { trimMessageText } from "@t3tools/shared/model";
import {
  composerContextSendBlockReason,
  reidentifyComposerContext,
  serializeComposerMessageForServer,
  uploadedComposerContext,
} from "../lib/composerContext";
import { uuidv4 } from "../lib/uuid";
import { useNowMinuteMs } from "../lib/clock";

import { makeQueuedMessageMetadata } from "../lib/commandMetadata";
import {
  describeUnavailableModelSelection,
  isModelSelectionUnavailable,
  resolveThreadModelSelection,
} from "../lib/modelOptions";

import {
  type DraftComposerImageAttachment,
  isFileBackedComposerAttachment,
} from "../lib/composerImages";
import { retainComposerAttachmentFileForPreview } from "../lib/composerAttachmentPreviewRetention";
import { scopedThreadKey } from "../lib/scopedEntities";
import {
  acknowledgedThreadMessagesAtom,
  pruneCaughtUpAcknowledgedThreadMessages,
} from "./acknowledged-thread-messages";
import { selectPendingAcknowledgedMessages } from "../features/threads/pending-thread-feed";
import { threadAllowsProviderSwitch } from "./thread-provider-switching";
import { appAtomRegistry } from "./atom-registry";
import type { SideChatMessage } from "../features/threads/useStartSideChat";
import {
  composerAttachmentUploadBlockReason,
  composerAttachmentUploadsAtom,
  uploadComposerAttachmentShared,
} from "./composer-attachment-uploads";
import {
  appendComposerDraftAttachments,
  insertComposerDraftContext,
  clearComposerDraft,
  clearComposerDraftContent,
  flushComposerDrafts,
  composerContextImportsAtom,
  getComposerDraftSnapshot,
  isFreshSessionPending,
  mergeComposerDraftContent,
  removeComposerDraftAttachment,
  scheduleUnusedComposerAttachmentCleanup,
  setComposerDraftText,
  setFreshSessionPending,
  useComposerDraft,
  useComposerDraftSettings,
} from "./use-composer-drafts";
import { isClearComposerCommand, parseSideChatCommand } from "@t3tools/shared/composerTrigger";
import { resolveSideChatModelSelection } from "@t3tools/shared/projectSettings";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  compactionBlocksSteering,
  resolveComposerDispatchMode,
  type ActiveTurnComposerAction,
} from "@t3tools/client-runtime/state/composer-dispatch";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { prepareTurnAttachments } from "../lib/attachmentUpload";
import { DEFAULT_FOLLOW_UP_BEHAVIOR } from "../lib/followUpBehavior";
import { mobilePreferencesAtom } from "./preferences";
import { environmentThreadDetails } from "./threads";
import {
  endQueuedRunEdit,
  getQueuedRunEdit,
  isQueuedRunEditSaving,
  keptQueuedEditAttachments,
  queuedEditDraftKey,
  removeQueuedRunEditAttachment,
  resolveQueuedEditPayload,
  startQueuedRunEditSave,
  useQueuedRunEdit,
} from "./queued-run-edit";
import { type M, getMessages, msg, useMessages, plural, part } from "gt-react-native";
import { setPendingConnectionError } from "./use-remote-environment-registry";
import { clearThreadComposerError, setThreadComposerError } from "./thread-composer-error";
import {
  useQuietThreadStructure,
  useQuietVisibleTurnItems,
  useQuietVisibleTurnItemsValue,
  useSelectedThreadDetailStatus,
  useSelectedThreadOutline,
  useThreadStructureValue,
} from "./use-thread-detail";
import { wakeSandboxForSend } from "../features/sandboxes/threadSandboxMenu";
import {
  liveSandboxSleepStatusByEnvironmentIdAtom,
  liveSandboxSleepThreadsByEnvironmentIdAtom,
} from "./sandbox";
import { useThreadSelection } from "./use-thread-selection";
import { enqueueThreadOutboxMessage } from "./thread-outbox";
import { hasComposerDraftOperations } from "./composerDraftOperations";
import { dispatchingQueuedMessageIdsAtom, useThreadOutboxMessages } from "./use-thread-outbox";
import { threadEnvironment } from "./threads";
import { useAtomCommand } from "./use-atom-command";

const EMPTY_QUEUE_WORKFLOW_ATOM = Atom.make<null>(null).pipe(
  Atom.withLabel("mobile-thread-queue-workflow:empty"),
);
// Threads whose next send keeps the full history instead of compacting first.
const fullHistoryThreadKeysAtom = Atom.make<Readonly<Record<string, true>>>({}).pipe(
  Atom.keepAlive,
);

function setKeepFullHistory(threadKey: string, keep: boolean) {
  const { [threadKey]: kept, ...rest } = appAtomRegistry.get(fullHistoryThreadKeysAtom);
  if ((kept === true) === keep) return;
  appAtomRegistry.set(fullHistoryThreadKeysAtom, keep ? { ...rest, [threadKey]: true } : rest);
}

const EMPTY_THREAD_SEQUENCE_ATOM = Atom.make(0);

const selectRuntime = (structure: ThreadStructure | null) =>
  structure === null ? null : deriveThreadStructureRuntime(structure);
const selectLatestRun = (structure: ThreadStructure | null) =>
  structure === null ? null : deriveLatestThreadRun(structure);
const selectRunlessWorkStartedAt = (structure: ThreadStructure | null) =>
  structure === null ? null : deriveRunlessWorkStartedAt(structure);
const selectProviderSubagentStatus = (structure: ThreadStructure | null) =>
  structure === null ? null : deriveProviderSubagentStatus(structure);

function selectRunCompaction(activeRunId: string | null) {
  return (rows: ReadonlyArray<ThreadStructureVisibleTurnItem>) => {
    const compactMessage = rows.findLast(
      ({ item }) =>
        item.runId === activeRunId &&
        item.type === "user_message" &&
        item.text.trim().toLowerCase() === "/compact" &&
        item.attachments.length === 0,
    );
    return {
      commandActive:
        compactMessage !== undefined &&
        !rows.some(
          ({ item }) =>
            item.runId === activeRunId &&
            item.type === "compaction" &&
            (item.status === "completed" ||
              item.status === "failed" ||
              item.status === "interrupted" ||
              item.status === "cancelled"),
        ),
      running: rows.some(
        ({ item }) =>
          item.runId === activeRunId && item.type === "compaction" && item.status === "running",
      ),
    };
  };
}

export function appendReviewCommentToDraft(
  input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly draft: UpgradedLegacyContext;
    readonly attachments?: ReadonlyArray<DraftComposerImageAttachment>;
  },
  m: M,
): boolean {
  const threadKey = scopedThreadKey(input.environmentId, input.threadId);
  if (
    !insertComposerDraftContext(
      threadKey,
      reidentifyComposerContext(input.draft.text, input.draft.records, uuidv4),
    )
  ) {
    Dialog.alert(
      m(msg("Too many context items")),
      m(msg("Remove some context from the draft and try again.")),
    );
    return false;
  }
  if (input.attachments && input.attachments.length > 0) {
    const rejectedCount = appendComposerDraftAttachments(threadKey, input.attachments, {
      appendReference: true,
    });
    if (rejectedCount > 0) {
      setPendingConnectionError(
        m(
          msg`${plural(
            { count: rejectedCount },
            {
              one: part`${{ count: rejectedCount }} comment attachment was not added. Messages can contain at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments.`,
              other: part`${{ count: rejectedCount }} comment attachments were not added. Messages can contain at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments.`,
            },
          )}`,
        ),
      );
    }
  }
  return true;
}

/** Resolve per call so callbacks created before editing still target the current draft. */
function activeComposerDraftKey(thread: {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
}): string {
  const threadKey = scopedThreadKey(thread.environmentId, thread.id);
  const edit = getQueuedRunEdit(threadKey);
  return edit === null ? threadKey : queuedEditDraftKey(threadKey, edit.runId);
}

export function useThreadDraftForThread(input: {
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
}) {
  const threadKey =
    input.environmentId && input.threadId
      ? scopedThreadKey(input.environmentId, input.threadId)
      : null;
  const draft = useComposerDraft(threadKey);

  return {
    draftMessage: draft.text,
    draftContext: draft.context,
    draftAttachments: draft.attachments,
  };
}

export function useThreadComposerState(input: {
  readonly workspaceMissing?: boolean;
  /** Forks the thread into a side chat that gets `message`; resolves false when it did not start. */
  readonly startSideChat: (
    source: ScopedThreadRef,
    message: SideChatMessage,
    settings: { readonly runtimeMode: RuntimeMode; readonly modelSelection: ModelSelection },
  ) => Promise<boolean>;
}) {
  const {
    selectedThread: selectedThreadShell,
    selectedThreadCreation,
    selectedThreadDetailRef,
    selectedEnvironmentRuntime,
  } = useThreadSelection();
  const resolve = useMessages();
  const selectedThreadProjection = useSelectedThreadOutline();
  const selectedThreadDetailStatus = useSelectedThreadDetailStatus();
  const acknowledgedMessages = useAtomValue(acknowledgedThreadMessagesAtom);
  const queuedMessagesByThreadKey = useThreadOutboxMessages();
  const dispatchingQueuedMessageIds = useAtomValue(dispatchingQueuedMessageIdsAtom);
  const [feedbackSubmissionsByThreadKey, setFeedbackSubmissionsByThreadKey] = useState<
    Record<string, ReadonlyArray<CodexFeedbackSubmission>>
  >({});
  const uploadThreadFeedback = useAtomCommand(threadEnvironment.uploadFeedback, {
    reportFailure: false,
  });
  const editQueuedRun = useAtomCommand(threadEnvironment.editQueuedRun, {
    label: "edit queued message",
    reportFailure: false,
  });
  const [isSavingQueuedEdit, setIsSavingQueuedEdit] = useState(false);
  const savingQueuedEditRef = useRef(false);
  const startingSideChatRef = useRef(false);

  const selectedThreadKey = selectedThreadShell
    ? scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id)
    : null;
  const selectedThreadQueuedMessages = selectedThreadKey
    ? (queuedMessagesByThreadKey[selectedThreadKey] ?? []).filter(
        (message) => message.creation === undefined,
      )
    : [];
  // The thread sends one message at a time, the head of its queue.
  const dispatchingQueuedMessageId =
    selectedThreadQueuedMessages.find((message) => dispatchingQueuedMessageIds[message.messageId])
      ?.messageId ?? null;
  const feedbackSubmissions = selectedThreadKey
    ? (feedbackSubmissionsByThreadKey[selectedThreadKey] ?? [])
    : [];
  const dismissFeedback = (id: MessageId) => {
    if (!selectedThreadKey) return;
    setFeedbackSubmissionsByThreadKey((current) => ({
      ...current,
      [selectedThreadKey]: (current[selectedThreadKey] ?? []).filter((entry) => entry.id !== id),
    }));
  };
  const selectedThreadMessages = selectedThreadProjection?.projection.messages;
  const hasAcknowledgedForThread =
    selectedThreadKey !== null &&
    acknowledgedMessages.some(
      (entry) => scopedThreadKey(entry.environmentId, entry.threadId) === selectedThreadKey,
    );
  const selectedThreadSequence = useAtomValue(
    selectedThreadDetailRef === null || !hasAcknowledgedForThread
      ? EMPTY_THREAD_SEQUENCE_ATOM
      : environmentThreadDetails.sequenceAtom(selectedThreadDetailRef),
  );
  const selectedThreadPendingAcknowledgedMessages = selectPendingAcknowledgedMessages(
    acknowledgedMessages,
    {
      threadKey: selectedThreadKey,
      queuedMessages: selectedThreadQueuedMessages,
      sequence: selectedThreadSequence,
      projectedMessages: selectedThreadMessages,
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes the app-wide acknowledged atom when the mounted thread catches up
  useEffect(() => {
    if (selectedThreadKey === null || !hasAcknowledgedForThread) return;
    pruneCaughtUpAcknowledgedThreadMessages(selectedThreadKey, {
      sequence: selectedThreadSequence,
      messages: selectedThreadMessages,
    });
  }, [hasAcknowledgedForThread, selectedThreadKey, selectedThreadSequence, selectedThreadMessages]);

  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const followUpBehavior = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.followUpBehavior ?? DEFAULT_FOLLOW_UP_BEHAVIOR)
    : DEFAULT_FOLLOW_UP_BEHAVIOR;
  const queueWorkflow = useAtomValue(
    selectedThreadDetailRef === null
      ? EMPTY_QUEUE_WORKFLOW_ATOM
      : environmentThreadDetails.queueWorkflowAtom(selectedThreadDetailRef),
  );
  const queuedRunEdit = useQueuedRunEdit(selectedThreadKey);
  const composerDraftKey =
    selectedThreadKey === null
      ? null
      : queuedRunEdit === null
        ? selectedThreadKey
        : queuedEditDraftKey(selectedThreadKey, queuedRunEdit.runId);
  const selectedDraft = useComposerDraftSettings(composerDraftKey);
  const threadDraftSettings = useComposerDraftSettings(selectedThreadKey);
  const selectedThreadQueueCount = selectedThreadQueuedMessages.length;
  const selectedThread = selectedThreadShell;
  const serverConfig = selectedEnvironmentRuntime?.serverConfig;
  const threadModelSelection = selectedThread
    ? resolveThreadModelSelection(serverConfig, selectedThread)
    : null;
  const modelSelection = selectedDraft.modelSelection ?? threadModelSelection;
  const handoffSelection = isModelSelectionUnavailable(
    serverConfig,
    modelSelection,
    selectedThread?.projectId ?? null,
  )
    ? null
    : modelSelection;
  const providers = serverConfig?.providers;
  const freshContext = selectedDraft.freshContext === true;
  const selectPendingHandoff = useMemo(
    () => (structure: ThreadStructure | null) =>
      resolvePendingHandoff(structure, handoffSelection, providers ?? [], freshContext),
    [handoffSelection, providers, freshContext],
  );
  const pendingHandoff = useThreadStructureValue(selectedThreadDetailRef, selectPendingHandoff);
  const runtimeMode = threadDraftSettings.runtimeMode ?? selectedThread?.runtimeMode ?? null;
  // Plan mode is not offered to users; every send runs in build mode.
  const interactionMode = selectedThread ? DEFAULT_PROVIDER_INTERACTION_MODE : null;
  const canSwitchThreadProvider = threadAllowsProviderSwitch({
    thread: selectedThreadShell,
    projection: selectedThreadProjection?.projection,
  });
  const detailRuntime = useThreadStructureValue(selectedThreadDetailRef, selectRuntime);
  const selectedThreadRuntime = selectedThreadProjection
    ? detailRuntime
    : (selectedThreadShell?.runtime ?? null);
  const selectActivityRun = useMemo(
    () => (structure: ThreadStructure | null) =>
      structure === null ? null : deriveThreadActivityRun(structure, providers),
    [providers],
  );
  const detailActivityRun = useThreadStructureValue(selectedThreadDetailRef, selectActivityRun);
  const rawSelectedThreadActivityRun = selectedThreadProjection
    ? detailActivityRun
    : (selectedThreadShell?.latestRun ?? null);
  const detailLatestRun = useThreadStructureValue(selectedThreadDetailRef, selectLatestRun);
  const selectedThreadLatestRun = selectedThreadProjection ? detailLatestRun : null;
  const selectedThreadDetailBehindShell = isDetailBehindShell(
    selectedThreadLatestRun,
    selectedThreadShell?.latestRun ?? null,
  );

  const activeRunId =
    selectedThreadRuntime?.activeRunId && threadRuntimeIsActive(selectedThreadRuntime)
      ? selectedThreadRuntime.activeRunId
      : null;
  const selectCompaction = useMemo(() => selectRunCompaction(activeRunId), [activeRunId]);
  const runCompaction = useQuietVisibleTurnItemsValue(
    activeRunId === null ? null : selectedThreadDetailRef,
    selectCompaction,
  );
  const compactCommandIsActive =
    selectedThreadQueuedMessages.some(
      (message) =>
        message.messageId === dispatchingQueuedMessageId &&
        message.text.trim().toLowerCase() === "/compact" &&
        message.attachments.length === 0,
    ) || runCompaction.commandActive;
  const compactionRunning = runCompaction.running;
  const rawIsCompacting = compactCommandIsActive || compactionRunning;
  const compactionBlocksSteer = compactionBlocksSteering({
    compactCommandIsActive,
    compactionRunning,
    steersDuringCompaction: threadSteersDuringCompaction(selectedThreadProjection?.projection),
    run: selectedThreadProjection?.projection.runs.find((run) => run.id === activeRunId),
    messages: selectedThreadMessages,
  });
  const steerAwaitsStop = queueWorkflow?.canPromoteToSteer === true && !compactionBlocksSteer;
  const selectStopRequested = useMemo(
    () => (structure: ThreadStructure | null) => runStopRequested(structure, activeRunId),
    [activeRunId],
  );
  const stopRequested = useThreadStructureValue(
    steerAwaitsStop ? selectedThreadDetailRef : null,
    selectStopRequested,
  );
  const rawCanSteerActiveTurn = steerAwaitsStop && !stopRequested;
  // A stop or a restart holds the queue, completion wakes included, until it
  // is resumed; the queue sheet lists only the user's own messages.
  const queueHeld = queueWorkflow?.isHeld === true;
  const lastErrorClass = selectedThreadRuntime?.lastErrorClass;
  const selectResumableRunId = useMemo(
    () => (structure: ThreadStructure | null) =>
      structure === null
        ? null
        : deriveResumableRunId(structure, lastErrorClass === undefined ? null : { lastErrorClass }),
    [lastErrorClass],
  );
  const resumableRunId = useThreadStructureValue(selectedThreadDetailRef, selectResumableRunId);
  const canResume = selectedThreadProjection
    ? canResumeThread(selectedThreadProjection.projection, resumableRunId, queueHeld)
    : queueHeld;

  const rawRunlessWorkStartedAt = useThreadStructureValue(
    selectedThreadDetailRef,
    selectRunlessWorkStartedAt,
  );
  const rawActiveWorkStartedAt = (() => {
    if (!selectedThreadShell) {
      return null;
    }
    return (
      resolveThreadWorkingStartedAt({
        latestRun: rawSelectedThreadActivityRun,
        runtime: selectedThreadRuntime,
      }) ?? rawRunlessWorkStartedAt
    );
  })();
  const rawProviderSubagentStatus = useThreadStructureValue(
    selectedThreadDetailRef,
    selectProviderSubagentStatus,
  );
  const rawActiveThreadBusy = threadRuntimeIsActive(selectedThreadRuntime);
  const rawInterruptibleRunId = threadRuntimeHasInterruptibleRun(selectedThreadRuntime)
    ? (selectedThreadRuntime?.activeRunId ?? null)
    : null;

  const selectedSandboxSleepStatus = useAtomValue(
    liveSandboxSleepStatusByEnvironmentIdAtom,
    (statuses) =>
      selectedThreadShell ? (statuses.get(selectedThreadShell.environmentId) ?? null) : null,
  );
  const selectedSandboxSleepThread = useAtomValue(
    liveSandboxSleepThreadsByEnvironmentIdAtom,
    (byEnv) =>
      selectedThreadShell
        ? (byEnv.get(selectedThreadShell.environmentId)?.get(selectedThreadShell.id) ?? null)
        : null,
  );
  const selectedConnectionPhase =
    selectedEnvironmentRuntime?.connectionState === "connected" ? "connected" : null;
  const effectiveSelectedSandboxSleepStatus =
    selectedSandboxSleepStatus === "asleep" && selectedConnectionPhase !== "connected"
      ? ("asleep" as const)
      : null;
  const asleepThreadActivity = resolveAsleepThreadActivity({
    sandboxSleepState: effectiveSelectedSandboxSleepStatus,
    sandboxSleepThread:
      effectiveSelectedSandboxSleepStatus === "asleep" ? selectedSandboxSleepThread : null,
    connectionPhase: selectedConnectionPhase,
  });
  const cachedDetailBehindSettledShell = isCachedDetailStaleWorkingBehindShell({
    detailStatus: selectedThreadDetailStatus,
    detailRuntime: selectedThreadProjection ? selectedThreadRuntime : null,
    detailLatestRun: selectedThreadLatestRun,
    detailRunlessWorkActive: rawRunlessWorkStartedAt !== null,
    shell: selectedThreadShell,
  });
  const suppressStaleActivity = asleepThreadActivity !== null || cachedDetailBehindSettledShell;
  const selectedThreadActivityRun =
    suppressStaleActivity &&
    rawSelectedThreadActivityRun !== null &&
    (isThreadRunActive(rawSelectedThreadActivityRun) ||
      rawSelectedThreadActivityRun.completedAt === null)
      ? cachedDetailBehindSettledShell && selectedThreadShell?.latestRun
        ? selectedThreadShell.latestRun
        : null
      : rawSelectedThreadActivityRun;
  const selectedThreadAnnouncedRun = announcedRun(
    selectedThreadActivityRun,
    selectedThreadProjection?.projection.runs ?? [],
  );
  const isCompacting = !suppressStaleActivity && rawIsCompacting;
  const canSteerActiveTurn = !suppressStaleActivity && rawCanSteerActiveTurn;
  const runlessWorkActive = !suppressStaleActivity && rawRunlessWorkStartedAt !== null;
  const activeWorkStartedAt = suppressStaleActivity ? null : rawActiveWorkStartedAt;
  const providerSubagentStatus = suppressStaleActivity
    ? reconcileSuppressedProviderSubagentStatus(rawProviderSubagentStatus, {
        completed:
          asleepThreadActivity === "completed" ||
          (cachedDetailBehindSettledShell &&
            selectedThreadShell?.latestRun?.status === "completed"),
        completedAt: selectedThreadShell?.latestRun?.completedAt ?? null,
      })
    : rawProviderSubagentStatus;
  const activeThreadBusy = !suppressStaleActivity && rawActiveThreadBusy;
  const interruptibleRunId = suppressStaleActivity ? null : rawInterruptibleRunId;
  const threadIdle =
    !activeThreadBusy &&
    !runlessWorkActive &&
    !isCompacting &&
    selectedThreadQueuedMessages.length === 0;
  // Only a send into an idle thread can compact first, so the rows are read only then.
  const idleDetailRef = threadIdle ? selectedThreadDetailRef : null;
  const idleStructure = useQuietThreadStructure(idleDetailRef);
  const idleVisibleTurnItems = useQuietVisibleTurnItems(idleDetailRef);
  const resumeCompactionTokens = (selection: ModelSelection | null, text: string, now: string) =>
    selectedEnvironmentRuntime?.connectionState === "connected" &&
    idleStructure !== null &&
    serverConfig != null &&
    selection !== null
      ? compactBeforeSendTokens({
          projection: idleStructure.projection,
          visibleTurnItems: idleVisibleTurnItems,
          selection,
          providers: serverConfig.providers,
          settings: serverConfig.settings,
          text,
          threadIdle,
          now,
        })
      : null;
  // Older servers decode the missing setting as false, so true also proves the method exists.
  const latestRun = selectedThread?.latestRun ?? null;
  const promptSuggestionQuery = useEnvironmentQuery(
    selectedThread && latestRun !== null && serverConfig?.settings.promptSuggestionsEnabled === true
      ? orchestrationEnvironment.v2.promptSuggestion({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id },
        })
      : null,
  );
  // A fresh session cannot see what the suggestion refers to; a queued edit owns the composer.
  // A sent message is not yet a run, so the last run's suggestion would return until it starts.
  const promptSuggestion =
    activeThreadBusy ||
    selectedThreadQueuedMessages.length > 0 ||
    selectedThreadPendingAcknowledgedMessages.length > 0 ||
    isCompacting ||
    queuedRunEdit !== null ||
    selectedDraft.freshContext === true
      ? null
      : (offeredPromptSuggestion(
          promptSuggestionQuery.data,
          latestRun,
          selectedThreadProjection?.projection.runs ?? [],
        )?.text ?? null);
  const nowMinuteMs = useNowMinuteMs();
  const compactTokens =
    selectedDraft.freshContext === true
      ? null
      : resumeCompactionTokens(modelSelection, "", new Date(nowMinuteMs).toISOString());
  const fullHistoryThreadKeys = useAtomValue(fullHistoryThreadKeysAtom);
  const keepFullHistory =
    selectedThreadKey !== null && fullHistoryThreadKeys[selectedThreadKey] === true;

  const cancelQueuedRunEdit = () => {
    if (selectedThreadKey === null || savingQueuedEditRef.current) return;
    endQueuedRunEdit(selectedThreadKey);
  };

  const onRemoveQueuedEditAttachment = (attachmentId: string) => {
    if (selectedThreadKey === null) return;
    removeQueuedRunEditAttachment(selectedThreadKey, attachmentId);
  };

  const saveQueuedRunEdit = async () => {
    const thread = selectedThreadShell;
    if (!thread || savingQueuedEditRef.current) return;
    const threadKey = scopedThreadKey(thread.environmentId, thread.id);
    const edit = getQueuedRunEdit(threadKey);
    if (edit === null) return;
    const draftKey = queuedEditDraftKey(threadKey, edit.runId);
    if (hasComposerDraftOperations(draftKey)) {
      Dialog.alert(
        resolve(msg("Could not save the queued message")),
        resolve(msg("Wait for draft changes to finish before saving.")),
      );
      return;
    }
    const draft = getComposerDraftSnapshot(draftKey);
    const text = trimMessageText(draft.text);
    const keptAttachments = keptQueuedEditAttachments(edit, draft.context);
    if (text.length === 0 && keptAttachments.length === 0 && draft.attachments.length === 0) {
      Dialog.alert(
        resolve(msg("Add a message")),
        resolve(msg("A queued message cannot be left empty.")),
      );
      return;
    }
    if (keptAttachments.length + draft.attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      Dialog.alert(
        resolve(msg("Too many attachments")),
        resolve(
          msg`Remove attachments until there are at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}.`,
        ),
      );
      return;
    }
    // A queued message stays in its thread, so saving `/side` would send it to main.
    if (parseSideChatCommand(text)) {
      Dialog.alert(
        resolve(msg("Queued message not updated")),
        resolve(
          msg`A queued message can't move to a side chat. Remove ${{ side: "/side" }} or ${{ btw: "/btw" }} to save it.`,
        ),
      );
      return;
    }
    const finishSave = startQueuedRunEditSave(threadKey);
    if (finishSave === null) return;
    savingQueuedEditRef.current = true;
    setIsSavingQueuedEdit(true);
    const capabilities = selectedEnvironmentRuntime?.serverConfig?.environment.capabilities;
    const prepared = await settlePromise(() =>
      Effect.runPromise(
        prepareTurnAttachments({
          environmentId: thread.environmentId,
          attachments: draft.attachments,
          supportsImageUploads: capabilities !== undefined,
          uploadAttachment: (attachment) =>
            uploadComposerAttachmentShared(thread.environmentId, attachment),
        }),
      ),
    );
    if (AsyncResult.isFailure(prepared)) {
      savingQueuedEditRef.current = false;
      setIsSavingQueuedEdit(false);
      finishSave(false);
      const error = squashAtomCommandFailure(prepared);
      Dialog.alert(
        resolve(msg("Could not save the queued message")),
        errorDisplayMessage(error, resolve) ?? resolve(msg("Your edit is still in the composer.")),
      );
      return;
    }
    if (prepared.value.status !== "ready") {
      savingQueuedEditRef.current = false;
      setIsSavingQueuedEdit(false);
      finishSave(false);
      return;
    }
    const payload = resolveQueuedEditPayload({
      edit,
      draftContext: draft.context,
      draftAttachments: draft.attachments,
      uploaded: prepared.value.attachments,
    });
    const result = await editQueuedRun({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.id,
        runId: edit.runId,
        text: restoreAttachmentOnlyBootstrapPrompt(text, payload.attachments.length > 0),
        ...(!edit.followsThreadSelection || draft.modelSelection
          ? { modelSelection: draft.modelSelection ?? thread.modelSelection }
          : {}),
        edit: {
          messageId: edit.messageId,
          attachments: payload.attachments,
          ...(payload.context ? { context: payload.context } : {}),
        },
      },
    });
    savingQueuedEditRef.current = false;
    setIsSavingQueuedEdit(false);
    if (result._tag !== "Success") {
      // The run left the queue during the save; its exit already told the composer what happened.
      if (!finishSave(false)) return;
      Dialog.alert(
        resolve(msg("Could not save the queued message")),
        resolve(msg("It may have already started. Your edit is still in the composer.")),
      );
      return;
    }
    // False when the edit was cancelled or begun again meanwhile; its draft is the newer edit's.
    if (finishSave(true)) {
      clearComposerDraft(draftKey, {
        deferAttachmentCleanup: true,
      });
    }
    scheduleUnusedComposerAttachmentCleanup(draft.attachments);
  };

  const onSendMessage = async (
    followUpOverride?: ActiveTurnComposerAction,
    beforeDispatch?: (
      text: string,
      hasAttachmentsOrContext: boolean,
    ) => Promise<boolean | "responded">,
    onWillEnqueue?: () => void,
  ) => {
    if (
      selectedThreadShell &&
      selectedEnvironmentRuntime?.connectionState === "connected" &&
      !readEnvironmentScope(selectedThreadShell.environmentId, AuthOrchestrationOperateScope)
    )
      return null;
    if (!selectedThreadShell) {
      return null;
    }
    // Before thread creation succeeds, follow-ups could become orphaned and be dropped by the drain.
    if (selectedThreadCreation !== null) {
      return null;
    }

    const editKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
    if (getQueuedRunEdit(editKey) !== null) {
      await saveQueuedRunEdit();
      return null;
    }
    if (input.workspaceMissing) return null;

    // Until a side chat start settles, its draft may be only partly back in the composer.
    if (startingSideChatRef.current) return null;
    const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
    const draft = getComposerDraftSnapshot(threadKey);
    if (appAtomRegistry.get(composerContextImportsAtom)[threadKey]) return null;
    const thread = selectedThreadShell;
    const text = trimMessageText(draft.text);
    const attachments = draft.attachments;
    if (
      composerAttachmentUploadBlockReason(
        {
          environmentId: selectedThreadShell.environmentId,
          attachments,
          connected: selectedEnvironmentRuntime?.connectionState === "connected",
          serverConfig: selectedEnvironmentRuntime?.serverConfig ?? null,
          states: appAtomRegistry.get(composerAttachmentUploadsAtom),
        },
        resolve,
      ) !== null
    )
      return null;
    if (text.length === 0 && attachments.length === 0) {
      return null;
    }
    const serverConfig = selectedEnvironmentRuntime?.serverConfig;
    const modelSelection =
      draft.modelSelection ?? resolveThreadModelSelection(serverConfig, thread);
    const modelUnavailable =
      selectedEnvironmentRuntime?.connectionState === "connected" &&
      isModelSelectionUnavailable(serverConfig, modelSelection, thread.projectId);
    const alertModelUnavailable = () => {
      const { title, detail } = describeUnavailableModelSelection(
        serverConfig,
        modelSelection,
        thread.projectId,
        resolve,
      );
      Dialog.alert(title, detail);
    };
    // Recovery preserves over-cap attachments; require trimming or outbox delivery would reject indefinitely.
    if (attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      Dialog.alert(
        resolve(msg("Too many attachments")),
        resolve(
          msg`Remove attachments until there are at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}.`,
        ),
      );
      return null;
    }

    const contextBlockReason = composerContextSendBlockReason(draft.context, resolve);
    if (contextBlockReason) {
      Dialog.alert(resolve(msg("Too much context")), contextBlockReason);
      return null;
    }

    // A redirect's text answers its approval, so `/side` there is that text, not the command.
    const sideChatCommand = beforeDispatch === undefined ? parseSideChatCommand(text) : null;
    if (sideChatCommand) {
      const sideChatModelSelection =
        serverConfig?.settings && serverConfig.providers
          ? (resolveSideChatModelSelection({
              settings: serverConfig.settings,
              providers: serverConfig.providers,
              projectId: thread.projectId,
              parentModelSelection: modelSelection,
              managedPolicy: serverConfig.managedPolicy,
            }) ?? modelSelection)
          : modelSelection;
      const sideChatModelUnavailable =
        selectedEnvironmentRuntime?.connectionState === "connected" &&
        isModelSelectionUnavailable(serverConfig, sideChatModelSelection, thread.projectId);
      if (sideChatUnavailableReason !== null) {
        Dialog.alert(resolve(msg("Side chat not started")), sideChatUnavailableReason);
      } else if (
        sideChatCommand.prompt.length === 0 &&
        attachments.length === 0 &&
        (draft.context?.records.length ?? 0) === 0
      ) {
        Dialog.alert(
          resolve(msg("Ask a side question")),
          resolve(msg`Type the question after ${{ command: "/side" }}, then send it.`),
        );
      } else if (sideChatModelUnavailable) {
        const { title, detail } = describeUnavailableModelSelection(
          serverConfig,
          sideChatModelSelection,
          thread.projectId,
        );
        Dialog.alert(title, detail);
      } else {
        startingSideChatRef.current = true;
        // Cleared at send, like a queued message, so nothing in it can vanish mid-start. The
        // holds keep the local files until the side chat has them or the draft has them back.
        const fileHolds = attachments
          .filter(isFileBackedComposerAttachment)
          .map(retainComposerAttachmentFileForPreview);
        const starting = settlePromise(async () => {
          const prepared = await Effect.runPromise(
            prepareTurnAttachments({
              environmentId: thread.environmentId,
              attachments,
              supportsImageUploads: true,
              uploadAttachment: (attachment) =>
                uploadComposerAttachmentShared(thread.environmentId, attachment),
            }),
          );
          if (prepared.status !== "ready") return false;
          return input.startSideChat(
            { environmentId: thread.environmentId, threadId: thread.id },
            {
              ...serializeComposerMessageForServer(
                restoreAttachmentOnlyBootstrapPrompt(
                  sideChatCommand.prompt,
                  prepared.attachments.length > 0,
                ),
                uploadedComposerContext(draft.context, attachments, prepared.attachments),
              ),
              attachments: prepared.attachments,
              draftAttachments: attachments,
              titleSeed: deriveThreadTitleSeed(
                { text: sideChatCommand.prompt, attachments },
                resolve,
              ),
            },
            {
              runtimeMode: draft.runtimeMode ?? thread.runtimeMode,
              modelSelection: sideChatModelSelection,
            },
          );
        });
        // Only now: the side chat has joined the draft's uploads, so none of them starts over.
        clearComposerDraftContent(threadKey, { deferAttachmentCleanup: true });
        const started = await starting;
        if (AsyncResult.isSuccess(started) && started.value) {
          scheduleUnusedComposerAttachmentCleanup(attachments);
        } else {
          // Restore with uncapped append; a capped merge could drop attachments added meanwhile.
          // A failed disk write still leaves the merged draft in memory, and the append saves again.
          await mergeComposerDraftContent(threadKey, {
            text: draft.text,
            context: draft.context,
            attachments: [],
          }).catch(() => undefined);
          appendComposerDraftAttachments(threadKey, attachments, { restore: true });
          if (AsyncResult.isFailure(started)) {
            const error = squashAtomCommandFailure(started);
            const m = await getMessages();
            Dialog.alert(
              m(msg("Side chat not started")),
              errorDisplayMessage(error, m) ?? m(msg("Could not start a side chat.")),
            );
          }
        }
        startingSideChatRef.current = false;
        for (const release of fileHolds) release();
      }
      return null;
    }
    // A redirect's text answers its approval, so /clear there is that text, not the command.
    if (
      beforeDispatch === undefined &&
      selectedEnvironmentRuntime?.serverConfig?.environment.capabilities.freshContext === true &&
      thread.latestRun != null &&
      attachments.length === 0 &&
      draft.context === undefined &&
      isClearComposerCommand(text)
    ) {
      setFreshSessionPending(threadKey, true);
      clearComposerDraftContent(threadKey);
      return null;
    }

    if (modelUnavailable) {
      alertModelUnavailable();
      return null;
    }
    const provider = serverConfig?.providers.find(
      (entry) => entry.instanceId === modelSelection.instanceId,
    );
    const feedbackCommand =
      attachments.length === 0 && provider?.driver === "codex"
        ? parseCodexFeedbackCommand(text)
        : null;
    if (feedbackCommand) {
      if (!readEnvironmentScope(selectedThreadShell.environmentId, AuthOrchestrationOperateScope))
        return null;
      if (thread.activeProviderThreadId === null) {
        Dialog.alert(
          resolve(msg`Start a ${{ provider: "Codex" }} thread first`),
          resolve(msg("Send a message before you submit feedback.")),
        );
        return null;
      }
      const metadata = makeQueuedMessageMetadata();
      await submitCodexFeedback(
        {
          submission: {
            id: MessageId.make(metadata.messageId),
            command: text,
            createdAt: metadata.createdAt,
          },
          clearDraft: () => clearComposerDraftContent(threadKey),
          onUpdate: (submission) => {
            setFeedbackSubmissionsByThreadKey((current) => {
              const existing = current[threadKey] ?? [];
              const found = existing.some((entry) => entry.id === submission.id);
              return {
                ...current,
                [threadKey]: found
                  ? existing.map((entry) => (entry.id === submission.id ? submission : entry))
                  : [...existing, submission],
              };
            });
          },
          upload: () =>
            uploadThreadFeedback({
              environmentId: thread.environmentId,
              input: { threadId: thread.id, ...feedbackCommand },
            }),
        },
        resolve,
      );
      return null;
    }

    if (beforeDispatch !== undefined) {
      const response = await beforeDispatch(
        text,
        attachments.length > 0 || draft.context !== undefined,
      );
      if (!response) return null;
      // A context paste still landing, or any draft or settings change while approvals were
      // declined, means this snapshot is no longer what the user sent.
      if (appAtomRegistry.get(composerContextImportsAtom)[threadKey]) return null;
      const current = getComposerDraftSnapshot(threadKey);
      if (
        current.text !== draft.text ||
        JSON.stringify(current.context) !== JSON.stringify(draft.context) ||
        JSON.stringify(current.modelSelection) !== JSON.stringify(draft.modelSelection) ||
        current.runtimeMode !== draft.runtimeMode ||
        current.interactionMode !== draft.interactionMode ||
        current.attachments.length !== attachments.length ||
        current.attachments.some((attachment, index) => attachment.id !== attachments[index]?.id)
      )
        return null;
      if (response === "responded") {
        clearComposerDraftContent(threadKey);
        return null;
      }
    }

    // Resolve at send time because outbox delivery may be delayed.
    // An approval redirect must steer the waiting turn instead of queueing behind it.
    const activeTurnDefault = beforeDispatch !== undefined ? "steer" : followUpBehavior;
    const followUpAction = resolveComposerDispatchMode({
      running: activeThreadBusy,
      canSteer: canSteerActiveTurn,
      alternateModifier: followUpOverride !== undefined && followUpOverride !== activeTurnDefault,
      activeTurnDefault,
    });
    const setupRunning = [selectedThreadActivityRun?.status, selectedThreadRuntime?.status].some(
      (status) => status === "preparing" || status === "starting",
    );
    const followUpDispatchMode = setupRunning
      ? "queue"
      : followUpAction === "auto"
        ? null
        : followUpAction;

    // A redirect belongs to the approval it answers; the armed session waits for the next message.
    const freshContext = beforeDispatch === undefined && isFreshSessionPending(threadKey);
    const metadata = makeQueuedMessageMetadata();
    // A fresh session drops the context a compaction would summarize. Only a send the notice
    // announced compacts, since the notice's minute clock can trail the exact deadline.
    const keptFullHistory = appAtomRegistry.get(fullHistoryThreadKeysAtom)[threadKey] === true;
    const compactBeforeSend =
      compactTokens !== null &&
      !freshContext &&
      followUpDispatchMode === null &&
      !keptFullHistory &&
      resumeCompactionTokens(modelSelection, text, metadata.createdAt) !== null;
    const messageId = MessageId.make(metadata.messageId);
    onWillEnqueue?.();
    clearThreadComposerError(threadKey);
    const enqueuePromise = enqueueThreadOutboxMessage({
      environmentId: selectedThreadShell.environmentId,
      threadId: selectedThreadShell.id,
      messageId,
      commandId: CommandId.make(metadata.commandId),
      text,
      attachments,
      context: draft.context,
      modelSelection,
      runtimeMode: draft.runtimeMode ?? thread.runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      ...(compactBeforeSend
        ? { compactBeforeSend, dispatchMode: "queue" as const }
        : followUpDispatchMode === null
          ? {}
          : { dispatchMode: followUpDispatchMode }),
      ...(freshContext ? { freshContext: true } : {}),
      createdAt: metadata.createdAt,
    });
    clearComposerDraftContent(threadKey, { deferAttachmentCleanup: true });
    if (freshContext) setFreshSessionPending(threadKey, false);
    enqueuePromise.then(
      () => {
        // A toggle made while this send was in flight belongs to the next message.
        if (keptFullHistory) setKeepFullHistory(threadKey, false);
        // The outbox now holds the message; a kill before the debounced save would bring the draft back.
        void flushComposerDrafts().catch((error) => {
          console.warn("[composer-drafts] failed to persist a sent draft", error);
        });
        scheduleUnusedComposerAttachmentCleanup(attachments);
        void wakeSandboxForSend(selectedThreadShell.environmentId, { alertOnFailure: true });
      },
      (error: unknown) => {
        // Restore with uncapped append; capped merge could drop attachments added during the failed write.
        void mergeComposerDraftContent(threadKey, {
          text,
          context: draft.context,
          attachments: [],
        });
        appendComposerDraftAttachments(threadKey, attachments, { restore: true });
        if (freshContext) setFreshSessionPending(threadKey, true);
        setThreadComposerError(
          threadKey,
          errorDisplayMessage(error, resolve) ?? resolve(msg("Failed to save the queued message.")),
        );
      },
    );
    return messageId;
  };

  // Side chats do not nest or start from subagents, and need a server that forks them.
  const sideChatUnavailableReason = (() => {
    const serverConfig = selectedEnvironmentRuntime?.serverConfig;
    if (selectedThreadShell?.lineage.sideChat === true)
      return resolve(msg("Side chats cannot start side chats."));
    if (selectedThreadShell?.lineage.relationshipToParent === "subagent") {
      return resolve(msg("Subagent threads cannot start side chats."));
    }
    if (!selectedThreadShell || !serverConfig) {
      return resolve(msg("Side chats are not ready yet. Try again in a moment."));
    }
    if (serverConfig.environment.capabilities.sideChats !== true) {
      return resolve(
        msg`Update this environment's ${{ product: "S3 Code" }} server to use side chats.`,
      );
    }
    if (selectedThreadCreation !== null) {
      return resolve(msg("Side chats start after the first message."));
    }
    if (
      orchestrationV2WorktreePending(
        selectedThreadShell.worktreePath ?? null,
        selectedThreadProjection?.projection.runs ?? [],
      )
    ) {
      return resolve(msg("Available once the thread's worktree is set up."));
    }
    return null;
  })();

  /** Queues a standalone text command such as `/goal clear` and leaves the composer draft alone. */
  const onSendCommand = async (text: string) => {
    if (
      input.workspaceMissing ||
      !selectedThreadShell ||
      selectedThreadCreation !== null ||
      (selectedEnvironmentRuntime?.connectionState === "connected" &&
        !readEnvironmentScope(selectedThreadShell.environmentId, AuthOrchestrationOperateScope))
    ) {
      return null;
    }
    const thread = selectedThreadShell;
    // Goal commands belong to the thread itself, not the model or modes picked in the draft.
    const serverConfig = selectedEnvironmentRuntime?.serverConfig;
    const modelSelection = resolveThreadModelSelection(serverConfig, thread);
    if (
      selectedEnvironmentRuntime?.connectionState === "connected" &&
      isModelSelectionUnavailable(serverConfig, modelSelection, thread.projectId)
    ) {
      const { title, detail } = describeUnavailableModelSelection(
        serverConfig,
        modelSelection,
        thread.projectId,
        resolve,
      );
      Dialog.alert(title, detail);
      return null;
    }
    const metadata = makeQueuedMessageMetadata();
    const messageId = MessageId.make(metadata.messageId);
    await enqueueThreadOutboxMessage({
      environmentId: thread.environmentId,
      threadId: thread.id,
      messageId,
      commandId: CommandId.make(metadata.commandId),
      text,
      restoreToDraft: false,
      attachments: [],
      modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: metadata.createdAt,
    });
    void wakeSandboxForSend(thread.environmentId, { alertOnFailure: true });
    return messageId;
  };

  const onChangeDraftMessage = (value: string) => {
    if (!selectedThreadShell) {
      return;
    }

    const threadKey = activeComposerDraftKey(selectedThreadShell);
    setComposerDraftText(threadKey, value);
  };

  const {
    onPickDraftMedia,
    onPickDraftFiles,
    onNativePasteImages,
    onNativePasteText,
    onAttachPreviewFile,
  } = useComposerAttachmentActions({
    draftKey: selectedThreadShell ? activeComposerDraftKey(selectedThreadShell) : null,
    serverConfig: selectedEnvironmentRuntime?.serverConfig,
    queuedEditThreadKey: queuedRunEdit === null ? null : selectedThreadKey,
  });

  const onRemoveDraftImage = (imageId: string) => {
    if (!selectedThreadShell) {
      return;
    }

    const threadKey = activeComposerDraftKey(selectedThreadShell);
    removeComposerDraftAttachment(threadKey, imageId);
  };

  return {
    promptSuggestion,
    feedbackSubmissions,
    dismissFeedback,
    selectedThreadActivityRun,
    selectedThreadAnnouncedRun,
    selectedThreadDetailBehindShell,
    selectedThreadQueueCount,
    selectedThreadQueuedMessages,
    selectedThreadPendingAcknowledgedMessages,
    dispatchingQueuedMessageId,
    activeWorkStartedAt,
    runlessWorkActive,
    extensionStatuses: deriveProviderExtensionStatuses(
      selectedThreadProjection?.projection ?? null,
    ),
    providerSubagentStatus,
    isCompacting,
    compactBeforeSend:
      compactTokens === null || selectedThreadKey === null
        ? null
        : {
            tokens: compactTokens,
            keepFullHistory,
            toggleKeepFullHistory: () => setKeepFullHistory(selectedThreadKey, !keepFullHistory),
          },
    composerDraftKey,
    followUpBehavior,
    canSteerActiveTurn,
    queueHeld,
    resumableRunId,
    canResume,
    queuedRunEdit,
    isSavingQueuedEdit,
    cancelQueuedRunEdit,
    onRemoveQueuedEditAttachment,
    modelSelection,
    pendingHandoff,
    canSwitchThreadProvider,
    runtimeMode,
    interactionMode,
    activeThreadBusy,
    interruptibleRunId,
    suppressStaleActivity,
    onChangeDraftMessage,
    onPickDraftMedia,
    onPickDraftFiles,
    onNativePasteImages,
    onAttachPreviewFile: async (loadFile: Parameters<typeof onAttachPreviewFile>[0]) => {
      if (selectedThreadKey !== null && isQueuedRunEditSaving(selectedThreadKey)) {
        Dialog.alert(resolve(msg("Could not attach photo or video")), resolve(msg("Try again.")));
        return;
      }
      await onAttachPreviewFile(loadFile);
    },
    onNativePasteText,
    onRemoveDraftImage,
    onSendMessage,
    onSendCommand,
    sideChatUnavailableReason,
  };
}
