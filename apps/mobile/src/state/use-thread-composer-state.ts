import { useComposerAttachmentActions } from "./use-composer-attachment-actions";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import * as Effect from "effect/Effect";
import * as Dialog from "../components/ui/Dialog";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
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
} from "@t3tools/client-runtime/state/thread-activity-announcement";
import {
  canResumeThread,
  deriveProviderSubagentStatus,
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
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type EnvironmentId,
  type ModelSelection,
  type RuntimeMode,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";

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
import { upgradeLegacyContextMessage } from "@t3tools/shared/composerContextLegacy";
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
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  compactionBlocksSteering,
  resolveComposerDispatchMode,
  type ActiveTurnComposerAction,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { Atom, AsyncResult } from "effect/reactivity";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { prepareTurnAttachments } from "../lib/attachmentUpload";
import { DEFAULT_FOLLOW_UP_BEHAVIOR } from "../lib/followUpBehavior";
import { mobilePreferencesAtom } from "./preferences";
import { makeQuickReplyRequestGuard } from "@t3tools/client-runtime/state/quick-replies";
import { environmentThreadDetails, threadEnvironment } from "./threads";
import {
  endQueuedRunEdit,
  getQueuedRunEdit,
  keptQueuedEditAttachments,
  queuedEditDraftKey,
  removeQueuedRunEditAttachment,
  resolveQueuedEditPayload,
  startQueuedRunEditSave,
  useQueuedRunEdit,
} from "./queued-run-edit";
import { msg, useMessages } from "gt-react-native";
import { m } from "../i18n/messages";
import { setPendingConnectionError } from "./use-remote-environment-registry";
import { clearThreadComposerError, setThreadComposerError } from "./thread-composer-error";
import {
  useQuietThreadStructure,
  useQuietVisibleTurnItems,
  useQuietVisibleTurnItemsValue,
  useSelectedThreadOutline,
  useThreadStructureValue,
} from "./use-thread-detail";
import { useThreadSelection } from "./use-thread-selection";
import { enqueueThreadOutboxMessage } from "./thread-outbox";
import { dispatchingQueuedMessageIdsAtom, useThreadOutboxMessages } from "./use-thread-outbox";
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

export function appendReviewCommentToDraft(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly attachments?: ReadonlyArray<DraftComposerImageAttachment>;
}): void {
  const threadKey = scopedThreadKey(input.environmentId, input.threadId);
  const upgraded = upgradeLegacyContextMessage(input.text);
  if (
    !insertComposerDraftContext(
      threadKey,
      reidentifyComposerContext(upgraded.text, upgraded.records, uuidv4),
    )
  ) {
    Dialog.alert(
      m(msg("Too many context items")),
      m(msg("Remove some context from the draft and try again.")),
    );
    return;
  }
  if (input.attachments && input.attachments.length > 0) {
    const rejectedCount = appendComposerDraftAttachments(threadKey, input.attachments, {
      appendReference: true,
    });
    if (rejectedCount > 0) {
      setPendingConnectionError(
        m(
          msg(
            "{count, plural, one {{count} comment attachment was not added. Messages can contain at most {max} attachments.} other {{count} comment attachments were not added. Messages can contain at most {max} attachments.}}",
            { count: rejectedCount, max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS },
          ),
        ),
      );
    }
  }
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

const hasPendingReplyRequest = makeQuickReplyRequestGuard(
  appAtomRegistry,
  environmentThreadDetails,
);

export function useThreadComposerState(input: {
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
  const selectedThreadActivityRun = selectedThreadProjection
    ? detailActivityRun
    : (selectedThreadShell?.latestRun ?? null);
  const detailLatestRun = useThreadStructureValue(selectedThreadDetailRef, selectLatestRun);
  const selectedThreadAnnouncedRun = announcedRun(
    selectedThreadActivityRun,
    selectedThreadProjection?.projection.runs ?? [],
  );
  const selectedThreadDetailBehindShell = isDetailBehindShell(
    selectedThreadProjection ? detailLatestRun : null,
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
  const isCompacting = compactCommandIsActive || compactionRunning;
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
  const canSteerActiveTurn = steerAwaitsStop && !stopRequested;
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

  const runlessWorkStartedAt = useThreadStructureValue(
    selectedThreadDetailRef,
    selectRunlessWorkStartedAt,
  );
  const activeWorkStartedAt = (() => {
    if (!selectedThreadShell) {
      return null;
    }
    return (
      resolveThreadWorkingStartedAt({
        latestRun: selectedThreadActivityRun,
        runtime: selectedThreadRuntime,
      }) ?? runlessWorkStartedAt
    );
  })();
  const runlessWorkActive = runlessWorkStartedAt !== null;

  const providerSubagentStatus = useThreadStructureValue(
    selectedThreadDetailRef,
    selectProviderSubagentStatus,
  );

  const activeThreadBusy = threadRuntimeIsActive(selectedThreadRuntime);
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
  const nowMinuteMs = useNowMinuteMs();
  const compactTokens =
    selectedDraft.freshContext === true
      ? null
      : resumeCompactionTokens(modelSelection, "", new Date(nowMinuteMs).toISOString());
  const fullHistoryThreadKeys = useAtomValue(fullHistoryThreadKeysAtom);
  const keepFullHistory =
    selectedThreadKey !== null && fullHistoryThreadKeys[selectedThreadKey] === true;
  const interruptibleRunId = threadRuntimeHasInterruptibleRun(selectedThreadRuntime)
    ? (selectedThreadRuntime?.activeRunId ?? null)
    : null;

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
    const draft = getComposerDraftSnapshot(queuedEditDraftKey(threadKey, edit.runId));
    const text = trimMessageText(draft.text);
    const keptAttachments = keptQueuedEditAttachments(edit, draft.context);
    if (text.length === 0 && keptAttachments.length === 0 && draft.attachments.length === 0) {
      Dialog.alert(m(msg("Add a message")), m(msg("A queued message cannot be left empty.")));
      return;
    }
    if (keptAttachments.length + draft.attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      Dialog.alert(
        m(msg("Too many attachments")),
        m(
          msg("Remove attachments until there are at most {max}.", {
            max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
          }),
        ),
      );
      return;
    }
    // A queued message stays in its thread, so saving `/side` would send it to main.
    if (parseSideChatCommand(text)) {
      Dialog.alert(
        m(msg("Queued message not updated")),
        m(
          msg("A queued message can't move to a side chat. Remove {side} or {btw} to save it.", {
            side: "/side",
            btw: "/btw",
          }),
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
        m(msg("Could not save the queued message")),
        errorDisplayMessage(error, m) ?? m(msg("Your edit is still in the composer.")),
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
        m(msg("Could not save the queued message")),
        m(msg("It may have already started. Your edit is still in the composer.")),
      );
      return;
    }
    // False when the edit was cancelled or begun again meanwhile; its draft is the newer edit's.
    if (finishSave(true)) {
      clearComposerDraft(queuedEditDraftKey(threadKey, edit.runId), {
        deferAttachmentCleanup: true,
      });
    }
    scheduleUnusedComposerAttachmentCleanup(draft.attachments);
  };

  const connected = selectedEnvironmentRuntime?.connectionState === "connected";
  const sendTarget = () => {
    const thread = selectedThreadShell;
    if (!thread || selectedThreadCreation !== null) return null;
    return !connected || readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)
      ? thread
      : null;
  };
  const onSendMessage = async (
    followUpOverride?: ActiveTurnComposerAction,
    beforeDispatch?: (
      text: string,
      hasAttachmentsOrContext: boolean,
    ) => Promise<boolean | "responded">,
    onWillEnqueue?: () => void,
    quickText?: string,
  ) => {
    const thread = sendTarget();
    if (!thread || startingSideChatRef.current) return null;
    const threadKey = scopedThreadKey(thread.environmentId, thread.id);
    if (getQueuedRunEdit(threadKey) !== null) {
      if (quickText === undefined) await saveQueuedRunEdit();
      return null;
    }
    if (
      quickText !== undefined &&
      (!connected || hasPendingReplyRequest(thread.environmentId, thread.id))
    )
      return null;
    const composer = getComposerDraftSnapshot(threadKey);
    const draft =
      quickText === undefined
        ? composer
        : { ...composer, text: quickText, context: undefined, attachments: [] };
    if (quickText === undefined && appAtomRegistry.get(composerContextImportsAtom)[threadKey])
      return null;
    const text = quickText ?? trimMessageText(draft.text);
    const attachments = draft.attachments;
    if (
      composerAttachmentUploadBlockReason({
        environmentId: thread.environmentId,
        attachments,
        connected,
        serverConfig: selectedEnvironmentRuntime?.serverConfig ?? null,
        states: appAtomRegistry.get(composerAttachmentUploadsAtom),
      }) !== null
    )
      return null;
    if (text.length === 0 && attachments.length === 0) {
      return null;
    }
    const serverConfig = selectedEnvironmentRuntime?.serverConfig;
    const modelSelection =
      draft.modelSelection ?? resolveThreadModelSelection(serverConfig, thread);
    const modelUnavailable =
      connected && isModelSelectionUnavailable(serverConfig, modelSelection, thread.projectId);
    const alertModelUnavailable = () => {
      const { title, detail } = describeUnavailableModelSelection(
        serverConfig,
        modelSelection,
        thread.projectId,
      );
      Dialog.alert(title, detail);
    };
    // Recovery preserves over-cap attachments; require trimming or outbox delivery would reject indefinitely.
    if (attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      Dialog.alert(
        m(msg("Too many attachments")),
        m(
          msg("Remove attachments until there are at most {max}.", {
            max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
          }),
        ),
      );
      return null;
    }

    const contextBlockReason = composerContextSendBlockReason(draft.context);
    if (contextBlockReason) {
      Dialog.alert(m(msg("Too much context")), contextBlockReason);
      return null;
    }

    // A redirect's text answers its approval, so `/side` there is that text, not the command.
    const sideChatCommand =
      quickText === undefined && beforeDispatch === undefined ? parseSideChatCommand(text) : null;
    if (sideChatCommand) {
      if (sideChatUnavailableReason !== null) {
        Dialog.alert(m(msg("Side chat not started")), sideChatUnavailableReason);
      } else if (
        sideChatCommand.prompt.length === 0 &&
        attachments.length === 0 &&
        (draft.context?.records.length ?? 0) === 0
      ) {
        Dialog.alert(
          m(msg("Ask a side question")),
          m(msg("Type the question after {command}, then send it.", { command: "/side" })),
        );
      } else if (modelUnavailable) {
        alertModelUnavailable();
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
              titleSeed: deriveThreadTitleSeed({ text: sideChatCommand.prompt, attachments }, m),
            },
            {
              runtimeMode: draft.runtimeMode ?? thread.runtimeMode,
              modelSelection,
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
            Dialog.alert(
              m(msg("Side chat not started")),
              error instanceof Error ? error.message : m(msg("Could not start a side chat.")),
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
      quickText === undefined &&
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
      quickText === undefined && attachments.length === 0 && provider?.driver === "codex"
        ? parseCodexFeedbackCommand(text)
        : null;
    if (feedbackCommand) {
      if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)) return null;
      if (thread.activeProviderThreadId === null) {
        Dialog.alert(
          m(msg("Start a {provider} thread first", { provider: "Codex" })),
          m(msg("Send a message before you submit feedback.")),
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
        m,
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
      running: activeThreadBusy && canSteerActiveTurn,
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
      environmentId: thread.environmentId,
      threadId: thread.id,
      messageId,
      commandId: CommandId.make(metadata.commandId),
      text,
      attachments,
      context: draft.context,
      modelSelection,
      runtimeMode: draft.runtimeMode ?? thread.runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      ...(quickText === undefined ? {} : { restoreToDraft: false }),
      ...(compactBeforeSend
        ? { compactBeforeSend, dispatchMode: "queue" as const }
        : followUpDispatchMode === null
          ? {}
          : { dispatchMode: followUpDispatchMode }),
      ...(freshContext ? { freshContext: true } : {}),
      createdAt: metadata.createdAt,
    });
    if (quickText === undefined)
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
      },
      (error: unknown) => {
        // Restore with uncapped append; capped merge could drop attachments added during the failed write.
        if (quickText === undefined)
          void mergeComposerDraftContent(threadKey, {
            text,
            context: draft.context,
            attachments: [],
          });
        appendComposerDraftAttachments(threadKey, attachments, { restore: true });
        if (freshContext) setFreshSessionPending(threadKey, true);
        setThreadComposerError(
          threadKey,
          errorDisplayMessage(error, m) ?? m(msg("Failed to save the queued message.")),
        );
      },
    );
    if (quickText !== undefined) await enqueuePromise;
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
        msg("Update this environment's {product} server to use side chats.", {
          product: "AgentVela",
        }),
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
    const thread = sendTarget();
    if (!thread) return null;
    const serverConfig = selectedEnvironmentRuntime?.serverConfig;
    const modelSelection = resolveThreadModelSelection(serverConfig, thread);
    if (connected && isModelSelectionUnavailable(serverConfig, modelSelection, thread.projectId)) {
      const { title, detail } = describeUnavailableModelSelection(
        serverConfig,
        modelSelection,
        thread.projectId,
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
    return messageId;
  };

  const onChangeDraftMessage = (value: string) => {
    if (!selectedThreadShell) {
      return;
    }

    const threadKey = activeComposerDraftKey(selectedThreadShell);
    setComposerDraftText(threadKey, value);
  };

  const { onPickDraftMedia, onPickDraftFiles, onNativePasteImages, onNativePasteText } =
    useComposerAttachmentActions({
      draftKey: selectedThreadShell ? activeComposerDraftKey(selectedThreadShell) : null,
      serverConfig: selectedEnvironmentRuntime?.serverConfig,
      existingAttachmentNames: queuedRunEdit?.existingAttachments.map(({ name }) => name),
    });

  const onRemoveDraftImage = (imageId: string) => {
    if (!selectedThreadShell) {
      return;
    }

    const threadKey = activeComposerDraftKey(selectedThreadShell);
    removeComposerDraftAttachment(threadKey, imageId);
  };

  return {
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
    onChangeDraftMessage,
    onPickDraftMedia,
    onPickDraftFiles,
    onNativePasteImages,
    onNativePasteText,
    onRemoveDraftImage,
    onSendMessage,
    onSendCommand,
    sideChatUnavailableReason,
  };
}
