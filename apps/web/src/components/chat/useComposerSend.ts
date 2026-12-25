import * as Equal from "effect/Equal";
import { type M, useMessages, msg } from "gt-react";
import {
  thrownErrorMessage,
  wasBootstrapThreadDeleted,
  wasLaunchThreadIdTaken,
} from "@t2code/client-runtime/errors";
import {
  isClearComposerCommand,
  isForkComposerCommand,
  parseSideChatCommand,
} from "@t2code/shared/composerTrigger";
import { readWorktreeBaseBranch } from "../../worktreeRepositoryChoiceStore";
import { armFreshSession, disarmFreshSession, readFreshSessionArm } from "./freshSessionArms";
import {
  mergeDirectPreviewAnnotation,
  resolveBackgroundDraftWorkspaceOptions,
  shouldDockDraftHeroForSubmission,
  buildExpiredTerminalContextToastCopy,
  deriveComposerSendState,
  boundAttachmentIds,
  formatOutgoingPrompt,
  optimisticMessageAttachments,
  planComposerTurn,
  deriveComposerSendTitle,
  snapshotComposerSend,
  withMessageContext,
  makeThreadErrorSetter,
} from "../ChatView.logic";
import { isUsageLimitsCommand } from "@t2code/shared/usageLimits";
import { isSkillReloadCommand } from "@t2code/client-runtime/providerSkills";
import { AuthOrchestrationOperateScope } from "@t2code/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import type {
  ComposerContextRecord,
  ResponseContextRecord,
  ThreadContextRecord,
  OrchestrationMessageContext,
} from "@t2code/contracts/composerContext";
import type { ScopedThreadRef } from "@t2code/contracts/environment";
import type { PreviewAnnotationPayload } from "@t2code/contracts/ipc";
import { DEFAULT_MODEL } from "@t2code/contracts/model";
import type { ModelSelection } from "@t2code/contracts/modelSelection";
import { ProviderInteractionMode, RuntimeMode } from "@t2code/contracts/providerPolicy";
import {
  declinePendingApprovals,
  sendApprovalFeedback,
} from "@t2code/client-runtime/state/thread-requests";
import {
  parseCodexFeedbackCommand,
  submitCodexFeedback,
  type CodexFeedbackSubmission,
} from "@t2code/client-runtime/state/threads";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t2code/client-runtime/environment";
import { createModelSelection } from "@t2code/shared/model";
import { type SetStateAction, useLayoutEffect, useRef, type Dispatch } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t2code/client-runtime/state/runtime";
import {
  type ComposerSubmissionIntent,
  collapseExpandedComposerCursor,
  parseStandaloneComposerSlashCommand,
} from "../../composer-logic";
import type { ChatMessage, SessionPhase } from "../../types";
import { recordPromptSent } from "../GitHubStarPrompt";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { rememberCopiedComposerAttachments } from "~/lib/copiedComposerAttachments";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t2code/shared/composerContextClipboard";
import { newMessageId, newThreadId } from "~/lib/utils";
import { planAdvanceToNextThread } from "../../advanceToNextThread";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { readPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  beginBackgroundDraftSubmissionByRef,
  clearBackgroundDraftSubmissionByRef,
  finalizePromotedDraftThreadByRef,
  markPromotedDraftThreadByRef,
  restoreFailedDraftThread,
  checkoutPullRequestUrlToLink,
  composerDraftHasUserContent,
  composerTargetKey,
  isFollowUpDraft,
  markFollowUpDraft,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type DraftThreadEnvMode,
  useComposerDraftStore,
  DraftId,
  type ComposerThreadTarget,
  type DraftSessionState,
} from "../../composerDraftStore";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import {
  collectInlineContextIds,
  ensureInlineContextReferences,
  formatInlineContextReference,
} from "@t2code/client-runtime/composer-editor/inline-context-references";
import {
  asKnownContextRecord,
  buildMessageContext,
  copyableAttachmentContextRecord,
  previewAnnotationContextReference,
  responseContextReference,
} from "../../lib/composerContextRecords";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { startComposerTurn, threadEnvironment } from "../../state/threads";
import { vcsEnvironment } from "../../state/vcs";
import { runMobileComposerTransition } from "./draftHeroTransition";
import { useClientSettingsHydrated, useEnvironmentSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { environmentPresentations } from "../../state/presentation";
import {
  approvalRedirectNotice,
  composerDraftContentChanged,
  loadBalancingSendWarning,
  multipleModelSendBlock,
  referencedThreadContexts,
} from "./composerSend.logic";
import { useMultipleModelSend } from "./useMultipleModelSend";
import type { SideChatMessage } from "./useSideChat";
import {
  FORK_UNAVAILABLE,
  type ComposerDispatchMode,
  type ForkLatest,
} from "@t2code/client-runtime/state/composer-dispatch";
import {
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
  readAttachmentUpload,
  releaseDraftAttachments,
  retryAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  countPreparingComposerImages,
  holdComposerSend,
  watchComposerSendEdits,
} from "./preparingComposerImages";
import {
  composerImageDedupKey,
  environmentFileUploadLimit,
  fileAttachmentCapabilityBlockReason,
} from "./composerAttachmentFiles";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { readEnvironmentScope, readPreparedConnection } from "../../state/session";
import { ensureWorktreeLayoutApproved } from "../../worktreeLayoutApproval";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  threadContextsOutsideEnvironment,
} from "@t2code/shared/composerContextReferences";
import {
  draftFanoutSelectionsAtom,
  draftSendState,
  type MultipleModelTarget,
  resolveMultipleModelTargets,
  prepareTurnAttachments,
  restoreComposerDraft,
} from "./chatViewSend";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t2code/client-runtime/state/shell";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { draftSendGroup } from "../../lib/draftThreadGroup";
import type { ComposerHandleRef } from "../../composerHandleContext";
import type { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import type { useDraftEnvironmentRouting } from "./useDraftEnvironmentRouting";
import type { useLocalDispatchState } from "./useLocalDispatchState";
import type { usePendingThreadRequests } from "./usePendingThreadRequests";
import type { useQueuedRunEdit } from "./useQueuedRunEdit";
import type { useTimelineFollow } from "./useTimelineFollow";
import type { useUsageLimitsPanel } from "./useUsageLimitsPanel";
import type { useWorktreeSetup } from "./useWorktreeSetup";
import { assertFanoutRetry, validateFanoutSelections } from "../../lib/composerFanout";
import {
  reserveComposerSendRecovery,
  assertFanoutRecoveryAdmission,
  hasPendingFileUploads,
  restoreComposerSendRecovery,
} from "../../lib/composerSendRecovery";
import { usePromptStashStore } from "../../promptStashStore";
import {
  composerDraftSendGuard,
  prepareComposerSendContext,
} from "../../lib/prepareComposerSendContext";
import type { UnifiedSettings } from "@t2code/contracts/settings";
import { resolvePlanFollowUpSubmission } from "../../proposedPlan";
import { usePlanFollowUpSend } from "./useProposedPlanSend";
import type { LatestProposedPlanState } from "../../session-logic";

const ENVIRONMENT_UNAVAILABLE_SEND_TOAST_TRAIL_SIZE = 3;

const selectPlanModeEnabled = (settings: UnifiedSettings) => settings.planModeEnabled;

function readEnvironmentPresentation(environmentId: EnvironmentId) {
  return appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId);
}

function liveAttachmentCapabilities(
  environmentId: EnvironmentId,
  files: ReadonlyArray<ComposerFileAttachment>,
  m: M,
) {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId) ?? null;
  const supportsAttachmentUploads = config !== null;
  return {
    supportsAttachmentUploads,
    fileBlockReason: fileAttachmentCapabilityBlockReason(
      {
        files,
        environmentId,
        attachmentUploadsCapabilityKnown: config !== null,
        supportsAttachmentUploads,
        ...environmentFileUploadLimit(config, readPreparedConnection(environmentId)),
      },
      m,
    ),
  };
}

// The reply leads the message, so its card sits above the text it is about. Text that
// already points at that response, from a pasted card, keeps its one reference.
function withReplyReference(prompt: string, replyTo: ResponseContextRecord | null) {
  return replyTo && !collectInlineContextIds(prompt).includes(replyTo.contextId)
    ? `${formatInlineContextReference(responseContextReference(replyTo))} ${prompt}`
    : prompt;
}

function draftHasNonPromptContent(target: ComposerThreadTarget) {
  const draft = useComposerDraftStore.getState().getComposerDraft(target);
  return draft ? composerDraftHasUserContent({ ...draft, prompt: "" }) : false;
}

type PendingThreadRequests = ReturnType<typeof usePendingThreadRequests>;
type LocalDispatchState = ReturnType<typeof useLocalDispatchState>;
type DraftEnvironmentRouting = ReturnType<typeof useDraftEnvironmentRouting>;
type UsageLimitsPanel = ReturnType<typeof useUsageLimitsPanel>;
type TimelineFollow = ReturnType<typeof useTimelineFollow>;

interface ComposerSendInput {
  readonly workspaceMissing?: boolean;
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeThreadKey: string | null;
  readonly activeThreadBranch: string | null;
  readonly activeProject: EnvironmentProject | null;
  readonly activeProjectIsScratch: boolean;
  readonly activeProjectDefaultModelSelection: ModelSelection | null;
  readonly activeProposedPlan: LatestProposedPlanState | null;
  readonly activeMessageCount: number;
  readonly isServerThread: boolean;
  readonly isLocalDraftThread: boolean;
  readonly isGitRepo: boolean;
  /** Undefined until the project folder's Git status has loaded. */
  readonly knownIsGitRepo: boolean | undefined;
  readonly phase: SessionPhase;
  readonly runtimeMode: RuntimeMode;
  readonly sendEnvMode: DraftThreadEnvMode;
  /** Tracked repositories a new worktree takes; undefined leaves the choice to the server. */
  readonly worktreeRepositories: ReadonlyArray<{ readonly path: string }> | undefined;
  readonly startFromOrigin: boolean;
  readonly localCheckoutBranchMismatch: {
    readonly threadBranch: string;
    readonly currentBranch: string;
  } | null;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly composerRef: ComposerHandleRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly promptRef: { current: string };
  readonly composerImagesRef: { current: ComposerImageAttachment[] };
  readonly composerFilesRef: { current: ComposerFileAttachment[] };
  readonly composerTerminalContextsRef: { current: TerminalContextDraft[] };
  readonly feedbackUploadsInFlightRef: { readonly current: Set<string> };
  readonly queuedRunEdit: ReturnType<typeof useQueuedRunEdit>;
  readonly isRevertingCheckpoint: boolean;
  readonly threadDetailLoading: boolean;
  readonly activeEnvironmentUnavailable: boolean;
  readonly isSendBusy: boolean;
  readonly sendQueuesBehindSetup: boolean;
  readonly isDraftHeroState: boolean;
  readonly panelAnimationsActive: boolean;
  readonly panelAnimationDurationMs: number;
  readonly keepFullHistory: boolean;
  /** `/clear` can arm a fresh session on this thread. */
  readonly freshSessionAvailable: boolean;
  readonly onForkLatest: ForkLatest | undefined;
  readonly resumeCompactionTokens: number | null;
  readonly showPlanFollowUpPrompt: boolean;
  readonly usageLimitsKey: string | null;
  readonly usageLimitsOffered: boolean;
  readonly openUsageLimits: UsageLimitsPanel["open"];
  readonly clearUsageLimitsFor: UsageLimitsPanel["clearFor"];
  readonly needsLoadBalancing: boolean;
  readonly loadBalancing: DraftEnvironmentRouting["loadBalancing"];
  readonly refreshBeforeSend: DraftEnvironmentRouting["refreshBeforeSend"];
  readonly readPendingEnvironmentChange: DraftEnvironmentRouting["readPendingEnvironmentChange"];
  readonly pendingApprovals: PendingThreadRequests["pendingApprovals"];
  readonly respondingRequestIds: PendingThreadRequests["respondingRequestIds"];
  readonly activePendingUserInput: PendingThreadRequests["activePendingUserInput"];
  readonly onAdvanceActivePendingUserInput: PendingThreadRequests["onAdvanceActivePendingUserInput"];
  readonly onRespondToApproval: PendingThreadRequests["onRespondToApproval"];
  readonly beginLocalDispatch: LocalDispatchState["beginLocalDispatch"];
  readonly resetLocalDispatch: LocalDispatchState["resetLocalDispatch"];
  readonly beginWorktreeSetup: ReturnType<typeof useWorktreeSetup>["begin"];
  readonly captureDraftHeroComposerRect: () => void;
  readonly setDockedDraftHeroThreadKey: Dispatch<SetStateAction<string | null>>;
  readonly setSetupQueueSendThreadKey: Dispatch<SetStateAction<string | null>>;
  readonly setOptimisticUserMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  /** Takes ownership of, and later releases, an optimistic message's blob previews. */
  readonly optimisticBlobPreviews: {
    readonly track: (message: ChatMessage) => void;
    readonly release: (message: ChatMessage) => void;
  };
  readonly setFeedbackSubmissionsByThreadKey: Dispatch<
    SetStateAction<Record<string, ReadonlyArray<CodexFeedbackSubmission>>>
  >;
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
  readonly setKeepFullHistory: (threadKey: string, keep: boolean) => void;
  readonly anchorNewTurn: TimelineFollow["anchorNewTurn"];
  readonly acknowledgeActiveThreadWoke: () => void;
  readonly handleInteractionModeChange: (mode: ProviderInteractionMode) => void;
  /** Resolves true once the side chat started and got the message. */
  readonly onSideChat?: ((message: SideChatMessage | undefined) => Promise<boolean>) | undefined;
  /** Refuses `/side` with this reason and keeps the draft. */
  readonly sideChatDisabledReason: string | null;
  readonly handleNewThreadInActiveProject: () => void;
  readonly persistThreadSettingsForNextTurn: (input: {
    threadId: ThreadId;
    createdAt: string;
    branch?: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }) => Promise<AtomCommandResult<void, unknown>>;
  /** Links a checked-out pull request to its thread; best effort, failures only logged. */
  readonly linkCheckoutPullRequest: (threadRef: ScopedThreadRef, url: string) => void;
}

function assertSendDraftCurrent(current: boolean) {
  if (!current)
    throw new Error("The draft changed before sending. Send again to include your latest draft.");
}

/**
 * Everything the composer's send button can start: a turn on this thread or a new one,
 * a multiple-model start, a queued or steering message, a plan follow-up or implementation
 * thread, a feedback upload, and resuming an interrupted run. Each path restores the draft
 * when it fails.
 */
export function useComposerSend(input: ComposerSendInput) {
  const m = useStableCallback(useMessages());
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    draftThread,
    activeThread,
    activeThreadKey,
    activeThreadBranch,
    activeProject,
    activeProjectIsScratch,
    activeProjectDefaultModelSelection,
    activeProposedPlan,
    activeMessageCount,
    isServerThread,
    isLocalDraftThread,
    isGitRepo,
    knownIsGitRepo,
    phase,
    runtimeMode,
    sendEnvMode,
    worktreeRepositories,
    startFromOrigin,
    localCheckoutBranchMismatch,
    logicalProjectEnvironments,
    providerInstanceEntries,
    composerRef,
    composerDraftTarget,
    promptRef,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    feedbackUploadsInFlightRef,
    queuedRunEdit,
    isRevertingCheckpoint,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    isSendBusy,
    sendQueuesBehindSetup,
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
    keepFullHistory,
    freshSessionAvailable,
    onForkLatest,
    resumeCompactionTokens,
    showPlanFollowUpPrompt,
    usageLimitsKey,
    usageLimitsOffered,
    openUsageLimits,
    clearUsageLimitsFor,
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    readPendingEnvironmentChange,
    pendingApprovals,
    respondingRequestIds,
    activePendingUserInput,
    onAdvanceActivePendingUserInput,
    onRespondToApproval: onRespondToApprovalStable,
    beginLocalDispatch,
    resetLocalDispatch,
    beginWorktreeSetup,
    captureDraftHeroComposerRect,
    setDockedDraftHeroThreadKey,
    setSetupQueueSendThreadKey,
    setOptimisticUserMessages,
    optimisticBlobPreviews,
    setFeedbackSubmissionsByThreadKey,
    setThreadError,
    setKeepFullHistory,
    anchorNewTurn,
    acknowledgeActiveThreadWoke,
    handleInteractionModeChange,
    onSideChat,
    sideChatDisabledReason,
    handleNewThreadInActiveProject,
    persistThreadSettingsForNextTurn,
    linkCheckoutPullRequest,
  } = input;
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const handleNewThread = useNewThreadHandler();
  const navigate = useNavigate();
  const clientSettingsHydrated = useClientSettingsHydrated();
  const planModeEnabled = useEnvironmentSettings(environmentId, selectPlanModeEnabled);
  const startThreadTurn = useOrchestrationCommand(startComposerTurn, {
    reportFailure: false,
  });
  const uploadThreadFeedback = useOrchestrationCommand(threadEnvironment.uploadFeedback, {
    reportFailure: false,
  });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const refreshLocalStatus = useAtomCommand(vcsEnvironment.refreshLocalStatusForPicker, {
    reportFailure: false,
  });
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const clearComposerDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const sendToMultipleModels = useMultipleModelSend({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    composerDraftTarget,
    composerRef,
    promptRef,
    runtimeMode,
    startFromOrigin,
    worktreeRepositories,
    resetLocalDispatch,
    setThreadError,
    beginLocalDispatch,
  });
  const submitPlanFollowUp = usePlanFollowUpSend({
    environmentId,
    routeThreadKey,
    activeThread,
    activeThreadBranch,
    activeProposedPlan,
    isServerThread,
    isSendBusy,
    composerRef,
    beginLocalDispatch,
    resetLocalDispatch,
    runtimeMode,
    localCheckoutBranchMismatch,
    setOptimisticUserMessages,
    setThreadError,
    anchorNewTurn,
    persistThreadSettingsForNextTurn,
  });
  const { sendInFlight: sendInFlightRef } = draftSendState(routeThreadKey);
  const composerSendGenerationRef = useRef(0);
  const environmentUnavailableSendToastSlotRef = useRef(0);
  // A send awaits uploads before it declines, so it reads the approvals pending by then.
  const pendingApprovalsRef = useRef(pendingApprovals);
  const respondingRequestIdsRef = useRef(respondingRequestIds);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- mirrors approvals into refs that an async send reads after awaiting uploads
  useLayoutEffect(() => {
    pendingApprovalsRef.current = pendingApprovals;
    respondingRequestIdsRef.current = respondingRequestIds;
  }, [pendingApprovals, respondingRequestIds]);

  const finishRecovery = (entryId: string) => {
    if (!usePromptStashStore.getState().settleSendRecovery(entryId, true).durable) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Recovery copy remains in the prompt stash")),
          description: m(
            msg(
              "Browser storage rejected removal of this send’s recovery copy. Delete it from the stash when storage is available.",
            ),
          ),
        }),
      );
    }
  };
  const refuseRecovery = (error: unknown) => {
    setDockedDraftHeroThreadKey((current) => (current === activeThreadKey ? null : current));
    sendInFlightRef.current = false;
    const description =
      error instanceof Error
        ? error.message
        : "Could not save send recovery. Your draft is unchanged.";
    setThreadError(activeThread!.id, description);
    toastManager.add(
      stackedThreadToast({ type: "error", title: m(msg("Message was not sent")), description }),
    );
    return null;
  };
  /** Admits a send that carries no stash entry, for sends out while file uploads are in flight. */
  const admitSendWithoutRecovery = (
    assertCurrent: () => void,
  ): { id: null; admit: () => boolean } => {
    const assertSendCurrent = () => {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
        throw new Error("This connection cannot change threads. Your draft is unchanged.");
      assertCurrent();
    };
    return {
      id: null,
      admit: () => {
        try {
          assertSendCurrent();
          return true;
        } catch (error) {
          refuseRecovery(error);
          return false;
        }
      },
    };
  };
  const reserveRecovery = async (
    contents: Parameters<typeof reserveComposerSendRecovery>[0]["contents"],
    assertCurrent: () => void,
  ) => {
    const id = `send:${newMessageId()}`;
    let reserved = false;
    const assertSendCurrent = () => {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
        throw new Error("This connection cannot change threads. Your draft is unchanged.");
      assertCurrent();
    };
    const refuse = (error: unknown) => {
      if (reserved) {
        usePromptStashStore.getState().settleSendRecovery(id, true);
        reserved = false;
      }
      return refuseRecovery(error);
    };
    try {
      await reserveComposerSendRecovery({
        id,
        environmentId,
        threadId: activeThread!.id,
        draftId,
        target: composerDraftTarget,
        contents,
        assertCurrent: assertSendCurrent,
      });
      reserved = true;
      return {
        id,
        admit: () => {
          try {
            assertSendCurrent();
            return true;
          } catch (error) {
            refuse(error);
            return false;
          }
        },
      };
    } catch (error) {
      return refuse(error);
    }
  };

  // After a wait the composer can show another draft: another thread's, a question's answer, or a
  // queued message opened for an edit. Then only the store takes the prompt.
  const writeToEditor = (
    prompt: string,
    cursorState?: { readonly cursor: number; readonly detectTrigger: boolean },
  ) => {
    const composer = composerRef.current;
    if (composer?.getAttachmentTargetKey() !== composerTargetKey(composerDraftTarget)) return false;
    promptRef.current = prompt;
    composer.resetCursorState({ prompt, ...cursorState });
    return true;
  };
  const recoverFailedSend = async (threadIdForSend: ThreadId, entryId: string) => {
    usePromptStashStore.getState().settleSendRecovery(entryId, false);
    const restore = async (recoveringSend = false) => {
      const restored = await restoreComposerSendRecovery({
        entryId,
        environmentId,
        target: composerDraftTarget,
        isCurrent: () => recoveringSend || !sendInFlightRef.current,
      });
      const cursor = collapseExpandedComposerCursor(restored.prompt, restored.prompt.length);
      if (
        currentRouteThreadKeyRef.current === routeThreadKey &&
        writeToEditor(restored.prompt, { cursor, detectTrigger: true })
      ) {
        composerImagesRef.current = restored.images;
        composerFilesRef.current = restored.files;
        composerTerminalContextsRef.current = restored.terminalContexts;
      }
      if (restored.expiredFiles.length)
        toastManager.add({
          type: "warning",
          title: m(msg("Attach expired files again")),
          description: restored.expiredFiles.join(", "),
        });
    };
    if (
      !composerDraftHasUserContent(
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
      )
    ) {
      await restore(true).catch(() => {});
    }
    const recoveryToastId = toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Message was not sent")),
        timeout: 0,
        description: m(
          msg(
            "Your prompt is saved in the prompt stash, including after a reload. Restore into the empty original composer; delete the recovery copy when you no longer need it.",
          ),
        ),
        actionProps: {
          children: m(msg("Restore prompt")),
          onClick: async () => {
            try {
              await restore();
              void navigate(
                draftId
                  ? { to: "/draft/$draftId", params: { draftId } }
                  : {
                      to: "/$environmentId/$threadId",
                      params: buildThreadRouteParams(
                        scopeThreadRef(environmentId, threadIdForSend),
                      ),
                    },
              );
              toastManager.close(recoveryToastId);
            } catch (error) {
              toastManager.update(recoveryToastId, {
                description:
                  error instanceof Error
                    ? error.message
                    : m(msg("The recovery prompt remains in the stash.")),
              });
            }
          },
        },
      }),
    );
  };

  const onSend = async (
    e?: { preventDefault: () => void },
    dispatchMode: ComposerDispatchMode = "auto",
    submissionIntent: ComposerSubmissionIntent = "foreground",
    directAnnotation?: {
      annotation: PreviewAnnotationPayload;
      image: ComposerImageAttachment | null;
    },
    detachedOverride?: {
      readonly prompt: string;
      readonly sendContext: ReturnType<NonNullable<ComposerHandleRef["current"]>["getSendContext"]>;
    },
  ) => {
    e?.preventDefault();
    // What the user pressed send on; uploads below can take a while, and a redirect must not
    // decline approvals for a draft that changed meanwhile.
    let promptAtSend = detachedOverride ? detachedOverride.prompt : promptRef.current;
    const isCurrentRouteThread = () => currentRouteThreadKeyRef.current === routeThreadKey;
    const fork =
      !queuedRunEdit.isEditing &&
      !activePendingUserInput &&
      pendingApprovals.length === 0 &&
      isForkComposerCommand(promptAtSend);
    if (
      (fork ||
        (usageLimitsOffered && usageLimitsKey !== null && isUsageLimitsCommand(promptAtSend))) &&
      !directAnnotation &&
      !draftHasNonPromptContent(composerDraftTarget) &&
      countPreparingComposerImages(composerTargetKey(composerDraftTarget)) === 0
    ) {
      const clearCommand = () => {
        if (
          fork &&
          (promptRef.current !== promptAtSend ||
            draftHasNonPromptContent(composerDraftTarget) ||
            countPreparingComposerImages(composerTargetKey(composerDraftTarget)) > 0)
        )
          return false;
        setComposerDraftPrompt(composerDraftTarget, "");
        if (isCurrentRouteThread()) {
          promptRef.current = "";
          composerRef.current?.resetCursorState();
        }
        return true;
      };
      if (!fork) {
        if (openUsageLimits()) clearCommand();
        return;
      }
      if (!isCurrentRouteThread() || !onForkLatest) {
        toastManager.add({ type: "info", title: m(FORK_UNAVAILABLE) });
        return;
      }
      await onForkLatest(clearCommand);
      return;
    }

    // Read before any wait; the composer on screen may belong to another thread after it.
    let sendCtx = detachedOverride
      ? detachedOverride.sendContext
      : composerRef.current?.getSendContext();
    // `/side` beats an open question and a plan follow-up, which would send the text to main.
    const sideChatCommand =
      sendCtx && !directAnnotation && !queuedRunEdit.isEditing
        ? parseSideChatCommand(promptAtSend)
        : null;
    const answeringQuestion =
      Boolean(activePendingUserInput) && sendCtx?.answeringPendingUserInput !== false;
    const startsSideChat =
      onSideChat !== undefined && sideChatCommand !== null && sideChatDisabledReason === null;
    // An answer responds to the open request rather than starting a turn, so the new-message
    // guards below (loading, busy, provider) must not swallow it.
    if (answeringQuestion && !startsSideChat && !directAnnotation) {
      if (readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) && activeThread) {
        onAdvanceActivePendingUserInput();
      }
      return;
    }

    const notifyDirectAnnotationAttached = () => {
      if (!directAnnotation) return;
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: m(msg("Annotation attached to draft")),
          description: m(
            msg("Sending is unavailable right now. Finish the current action, then send."),
          ),
        }),
      );
    };
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      !activeThread ||
      // Saving a queued edit is fine; steering or restarting with it starts a turn.
      (input.workspaceMissing &&
        (!queuedRunEdit.isEditing || dispatchMode === "steer" || dispatchMode === "restart")) ||
      isRevertingCheckpoint ||
      !clientSettingsHydrated ||
      threadDetailLoading ||
      readPendingEnvironmentChange() !== null ||
      feedbackUploadsInFlightRef.current.has(routeThreadKey)
    ) {
      notifyDirectAnnotationAttached();
      return;
    }
    if ((isSendBusy && !sendQueuesBehindSetup) || sendInFlightRef.current) {
      if (directAnnotation) {
        notifyDirectAnnotationAttached();
      } else if (
        promptAtSend.trim().length > 0 ||
        draftHasNonPromptContent(composerDraftTarget) ||
        countPreparingComposerImages(composerTargetKey(composerDraftTarget)) > 0
      ) {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: m(msg("Still sending your previous message.")),
            description: m(msg("Send again once it goes through or fails.")),
          }),
        );
      }
      return;
    }
    if (needsLoadBalancing) {
      const draft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      toastManager.add({
        type: "warning",
        ...loadBalancingSendWarning(
          {
            pending: loadBalancing.pending,
            threadContexts: draft ? referencedThreadContexts(draft) : [],
            candidateEnvironmentIds: logicalProjectEnvironments.map(
              (candidate) => candidate.environmentId,
            ),
            draftEnvironmentId: environmentId,
            linkedEnvironments,
          },
          m,
        ),
      });
      return;
    }
    if (activeEnvironmentUnavailable) {
      const toastSlot = environmentUnavailableSendToastSlotRef.current;
      environmentUnavailableSendToastSlotRef.current =
        (toastSlot + 1) % ENVIRONMENT_UNAVAILABLE_SEND_TOAST_TRAIL_SIZE;
      toastManager.add({
        ...stackedThreadToast({
          type: "warning",
          title: m(msg("Not connected: message not sent")),
          description: m(msg("Reconnecting to the environment. Try again once it is connected.")),
        }),
        id: `chat-send-environment-unavailable:${toastSlot}`,
      });
      return;
    }
    // Where side chats are unavailable, `/side` text can still be a literal answer.
    if (sideChatDisabledReason !== null && sideChatCommand && !answeringQuestion) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Side chat not started")),
          description: sideChatDisabledReason,
        }),
      );
      return;
    }
    const heldForImages = directAnnotation ? null : holdComposerSend(composerDraftTarget);
    if (heldForImages) {
      if ((await heldForImages).status === "cancelled") return;
      const draftAfterHold = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      if (!draftAfterHold) return;
      // A dictation sent after leaving the thread carries its transcript outside the draft.
      promptAtSend = detachedOverride ? detachedOverride.prompt : draftAfterHold.prompt;
      if (sendCtx) {
        sendCtx = {
          ...sendCtx,
          prompt: promptAtSend,
          images: draftAfterHold.images,
          files: draftAfterHold.files,
          terminalContexts: draftAfterHold.terminalContexts,
          previewAnnotations: draftAfterHold.previewAnnotations,
          reviewComments: draftAfterHold.reviewComments,
          threadContexts: draftAfterHold.threadContexts,
          environmentContexts: draftAfterHold.environmentContexts,
        };
      }
    }
    // A held send outlives the composer, which may show a queued edit by now; its draft is checked.
    const inputStillCurrent = () =>
      heldForImages !== null || (isCurrentRouteThread() && promptRef.current === promptAtSend);
    const startDraftAttachmentUploads = (
      attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>,
    ) => {
      for (const attachment of attachments) {
        const upload =
          readAttachmentUpload(attachment.id)?.status === "failed"
            ? retryAttachmentUpload
            : startAttachmentUpload;
        upload({ environmentId, image: attachment, draftTarget: composerDraftTarget });
      }
    };
    const warnStrandedThreadContext = (
      text: string,
      records: ReadonlyArray<ThreadContextRecord>,
    ) => {
      const strandedThread = threadContextsOutsideEnvironment({
        text,
        records,
        environmentId,
        linkedEnvironments,
      })[0];
      if (!strandedThread) return false;
      const owner =
        readEnvironmentPresentation(strandedThread.environmentId)?.entry.target.label ?? null;
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Attached thread is on another machine")),
          description:
            owner === null
              ? m(
                  msg`This machine's agent can't read "${{ title: strandedThread.title }}". Remove it, or switch back to its machine to send.`,
                )
              : m(
                  msg`This machine's agent can't read "${{ title: strandedThread.title }}". Remove it, or switch back to ${{ owner }} to send.`,
                ),
        }),
      );
      return true;
    };
    if (onSideChat && sendCtx && sideChatCommand && sideChatDisabledReason === null) {
      const replyTo =
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.replyTo ?? null;
      const prompt = withReplyReference(sideChatCommand.prompt, replyTo);
      const { sendableTerminalContexts, hasSendableContent } = deriveComposerSendState({
        prompt,
        imageCount: sendCtx.images.length + sendCtx.files.length,
        terminalContexts: sendCtx.terminalContexts,
        elementContextCount:
          (replyTo === null ? 0 : 1) +
          sendCtx.previewAnnotations.length +
          sendCtx.reviewComments.length +
          sendCtx.threadContexts.length +
          sendCtx.environmentContexts.length,
      });
      // An answer's text and attachments live in the question's draft, apart from this one.
      if (
        sendCtx.answeringPendingUserInput &&
        (replyTo !== null ||
          sendCtx.images.length > 0 ||
          sendCtx.files.length > 0 ||
          sendableTerminalContexts.length > 0 ||
          sendCtx.previewAnnotations.length > 0 ||
          sendCtx.reviewComments.length > 0 ||
          sendCtx.threadContexts.length > 0 ||
          sendCtx.environmentContexts.length > 0)
      ) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Side chat not started")),
            description: m(msg("Remove the attachments and context, then send it again.")),
          }),
        );
        return;
      }
      if (warnStrandedThreadContext(prompt, sendCtx.threadContexts)) return;
      const snapshot = snapshotComposerSend({
        ...sendCtx,
        prompt,
        sendableTerminalContexts,
        replyTo,
      });
      const capabilities = liveAttachmentCapabilities(environmentId, snapshot.files, m);
      if (capabilities.fileBlockReason !== null) {
        setThreadError(activeThread.id, capabilities.fileBlockReason);
        return;
      }
      const sendsDraft = hasSendableContent && !sendCtx.answeringPendingUserInput;
      sendInFlightRef.current = true;
      if (capabilities.supportsAttachmentUploads) startDraftAttachmentUploads(snapshot.attachments);
      const wasFollowUpDraft = sendsDraft && isFollowUpDraft(composerDraftTarget);
      // Cleared at send, like a regular message, so nothing in it can change or vanish mid-start.
      if (sendsDraft) {
        clearComposerDraftContent(composerDraftTarget);
        writeToEditor("");
      }
      const started = await settlePromise(async () => {
        if (!hasSendableContent) return onSideChat(undefined);
        const attachments = await prepareTurnAttachments({
          environmentId,
          attachments: snapshot.attachments,
          usesAttachmentUploads: capabilities.supportsAttachmentUploads,
          draftTarget: composerDraftTarget,
        });
        // `onSideChat` forks the thread on screen, which may have changed during the upload.
        if (currentRouteThreadKeyRef.current !== routeThreadKey) return false;
        const attachmentIds = boundAttachmentIds(attachments, snapshot.attachments);
        return onSideChat({
          attachments,
          // In-place image edits retain the draft id but change the cached byte fingerprint.
          draftAttachments: snapshot.attachments.map((attachment) =>
            attachment.type === "image" ? { id: composerImageDedupKey(attachment) } : attachment,
          ),
          ...withMessageContext({
            text: snapshot.messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
            context: buildMessageContext({
              ...snapshot,
              attachments: snapshot.attachments.map((attachment, index) => ({
                attachment,
                attachmentId: attachmentIds[index]!,
              })),
            }),
          }),
          titleSeed: deriveComposerSendTitle(snapshot, m),
        });
      }).finally(() => {
        sendInFlightRef.current = false;
      });
      const startedOk = started._tag === "Success" && started.value;
      if (started._tag === "Failure") {
        const error = squashAtomCommandFailure(started);
        setThreadError(
          activeThread.id,
          error instanceof Error ? error.message : m(msg("Could not start a side chat.")),
        );
      }
      if (sendsDraft) {
        if (startedOk && capabilities.supportsAttachmentUploads) {
          releaseDraftAttachments(snapshot.attachments);
        }
        // A restore clones the images first, so the sent previews can go either way.
        if (!startedOk) {
          const hadNewDraft = composerDraftHasUserContent(
            useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
          );
          restoreComposerDraft(composerDraftTarget, { ...snapshot, draftText: promptAtSend });
          if (wasFollowUpDraft && !hadNewDraft) markFollowUpDraft(composerDraftTarget);
        }
        for (const image of snapshot.images) {
          if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
        }
        if (!startedOk) {
          writeToEditor(
            useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ??
              promptAtSend,
          );
        }
        return;
      }
      // Answering a question, the composer shows the answer, which lives apart from this draft.
      if (startedOk && currentRouteThreadKeyRef.current === routeThreadKey) {
        if (!sendCtx.answeringPendingUserInput && promptRef.current === promptAtSend) {
          setComposerDraftPrompt(composerDraftTarget, "");
          promptRef.current = "";
        }
        composerRef.current?.resetCursorState();
      }
      return;
    }
    if (answeringQuestion) {
      if (directAnnotation) {
        notifyDirectAnnotationAttached();
        return;
      }
      onAdvanceActivePendingUserInput();
      return;
    }
    if (!sendCtx?.providerAvailable) {
      notifyDirectAnnotationAttached();
      return;
    }
    try {
      assertFanoutRecoveryAdmission({
        environmentId,
        target: composerDraftTarget,
        prompt: promptRef.current,
        retry: useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.fanoutRetry,
      });
    } catch (error) {
      setThreadError(
        activeThread.id,
        error instanceof Error ? error.message : m(msg("Review fanout recovery before sending.")),
      );
      return;
    }
    const multipleModelSelections = sendCtx.multipleModelSelections;
    try {
      assertFanoutRetry({
        retry: useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.fanoutRetry,
        selections: multipleModelSelections,
        projectId: activeProject?.id,
        branch: activeThreadBranch,
        runtimeMode,
        startFromOrigin,
      });
      if (multipleModelSelections !== null) validateFanoutSelections(multipleModelSelections);
    } catch (error) {
      setThreadError(
        activeThread.id,
        error instanceof Error ? error.message : m(msg("Could not restore fanout model choices.")),
      );
      return;
    }
    const approvalFeedbackTarget = pendingApprovalsRef.current.find(
      (approval) =>
        approval.supportsFeedback && approval.requestId === sendCtx.shownPendingApprovalIds[0],
    );
    const multipleModelBlock =
      multipleModelSelections === null
        ? null
        : multipleModelSendBlock({
            selectionCount: multipleModelSelections.length,
            serverSupportsWorktreeBootstrap:
              readEnvironmentPresentation(activeThread.environmentId)?.serverConfig?.environment
                .capabilities.requiredWorktreeBootstrap === true,
            isLocalDraftThread,
            isGitRepo,
            branch: activeThreadBranch,
          });
    if (multipleModelBlock === "server-outdated") {
      setThreadError(
        activeThread.id,
        m(msg("Update this server before starting multiple models.")),
      );
      return;
    }
    if (multipleModelBlock === "needs-new-git-thread") {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Choose models and a base branch")),
          description: m(
            msg("Multiple models need a new thread in a Git project. Each gets its own worktree."),
          ),
        }),
      );
      return;
    }
    const {
      images: sendContextImages,
      files: composerFiles,
      terminalContexts: composerTerminalContexts,
      previewAnnotations: sendContextPreviewAnnotations,
      reviewComments: composerReviewComments,
      threadContexts: composerThreadContexts,
      environmentContexts: composerEnvironmentContexts,
      contextDraft: composerContextDraft,
      selectedProvider: ctxSelectedProvider,
      selectedModel: ctxSelectedModel,
      selectedProviderModels: ctxSelectedProviderModels,
      selectedPromptEffort: ctxSelectedPromptEffort,
      selectedModelSelection: ctxSelectedModelSelection,
      interactionMode: sendInteractionMode,
      interactionModeEnabled: sendInteractionModeEnabled,
    } = sendCtx;
    const { images: composerImages, previewAnnotations: composerPreviewAnnotations } =
      mergeDirectPreviewAnnotation({
        images: sendContextImages,
        fileCount: composerFiles.length,
        previewAnnotations: sendContextPreviewAnnotations,
        direct: directAnnotation,
      });
    // A direct "send annotation" writes the draft and sends in the same tick; the reference
    // must be in the text now, not after the next render.
    const draftPrompt = directAnnotation
      ? ensureInlineContextReferences(promptAtSend, [
          previewAnnotationContextReference(directAnnotation.annotation),
        ])
      : promptAtSend;
    const replyTo =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.replyTo ?? null;
    const promptForSend = withReplyReference(draftPrompt, replyTo);
    if (warnStrandedThreadContext(promptForSend, composerThreadContexts)) return;
    if (queuedRunEdit.isEditing) {
      // A queued message stays in its thread, so saving `/side` would send it to main.
      if (!directAnnotation && parseSideChatCommand(promptAtSend)) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Queued message not updated")),
            description: m(
              msg("A queued message can't move to a side chat. Remove /side or /btw to save it."),
            ),
          }),
        );
        return;
      }
      // Edit mode repurposes the composer: sending saves the queued message
      // in place instead of dispatching a new turn.
      await queuedRunEdit.saveEdit(
        {
          modelSelection: ctxSelectedModelSelection,
          prompt: promptForSend,
          images: composerImages,
          files: composerFiles,
          terminalContexts: composerTerminalContexts,
          reviewComments: composerReviewComments,
          previewAnnotations: composerPreviewAnnotations,
          threadContexts: composerThreadContexts,
          environmentContexts: composerEnvironmentContexts,
          contextDraft: composerContextDraft,
        },
        setThreadError,
        { dispatchMode, submissionIntent },
      );
      return;
    }
    const {
      trimmedPrompt: trimmed,
      sendableTerminalContexts: sendableComposerTerminalContexts,
      expiredTerminalContextCount,
      hasSendableContent,
    } = deriveComposerSendState({
      prompt: promptForSend,
      imageCount: composerImages.length + composerFiles.length,
      terminalContexts: composerTerminalContexts,
      elementContextCount:
        composerPreviewAnnotations.length +
        composerReviewComments.length +
        composerThreadContexts.length +
        composerEnvironmentContexts.length,
    });
    const feedbackCommand =
      ctxSelectedProvider === "codex" &&
      composerImages.length === 0 &&
      composerFiles.length === 0 &&
      sendableComposerTerminalContexts.length === 0 &&
      composerPreviewAnnotations.length === 0 &&
      composerReviewComments.length === 0 &&
      composerThreadContexts.length === 0 &&
      composerEnvironmentContexts.length === 0 &&
      !(composerContextDraft?.selectors.length || composerContextDraft?.records.length)
        ? parseCodexFeedbackCommand(trimmed)
        : null;
    if (feedbackCommand && multipleModelSelections === null) {
      if (!isServerThread || activeThread.activeProviderThreadId === null) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Start a Codex thread first")),
            description: m(msg("Send a message before you submit feedback.")),
          }),
        );
        return;
      }
      feedbackUploadsInFlightRef.current.add(routeThreadKey);
      await submitCodexFeedback(
        {
          submission: {
            id: newMessageId(),
            command: trimmed,
            createdAt: new Date().toISOString(),
          },
          clearDraft: () => {
            const wasFollowUpDraft = isFollowUpDraft(composerDraftTarget);
            clearComposerDraftContent(composerDraftTarget);
            // The reply waits in the bar for the next message.
            if (replyTo) useComposerDraftStore.getState().setReplyTo(composerDraftTarget, replyTo);
            if (wasFollowUpDraft) markFollowUpDraft(composerDraftTarget);
            writeToEditor("");
          },
          onUpdate: (submission) => {
            setFeedbackSubmissionsByThreadKey((current) => {
              const existing = current[routeThreadKey] ?? [];
              const found = existing.some((entry) => entry.id === submission.id);
              return {
                ...current,
                [routeThreadKey]: found
                  ? existing.map((entry) => (entry.id === submission.id ? submission : entry))
                  : [...existing, submission],
              };
            });
          },
          upload: () =>
            uploadThreadFeedback({
              environmentId: activeThread.environmentId,
              input: { threadId: activeThread.id, ...feedbackCommand },
            }),
        },
        m,
      ).finally(() => {
        feedbackUploadsInFlightRef.current.delete(routeThreadKey);
      });

      return;
    }
    const composerHoldsOnlyText =
      composerImages.length === 0 &&
      composerFiles.length === 0 &&
      sendableComposerTerminalContexts.length === 0 &&
      composerPreviewAnnotations.length === 0 &&
      composerReviewComments.length === 0 &&
      composerThreadContexts.length === 0 &&
      composerEnvironmentContexts.length === 0 &&
      replyTo === null;
    if (freshSessionAvailable && composerHoldsOnlyText && isClearComposerCommand(trimmed)) {
      armFreshSession(routeThreadKey);
      clearComposerDraftContent(composerDraftTarget);
      writeToEditor("");
      return;
    }
    // Read once: an arm made while this send is in flight belongs to the next message.
    const freshArm = freshSessionAvailable ? readFreshSessionArm(routeThreadKey) : undefined;
    if (
      !directAnnotation &&
      freshArm === undefined &&
      sendInteractionModeEnabled &&
      showPlanFollowUpPrompt &&
      activeProposedPlan &&
      composerImages.length === 0 &&
      composerFiles.length === 0
    ) {
      const followUp = resolvePlanFollowUpSubmission({
        draftText: promptForSend,
        planMarkdown: activeProposedPlan.planMarkdown,
      });
      const outgoingFollowUpText = formatOutgoingPrompt({
        provider: ctxSelectedProvider,
        model: ctxSelectedModel,
        models: ctxSelectedProviderModels,
        effort: ctxSelectedPromptEffort,
        text: followUp.text.trim(),
      });
      if (composerRef.current?.validateProviderInput(outgoingFollowUpText) === false) {
        return;
      }
      const followUpDraftCurrent = composerDraftSendGuard(composerDraftTarget);
      let followUpContext: Awaited<ReturnType<typeof prepareComposerSendContext>>;
      sendInFlightRef.current = true;
      try {
        followUpContext = await prepareComposerSendContext({
          environmentId,
          text: followUp.text,
          contextDraft: composerContextDraft,
          context: buildMessageContext({
            terminalContexts: sendableComposerTerminalContexts,
            reviewComments: composerReviewComments,
            previewAnnotations: composerPreviewAnnotations,
            threadContexts: composerThreadContexts,
            environmentContexts: composerEnvironmentContexts,
          }),
          isCurrentDraft: () =>
            followUpDraftCurrent() && currentRouteThreadKeyRef.current === routeThreadKey,
        });
        followUpContext.assertCurrent();
      } catch (error) {
        sendInFlightRef.current = false;
        setThreadError(
          activeThread.id,
          error instanceof Error ? error.message : m(msg("Could not capture Spaces context.")),
        );
        return;
      }
      const recovery = await reserveRecovery(
        {
          prompt: promptForSend,
          images: composerImages,
          files: composerFiles,
          terminalContexts: composerTerminalContexts,
          reviewComments: composerReviewComments,
          previewAnnotations: composerPreviewAnnotations,
          threadContexts: composerThreadContexts,
          replyTo,
          contextDraft: composerContextDraft,
        },
        () => {
          followUpContext.assertCurrent();
          if (
            !followUpDraftCurrent() ||
            currentRouteThreadKeyRef.current !== routeThreadKey ||
            promptRef.current !== promptAtSend
          )
            throw new Error(
              "The draft changed before sending. Send again to include your latest draft.",
            );
        },
      );
      if (!recovery?.admit()) return;
      const recoveryId = recovery.id;
      promptRef.current = "";
      clearComposerDraftContent(composerDraftTarget);
      composerRef.current?.resetCursorState();
      sendInFlightRef.current = false;
      const followUpSent = await submitPlanFollowUp({
        text: followUp.text,
        context: followUpContext.context,
        assertContextCurrent: followUpContext.assertCurrent,
        interactionMode: followUp.interactionMode,
      });
      sendInFlightRef.current = false;
      if (!followUpSent) {
        sendInFlightRef.current = true;
        await recoverFailedSend(activeThread.id, recoveryId);
        sendInFlightRef.current = false;
      } else {
        finishRecovery(recoveryId);
        if (
          submissionIntent === "background" &&
          currentRouteThreadKeyRef.current === routeThreadKey
        )
          handleNewThreadInActiveProject();
      }
      return;
    }
    const standaloneSlashCommand =
      sendInteractionModeEnabled &&
      composerHoldsOnlyText &&
      !(composerContextDraft?.selectors.length || composerContextDraft?.records.length)
        ? parseStandaloneComposerSlashCommand(trimmed)
        : null;
    if (standaloneSlashCommand && multipleModelSelections === null) {
      handleInteractionModeChange(standaloneSlashCommand);
      promptRef.current = "";
      clearComposerDraftContent(composerDraftTarget);
      composerRef.current?.resetCursorState();
      return;
    }
    if (!hasSendableContent) {
      if (expiredTerminalContextCount > 0) {
        const toastCopy = buildExpiredTerminalContextToastCopy(
          expiredTerminalContextCount,
          "empty",
          m,
        );
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: toastCopy.title,
            description: toastCopy.description,
          }),
        );
      }
      return;
    }
    if (!activeProject) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Choose a project first")),
          description: m(msg("This draft no longer points to an available project.")),
        }),
      );
      return;
    }
    const threadIdForSend = activeThread.id;
    const sendSnapshot = snapshotComposerSend({
      prompt: promptForSend,
      images: composerImages,
      files: composerFiles,
      terminalContexts: composerTerminalContexts,
      sendableTerminalContexts: sendableComposerTerminalContexts,
      previewAnnotations: composerPreviewAnnotations,
      reviewComments: composerReviewComments,
      threadContexts: composerThreadContexts,
      environmentContexts: composerEnvironmentContexts,
      contextDraft: composerContextDraft,
      replyTo,
    });
    const {
      files: composerFilesSnapshot,
      attachments: composerAttachmentsSnapshot,
      terminalContexts: composerTerminalContextsSnapshot,
      previewAnnotations: composerPreviewAnnotationsSnapshot,
      reviewComments: composerReviewCommentsSnapshot,
      threadContexts: composerThreadContextsSnapshot,
      environmentContexts: composerEnvironmentContextsSnapshot,
      messageText: messageTextForSend,
    } = sendSnapshot;
    let projectIsGitRepo = knownIsGitRepo;
    if (
      knownIsGitRepo === undefined &&
      readEnvironmentPresentation(environmentId)?.serverConfig?.environment.capabilities
        .worktreeLaunchWithoutBaseRef !== true &&
      sendEnvMode === "worktree" &&
      !activeThreadBranch &&
      !activeThread.worktreePath &&
      !activeProjectIsScratch
    ) {
      // Older environments require a base ref in every worktree launch.
      projectIsGitRepo = true;
      const draftBeforeStatus = useComposerDraftStore
        .getState()
        .getComposerDraft(composerDraftTarget);
      sendInFlightRef.current = true;
      const status = await refreshLocalStatus({
        environmentId,
        input: { cwd: activeProject.workspaceRoot, omitResult: false },
      }).finally(() => {
        sendInFlightRef.current = false;
      });
      if (status._tag === "Success" && !("omitted" in status.value) && !status.value.isRepo) {
        projectIsGitRepo = false;
      }
      if (
        composerDraftContentChanged(
          draftBeforeStatus,
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
        )
      ) {
        setThreadError(
          threadIdForSend,
          m(msg("Draft changed while preparing this message. Review it and send again.")),
        );
        return;
      }
    }
    const plainProjectBaseBranch = readWorktreeBaseBranch(activeProject);
    const {
      missingWorktreeBaseBranch,
      baseBranchForWorktree,
      compactBeforeSend,
      turnDispatchMode,
      shouldQueueBehindActiveRun,
    } = planComposerTurn({
      messageText: messageTextForSend,
      sendQueuesBehindSetup,
      isServerThread,
      activeMessageCount,
      sendEnvMode,
      worktreePath: activeThread.worktreePath,
      activeThreadBranch,
      projectIsGitRepo,
      plainProjectBaseBranch,
      isScratchProject: activeProjectIsScratch,
      resumeCompactionTokens,
      keepFullHistory,
      phase,
      dispatchMode,
      freshContext: freshArm !== undefined,
    });
    if (missingWorktreeBaseBranch) {
      setThreadError(
        threadIdForSend,
        m(msg("Select a base branch before sending in New worktree mode.")),
      );
      return;
    }
    const prepareWorktree = baseBranchForWorktree !== null;
    // A project may set its worktrees up with its own commands, which run only once a person
    // has approved their text. Asking takes as long as the user does, so the draft is compared
    // across it like any other wait before a send.
    if (prepareWorktree || multipleModelSelections !== null) {
      const draftBeforeApproval = useComposerDraftStore
        .getState()
        .getComposerDraft(composerDraftTarget);
      sendInFlightRef.current = true;
      // The commands are read as they are now, which takes a round trip, so the send shows as sending.
      const showsWait = isCurrentRouteThread();
      if (showsWait) {
        beginLocalDispatch({
          preparingWorktree: true,
          submissionIntent:
            submissionIntent === "background" && !isLocalDraftThread
              ? "foreground"
              : submissionIntent,
        });
      }
      const layoutApproval = await ensureWorktreeLayoutApproved({
        environmentId,
        projectId: activeProject.id,
        projectTitle: activeProject.title,
      }).finally(() => {
        sendInFlightRef.current = false;
        if (showsWait && isCurrentRouteThread()) resetLocalDispatch();
      });
      if (layoutApproval.status === "cancelled") return;
      if (layoutApproval.status === "blocked") {
        setThreadError(threadIdForSend, layoutApproval.message);
        return;
      }
      if (
        composerDraftContentChanged(
          draftBeforeApproval,
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
        )
      ) {
        setThreadError(
          threadIdForSend,
          m(msg("Draft changed while preparing this message. Review it and send again.")),
        );
        return;
      }
    }
    // Records bind attachments by the id each side knows: the local id for the optimistic
    // row, the upload id (or local id on the data-URL path) on the wire; the server
    // rebinds them to the persisted id.
    let capturedExtras: OrchestrationMessageContext["records"] = [];
    const buildOutgoingMessageContext = (attachmentIds: ReadonlyArray<string>) => {
      const regular = buildMessageContext({
        terminalContexts: composerTerminalContextsSnapshot,
        reviewComments: composerReviewCommentsSnapshot,
        previewAnnotations: composerPreviewAnnotationsSnapshot,
        threadContexts: composerThreadContextsSnapshot,
        environmentContexts: composerEnvironmentContextsSnapshot,
        replyTo,
        attachments: composerAttachmentsSnapshot.map((attachment, index) => ({
          attachment,
          attachmentId: attachmentIds[index] ?? attachment.id,
        })),
      });
      return capturedExtras.length
        ? {
            ...regular,
            version: 1 as const,
            records: [...(regular?.records ?? []), ...capturedExtras],
          }
        : regular;
    };
    let outgoingMessageContext = buildOutgoingMessageContext(
      composerAttachmentsSnapshot.map((attachment) => attachment.id),
    );
    const messageIdForSend = newMessageId();
    const messageCreatedAt = new Date().toISOString();
    const outgoingMessageText = formatOutgoingPrompt({
      provider: ctxSelectedProvider,
      model: ctxSelectedModel,
      models: ctxSelectedProviderModels,
      effort: ctxSelectedPromptEffort,
      text: messageTextForSend || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
    });
    if (
      isCurrentRouteThread() &&
      composerRef.current?.validateProviderInput(outgoingMessageText) === false
    ) {
      return;
    }

    const readLiveAttachmentCapabilities = () =>
      liveAttachmentCapabilities(environmentId, composerFilesSnapshot, m);

    const multipleTargets: MultipleModelTarget[] = [];
    for (const resolved of resolveMultipleModelTargets(
      {
        selections: multipleModelSelections ?? [],
        providerInstanceEntries,
        messageText: messageTextForSend,
        planModeEnabled,
        interactionMode: sendInteractionMode,
      },
      m,
    )) {
      if ("error" in resolved) {
        setThreadError(threadIdForSend, resolved.error);
        return;
      }
      if (
        isCurrentRouteThread() &&
        composerRef.current?.validateProviderInput(resolved.text) === false
      )
        return;
      multipleTargets.push(resolved);
    }

    const draftBeforePreparation = useComposerDraftStore
      .getState()
      .getComposerDraft(composerDraftTarget);
    const draftChangedDuringPreparation = () => {
      if (isCurrentRouteThread() && composerRef.current?.hasPendingAttachments() === true)
        return true;
      const draft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      return composerDraftContentChanged(draftBeforePreparation, draft);
    };
    sendInFlightRef.current = true;
    const sendGeneration = ++composerSendGenerationRef.current;
    const contentStillCurrent = composerDraftSendGuard(composerDraftTarget);
    const fanoutSelectionAtom = draftFanoutSelectionsAtom(routeThreadKey);
    const fanoutSelectionAtSend = appAtomRegistry.get(fanoutSelectionAtom);
    const draftStillCurrent = () =>
      contentStillCurrent() &&
      (multipleModelSelections === null ||
        appAtomRegistry.get(fanoutSelectionAtom) === fanoutSelectionAtSend);
    let preparedContext: Awaited<ReturnType<typeof prepareComposerSendContext>>;
    try {
      preparedContext = await prepareComposerSendContext({
        environmentId,
        text: messageTextForSend,
        context: outgoingMessageContext,
        contextDraft: sendSnapshot.contextDraft,
        isCurrentDraft: () => draftStillCurrent() && inputStillCurrent(),
      });
      const regularIds = new Set(outgoingMessageContext?.records.map((record) => record.contextId));
      capturedExtras =
        preparedContext.context?.records.filter((record) => !regularIds.has(record.contextId)) ??
        [];
      outgoingMessageContext = buildOutgoingMessageContext(
        composerAttachmentsSnapshot.map((attachment) => attachment.id),
      );
    } catch (error) {
      sendInFlightRef.current = false;
      setThreadError(
        threadIdForSend,
        error instanceof Error ? error.message : m(msg("Could not prepare message context.")),
      );
      return;
    }

    const attachmentCapabilitiesBeforeUpload = readLiveAttachmentCapabilities();
    if (attachmentCapabilitiesBeforeUpload.fileBlockReason !== null) {
      sendInFlightRef.current = false;
      setThreadError(threadIdForSend, attachmentCapabilitiesBeforeUpload.fileBlockReason);
      return;
    }
    const turnUsesAttachmentUploads =
      composerFilesSnapshot.length > 0
        ? attachmentCapabilitiesBeforeUpload.supportsAttachmentUploads
        : (readEnvironmentPresentation(environmentId)?.serverConfig ?? null) !== null;
    // Uploads finish after the message shows as sending; the turn starts once they land.
    if (turnUsesAttachmentUploads) startDraftAttachmentUploads(composerAttachmentsSnapshot);

    if (
      isCurrentRouteThread() &&
      multipleModelSelections === null &&
      shouldDockDraftHeroForSubmission({ isDraftHeroState, activeThreadKey, submissionIntent }) &&
      activeThreadKey
    ) {
      const docking = runMobileComposerTransition(
        () => {
          captureDraftHeroComposerRect();
          setDockedDraftHeroThreadKey(activeThreadKey);
        },
        {
          active: panelAnimationsActive,
          durationMs: panelAnimationDurationMs,
        },
      );
      // Awaiting only a real transition keeps an inline dock in the same render as the send.
      if (docking) await docking;
    }

    const attachmentCapabilitiesBeforeDispatch = readLiveAttachmentCapabilities();
    if (draftChangedDuringPreparation()) {
      sendInFlightRef.current = false;
      setThreadError(
        threadIdForSend,
        m(msg("Draft changed while preparing this message. Review it and send again.")),
      );
      setDockedDraftHeroThreadKey((currentThreadKey) =>
        currentThreadKey === activeThreadKey ? null : currentThreadKey,
      );
      return;
    }
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      attachmentCapabilitiesBeforeDispatch.fileBlockReason !== null
    ) {
      sendInFlightRef.current = false;
      setThreadError(
        threadIdForSend,
        attachmentCapabilitiesBeforeDispatch.fileBlockReason ??
          m(msg("This connection cannot change threads.")),
      );
      setDockedDraftHeroThreadKey((currentThreadKey) =>
        currentThreadKey === activeThreadKey ? null : currentThreadKey,
      );
      return;
    }
    // Declining is irreversible, so a redirect waits for its uploads instead of failing after.
    if (
      turnUsesAttachmentUploads &&
      composerAttachmentsSnapshot.length > 0 &&
      (sendCtx?.shownPendingApprovalIds.length ?? 0) > 0
    ) {
      await refreshExpiredAttachmentUploads({
        environmentId,
        images: composerAttachmentsSnapshot,
        draftTarget: composerDraftTarget,
      });
      if (draftChangedDuringPreparation()) {
        sendInFlightRef.current = false;
        setThreadError(
          threadIdForSend,
          m(msg("Draft changed while preparing this message. Review it and send again.")),
        );
        setDockedDraftHeroThreadKey((currentThreadKey) =>
          currentThreadKey === activeThreadKey ? null : currentThreadKey,
        );
        return;
      }
      const uploadBlockReason =
        readLiveAttachmentCapabilities().fileBlockReason ??
        (getUploadedAttachments({ environmentId, images: composerAttachmentsSnapshot }) === null
          ? m(msg("Retry or remove failed uploads before sending."))
          : null);
      if (uploadBlockReason !== null) {
        sendInFlightRef.current = false;
        setThreadError(threadIdForSend, uploadBlockReason);
        setDockedDraftHeroThreadKey((currentThreadKey) =>
          currentThreadKey === activeThreadKey ? null : currentThreadKey,
        );
        return;
      }
    }
    try {
      preparedContext.assertCurrent();
      if (sendSnapshot.contextDraft)
        assertSendDraftCurrent(draftStillCurrent() && inputStillCurrent());
    } catch (error) {
      sendInFlightRef.current = false;
      setThreadError(
        threadIdForSend,
        error instanceof Error ? error.message : m(msg("Could not prepare message context.")),
      );
      return;
    }
    if (multipleModelSelections !== null) {
      const turnAttachmentsPromise = prepareTurnAttachments({
        environmentId,
        attachments: composerAttachmentsSnapshot,
        usesAttachmentUploads: turnUsesAttachmentUploads,
        draftTarget: composerDraftTarget,
      });
      await sendToMultipleModels({
        threadId: threadIdForSend,
        project: activeProject,
        branch: activeThreadBranch!,
        selections: multipleModelSelections,
        targets: multipleTargets,
        sendSnapshot,
        recoveryContents: {
          prompt: promptForSend,
          images: composerImages,
          files: composerFiles,
          terminalContexts: composerTerminalContexts,
          reviewComments: composerReviewComments,
          previewAnnotations: composerPreviewAnnotations,
          threadContexts: composerThreadContexts,
          replyTo,
          contextDraft: composerContextDraft,
        },
        createdAt: messageCreatedAt,
        attachmentsPromise: turnAttachmentsPromise,
        usesAttachmentUploads: turnUsesAttachmentUploads,
        readFileBlockReason: () => readLiveAttachmentCapabilities().fileBlockReason,
        buildOutgoingMessageContext,
        assertContextCurrent: preparedContext.assertCurrent,
        isCurrentDraft: draftStillCurrent,
        isCurrentSend: () => composerSendGenerationRef.current === sendGeneration,
      });
      return;
    }
    // A plain send goes out while its file uploads are still in flight, but a stash entry
    // needs their uploaded attachment ids. The saved draft keeps the prompt until the uploads
    // settle, so such sends skip the stash copy instead of refusing to send.
    const assertSendRecoveryCurrent = () => {
      preparedContext.assertCurrent();
      if (!draftStillCurrent() || !inputStillCurrent())
        throw new Error(
          "The draft changed before sending. Send again to include your latest draft.",
        );
    };
    const recoveryContents = {
      prompt: promptForSend,
      images: composerImages,
      files: composerFiles,
      terminalContexts: composerTerminalContexts,
      reviewComments: composerReviewComments,
      previewAnnotations: composerPreviewAnnotations,
      threadContexts: composerThreadContexts,
      replyTo,
      contextDraft: composerContextDraft,
    };
    const recovery =
      multipleModelSelections === null && approvalFeedbackTarget === undefined
        ? hasPendingFileUploads(composerFiles, environmentId)
          ? admitSendWithoutRecovery(assertSendRecoveryCurrent)
          : await reserveRecovery(recoveryContents, assertSendRecoveryCurrent)
        : null;
    if (
      multipleModelSelections === null &&
      approvalFeedbackTarget === undefined &&
      !recovery?.admit()
    )
      return;
    const recoveryId = recovery?.id ?? null;
    // A message sent while approvals are pending redirects the agent. They are declined only
    // here, after everything above has accepted the send, so local commands and rejected
    // drafts leave them alone. After navigating away during an upload, the shown approvals
    // are another thread's, so this send leaves them alone too.
    const approvalsToDecline =
      currentRouteThreadKeyRef.current === routeThreadKey
        ? pendingApprovalsRef.current.filter((approval) =>
            sendCtx?.shownPendingApprovalIds.includes(approval.requestId),
          )
        : [];
    if (approvalsToDecline.length > 0 || approvalFeedbackTarget !== undefined) {
      // A draft edited since send, or a paste still landing in it, is no longer the message
      // the user sent.
      const attachmentIdsAtSend = composerAttachmentsSnapshot.map((attachment) => attachment.id);
      // A direct annotation send writes its image and reference into the draft as it sends,
      // so the live draft may still lack them; anything else differing is a real edit.
      const annotationImageId = directAnnotation?.image?.id;
      const attachmentIdsBeforeAnnotation = attachmentIdsAtSend.filter(
        (id) => id !== annotationImageId,
      );
      const sameIds = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
        left.length === right.length && left.every((id, index) => id === right[index]);
      const draftChangedSinceSend = () => {
        const liveDraft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
        const onCurrentThread = isCurrentRouteThread();
        if (onCurrentThread && composerRef.current?.hasPendingAttachments() === true) return true;
        const sendContext = onCurrentThread ? composerRef.current?.getSendContext() : undefined;
        const attachmentIds = sendContext
          ? [...sendContext.images, ...sendContext.files].map((attachment) => attachment.id)
          : liveDraft
            ? [...liveDraft.images, ...liveDraft.files].map((attachment) => attachment.id)
            : attachmentIdsAtSend;
        const livePrompt = onCurrentThread
          ? promptRef.current
          : (liveDraft?.prompt ?? promptAtSend);
        const promptUnchanged = livePrompt === promptAtSend || livePrompt === promptForSend;
        const attachmentsUnchanged =
          sameIds(attachmentIds, attachmentIdsAtSend) ||
          (annotationImageId !== undefined &&
            sameIds(attachmentIds, attachmentIdsBeforeAnnotation));
        // The reply is not in the prompt, so cancelling or changing it is checked on its own.
        const liveReply = liveDraft?.replyTo ?? null;
        return !promptUnchanged || !attachmentsUnchanged || liveReply !== replyTo;
      };
      const draftBeforeDecline = useComposerDraftStore
        .getState()
        .getComposerDraft(composerDraftTarget);
      const changedBeforeDecline = draftChangedSinceSend();
      const pendingIdsBeforeDecline = pendingApprovalsRef.current.map(
        (approval) => approval.requestId,
      );
      const approvalResponding = approvalsToDecline.some((approval) =>
        respondingRequestIdsRef.current.includes(approval.requestId),
      );
      if (approvalFeedbackTarget !== undefined) {
        if (composerAttachmentsSnapshot.length > 0 || outgoingMessageContext !== undefined) {
          setThreadError(
            threadIdForSend,
            m(msg("Send approval feedback without attachments or added context.")),
          );
          sendInFlightRef.current = false;
          return;
        }
        if (
          changedBeforeDecline ||
          approvalResponding ||
          currentRouteThreadKeyRef.current !== routeThreadKey
        ) {
          sendInFlightRef.current = false;
          return;
        }
        const sent = await sendApprovalFeedback(
          approvalFeedbackTarget,
          messageTextForSend,
          onRespondToApprovalStable,
        ).catch(() => false);
        sendInFlightRef.current = false;
        if (
          sent &&
          !draftChangedSinceSend() &&
          currentRouteThreadKeyRef.current === routeThreadKey &&
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget) ===
            draftBeforeDecline
        ) {
          promptRef.current = "";
          clearComposerDraftContent(composerDraftTarget);
          composerRef.current?.resetCursorState();
        }
        return;
      }
      const declined =
        !changedBeforeDecline &&
        !approvalResponding &&
        (await declinePendingApprovals(approvalsToDecline, onRespondToApprovalStable).catch(
          () => false,
        ));
      const draftChanged =
        changedBeforeDecline ||
        draftChangedSinceSend() ||
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget) !==
          draftBeforeDecline;
      // An approval that arrived during the decline would block the redirect; keep the draft so
      // the next send declines it too.
      const approvalArrived = pendingApprovalsRef.current.some(
        (approval) => !pendingIdsBeforeDecline.includes(approval.requestId),
      );
      if (
        !declined ||
        draftChanged ||
        approvalArrived ||
        currentRouteThreadKeyRef.current !== routeThreadKey
      ) {
        if (recoveryId) finishRecovery(recoveryId);
        sendInFlightRef.current = false;
        setDockedDraftHeroThreadKey((currentThreadKey) =>
          currentThreadKey === activeThreadKey ? null : currentThreadKey,
        );
        const notice = approvalRedirectNotice(
          {
            draftChanged,
            declined,
            approvalResponding,
            approvalArrived,
          },
          m,
        );
        if (notice !== null) {
          toastManager.add({
            type: "info",
            title: notice,
            description: m(msg("Send again when it's ready.")),
          });
        }
        return;
      }
    }
    if (sendQueuesBehindSetup) {
      setSetupQueueSendThreadKey(activeThreadKey);
    } else if (isCurrentRouteThread()) {
      beginLocalDispatch({
        providerInstanceId: ctxSelectedModelSelection.instanceId,
        preparingWorktree: multipleModelSelections !== null || prepareWorktree,
        submissionIntent:
          submissionIntent === "background" && !isLocalDraftThread
            ? "foreground"
            : submissionIntent,
      });
      beginWorktreeSetup(
        multipleModelSelections === null && prepareWorktree
          ? { environmentId, threadId: threadIdForSend }
          : null,
      );
    }

    const turnAttachmentsPromise = prepareTurnAttachments({
      environmentId,
      attachments: composerAttachmentsSnapshot,
      usesAttachmentUploads: turnUsesAttachmentUploads,
      draftTarget: composerDraftTarget,
    });
    const optimisticAttachments = optimisticMessageAttachments(composerAttachmentsSnapshot);
    if (!shouldQueueBehindActiveRun) {
      anchorNewTurn(
        scopedThreadKey(scopeThreadRef(activeThread.environmentId, threadIdForSend)),
        messageIdForSend,
      );
    }
    const optimisticMessage: ChatMessage = {
      id: messageIdForSend,
      role: "user",
      text: outgoingMessageText,
      ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
      ...(outgoingMessageContext !== undefined ? { context: outgoingMessageContext } : {}),
      runId: null,
      createdAt: messageCreatedAt,
      updatedAt: messageCreatedAt,
      streaming: false,
      ...(shouldQueueBehindActiveRun
        ? { inputIntent: "queued_turn" as const }
        : phase === "running" && dispatchMode === "steer"
          ? { inputIntent: "steer" as const }
          : {}),
    };
    // After leaving the thread during an upload, its previews were already released and the
    // message is never shown, so tracking them would keep them alive past the thread.
    if (currentRouteThreadKeyRef.current === routeThreadKey) {
      optimisticBlobPreviews.track(optimisticMessage);
    } else {
      optimisticBlobPreviews.release(optimisticMessage);
    }
    setOptimisticUserMessages((existing) => [...existing, optimisticMessage]);
    setThreadError(threadIdForSend, null);
    if (expiredTerminalContextCount > 0) {
      const toastCopy = buildExpiredTerminalContextToastCopy(
        expiredTerminalContextCount,
        "omitted",
        m,
      );
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: toastCopy.title,
          description: toastCopy.description,
        }),
      );
    }
    const sentDraftThreadRef = isLocalDraftThread
      ? scopeThreadRef(environmentId, threadIdForSend)
      : null;
    // Keep new-thread flows from reusing this draft while attachments and worktree setup settle.
    if (sentDraftThreadRef) markPromotedDraftThreadByRef(sentDraftThreadRef);
    const wasFollowUpDraft = isFollowUpDraft(composerDraftTarget);
    const messageSent = Promise.withResolvers<void>();
    clearComposerDraftContent(composerDraftTarget, { keepSavedUntil: messageSent.promise });
    writeToEditor("");

    const title = deriveComposerSendTitle(sendSnapshot, m);
    const threadCreateModelSelection = createModelSelection(
      ctxSelectedModelSelection.instanceId,
      ctxSelectedModel || activeProjectDefaultModelSelection?.model || DEFAULT_MODEL,
      ctxSelectedModelSelection.options,
    );

    let failure: AtomCommandResult<unknown, unknown> | null = null;

    if (failure === null && isServerThread) {
      const settingsResult = await persistThreadSettingsForNextTurn({
        threadId: threadIdForSend,
        createdAt: messageCreatedAt,
        ...(localCheckoutBranchMismatch
          ? { branch: localCheckoutBranchMismatch.currentBranch }
          : {}),
        runtimeMode,
        interactionMode: sendInteractionMode,
      });
      if (settingsResult._tag === "Failure") {
        failure = settingsResult;
      }
    }

    const turnAttachmentsResult = await settlePromise(async () => {
      const turnAttachments = await turnAttachmentsPromise;
      const liveFileBlockReason = readLiveAttachmentCapabilities().fileBlockReason;
      if (liveFileBlockReason !== null) {
        throw new Error(liveFileBlockReason);
      }
      return turnAttachments;
    });
    if (failure === null && turnAttachmentsResult._tag === "Failure") {
      failure = turnAttachmentsResult;
    }

    // Snapshot the next thread now; starting a turn can move this thread in the list.
    const advanceToNextThread =
      submissionIntent === "next" && !isLocalDraftThread
        ? (planAdvanceToNextThread(scopeThreadRef(environmentId, threadIdForSend)) ??
          handleNewThreadInActiveProject)
        : null;
    if (failure === null && compactBeforeSend) {
      const compactResult = await startThreadTurn({
        environmentId,
        input: {
          threadId: threadIdForSend,
          message: {
            messageId: newMessageId(),
            role: "user",
            text: "/compact",
            attachments: [],
            idleCompaction: "onReturn",
          },
          modelSelection: ctxSelectedModelSelection,
          runtimeMode,
          interactionMode: sendInteractionMode,
          waitForSession: true,
        },
      });
      if (compactResult._tag === "Failure") {
        failure = compactResult;
      }
    }

    let backgroundDraftOpened = false;
    let turnStartSucceeded = false;
    if (failure === null) {
      const accessCheck = await settlePromise(async () => preparedContext.assertCurrent());
      if (accessCheck._tag === "Failure") failure = accessCheck;
    }
    if (failure === null && turnAttachmentsResult._tag === "Success") {
      const sendGroup = draftSendGroup(draftThread?.group, environmentId);
      const bootstrap =
        isLocalDraftThread || prepareWorktree
          ? {
              ...(isLocalDraftThread
                ? {
                    createThread: {
                      projectId: activeProject.id,
                      title,
                      modelSelection: threadCreateModelSelection,
                      runtimeMode,
                      interactionMode: sendInteractionMode,
                      branch: activeThreadBranch,
                      worktreePath: activeThread.worktreePath,
                      createdAt: activeThread.createdAt,
                      ...(sendGroup ? { group: sendGroup } : {}),
                    },
                  }
                : {
                    existingThread: {
                      projectId: activeProject.id,
                      title: activeThread.title,
                    },
                  }),
              ...(prepareWorktree
                ? {
                    prepareWorktree: {
                      projectCwd: activeProject.workspaceRoot,
                      ...(baseBranchForWorktree === undefined
                        ? plainProjectBaseBranch && { plainProjectBaseBranch }
                        : { baseBranch: baseBranchForWorktree }),
                      ...(startFromOrigin ? { startFromOrigin: true } : {}),
                      ...(worktreeRepositories ? { repositories: worktreeRepositories } : {}),
                    },
                    runSetupScript: true,
                  }
                : {}),
            }
          : undefined;
      const backgroundThreadRef =
        submissionIntent === "background" && isLocalDraftThread
          ? scopeThreadRef(environmentId, threadIdForSend)
          : null;
      // Read the live session, not the render snapshot: the draft is finalized away once the
      // thread exists.
      const checkoutPullRequestUrl = isLocalDraftThread
        ? checkoutPullRequestUrlToLink(
            draftId === null ? null : useComposerDraftStore.getState().getDraftSession(draftId),
          )
        : null;
      if (backgroundThreadRef) beginBackgroundDraftSubmissionByRef(backgroundThreadRef);
      const finishProjectCheck =
        baseBranchForWorktree === undefined && !sendQueuesBehindSetup && isCurrentRouteThread()
          ? beginWorktreeSetup({ environmentId, threadId: threadIdForSend }, true)
          : undefined;
      const launch = startThreadTurn({
        environmentId,
        input: {
          threadId: threadIdForSend,
          message: {
            messageId: messageIdForSend,
            role: "user",
            attachments: turnAttachmentsResult.value,
            ...withMessageContext({
              text: outgoingMessageText,
              context: buildOutgoingMessageContext(
                boundAttachmentIds(turnAttachmentsResult.value, composerAttachmentsSnapshot),
              ),
            }),
          },
          modelSelection: ctxSelectedModelSelection,
          titleSeed: title,
          runtimeMode,
          interactionMode: sendInteractionMode,
          dispatchMode: turnDispatchMode,
          ...(freshArm === undefined ? {} : { freshContext: true }),
          ...(bootstrap ? { bootstrap } : {}),
          createdAt: messageCreatedAt,
          waitForSession: true,
          onSent: messageSent.resolve,
        },
      });
      const startPromise = finishProjectCheck ? launch.finally(finishProjectCheck) : launch;
      if (backgroundThreadRef) {
        try {
          backgroundDraftOpened = Boolean(
            await handleNewThread(
              scopeProjectRef(activeProject.environmentId, activeProject.id),
              resolveBackgroundDraftWorkspaceOptions({
                envMode: sendEnvMode,
                branch: activeThreadBranch,
                startFromOrigin,
              }),
            ),
          );
        } catch (error) {
          clearBackgroundDraftSubmissionByRef(backgroundThreadRef);
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: m(msg("Could not open a fresh composer")),
              description: thrownErrorMessage(error, m) ?? undefined,
            }),
          );
        }
      }
      const startResult = await startPromise;
      if (startResult._tag === "Failure") {
        failure = startResult;
      } else {
        turnStartSucceeded = true;
        if (isSkillReloadCommand(trimmed)) {
          void refreshProviders({
            environmentId,
            input: {
              instanceId: ctxSelectedModelSelection.instanceId,
              cwd: activeThread.worktreePath ?? activeProject.workspaceRoot,
              fresh: true,
            },
          });
        }
        if (checkoutPullRequestUrl) {
          linkCheckoutPullRequest(
            scopeThreadRef(environmentId, threadIdForSend),
            checkoutPullRequestUrl,
          );
        }
        if (recoveryId) finishRecovery(recoveryId);
        // Like the fresh-session arm, a toggle made during this send belongs to the next message.
        if (keepFullHistory) setKeepFullHistory(routeThreadKey, false);
        if (freshArm !== undefined) disarmFreshSession(routeThreadKey, freshArm);
        clearUsageLimitsFor(routeThreadKey);
        if (turnUsesAttachmentUploads) {
          releaseDraftAttachments(composerAttachmentsSnapshot);
        }
        acknowledgeActiveThreadWoke();
        // A draft still on screen finalizes once its thread route takes over.
        if (sentDraftThreadRef) {
          if (backgroundDraftOpened || currentRouteThreadKeyRef.current !== routeThreadKey) {
            finalizePromotedDraftThreadByRef(sentDraftThreadRef);
          } else {
            clearBackgroundDraftSubmissionByRef(sentDraftThreadRef);
          }
        }
        if (backgroundThreadRef) {
          if (backgroundDraftOpened) {
            toastManager.add({
              type: "success",
              title: m(msg("Started in background")),
              timeout: 5_000,
              actionProps: {
                children: m(msg({ context: "verb, opens the background thread" })`Open`),
                onClick: () => {
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(backgroundThreadRef),
                  });
                },
              },
            });
          }
        } else if (currentRouteThreadKeyRef.current === routeThreadKey) {
          if (submissionIntent === "background") handleNewThreadInActiveProject();
          else advanceToNextThread?.();
        }
        void recordPromptSent(environmentId);
      }
    }

    // A message can wait while its server is removed, which cleared the drafts of its threads.
    const serverRemoved = readEnvironmentPresentation(environmentId) === undefined;
    if (failure !== null && recoveryId) {
      usePromptStashStore.getState().settleSendRecovery(recoveryId, false);
    }
    if (failure !== null && !serverRemoved) {
      if (isLocalDraftThread && draftId && draftThread) {
        const failureError = squashAtomCommandFailure(failure);
        restoreFailedDraftThread(
          draftId,
          draftThread,
          wasBootstrapThreadDeleted(failureError) || wasLaunchThreadIdTaken(failureError)
            ? newThreadId()
            : threadIdForSend,
        );
        clearBackgroundDraftSubmissionByRef(scopeThreadRef(environmentId, threadIdForSend));
      }
      // Only an acknowledged send replaces its optimistic row, so a failed one leaves here.
      setOptimisticUserMessages((existing) => {
        const next = existing.filter((message) => message.id !== messageIdForSend);
        return next.length === existing.length ? existing : next;
      });
      // A restored draft clones its images, so the sent copies are no longer used.
      optimisticBlobPreviews.release(optimisticMessage);
      if (recoveryId) {
        await recoverFailedSend(threadIdForSend, recoveryId);
      } else if (
        composerDraftHasUserContent(
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
        )
      ) {
        // A draft typed meanwhile keeps the composer, so the failed text stays reachable here.
        const hasText = sendSnapshot.draftText.trim().length > 0;
        // Its attachments copy as context records, so pasting the message brings them back.
        const inlineContextIds = new Set(collectInlineContextIds(sendSnapshot.draftText));
        const failedRecords: ComposerContextRecord[] = [];
        const screenshotContextIds = new Set<string>();
        for (const candidate of outgoingMessageContext?.records ?? []) {
          const record = asKnownContextRecord(candidate);
          if (record?.kind === "image" || record?.kind === "file") continue;
          if (!inlineContextIds.has(candidate.contextId)) continue;
          failedRecords.push(candidate);
          if (record?.kind === "preview-annotation" && record.screenshotContextId) {
            screenshotContextIds.add(record.screenshotContextId);
          }
        }
        const failedFiles = new Map<string, File>();
        const standaloneReferences: string[] = [];
        for (const attachment of composerAttachmentsSnapshot) {
          const record = copyableAttachmentContextRecord(
            attachment,
            readAttachmentUpload(attachment.id),
          );
          if (!record) continue;
          failedRecords.push(record);
          if (attachment.file) failedFiles.set(record.attachmentId, attachment.file);
          if (
            !inlineContextIds.has(record.contextId) &&
            !screenshotContextIds.has(record.contextId)
          ) {
            standaloneReferences.push(
              formatInlineContextReference({
                kind: record.kind,
                contextId: record.contextId,
                label: record.label,
              }),
            );
          }
        }
        // Attachments sent beside the text get a chip, so the copy carries every one of them.
        const failedText =
          standaloneReferences.length === 0
            ? sendSnapshot.draftText
            : `${sendSnapshot.draftText}\n${standaloneReferences.join(" ")}`;
        const failedFragment =
          failedRecords.length === 0
            ? null
            : encodeComposerContextFragment({
                version: 1,
                source: { environmentId, threadId: threadIdForSend },
                records: failedRecords,
              });
        // An image-only message has nothing to copy, but its failure still needs a notice.
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: isAtomCommandInterrupted(failure)
              ? m(msg("Message may not have been sent"))
              : m(msg("Message not sent")),
            description: hasText
              ? m(msg("Your new draft was kept. Copy the failed message to send it again."))
              : m(msg("Your new draft was kept.")),
            // The toast holds the only trace of the failed message, so it stays until dismissed.
            timeout: 0,
            data: { hideCopyButton: true },
            ...(hasText
              ? {
                  actionProps: {
                    children: m(msg("Copy message")),
                    onClick: () => {
                      if (failedFragment) {
                        rememberCopiedComposerAttachments(environmentId, failedFiles);
                      }
                      // Text alone would paste chips with no attachment behind them.
                      void writeTextToClipboard(
                        failedText,
                        {
                          target: "failed message",
                          unavailableMessage: msg(
                            "Clipboard API is unavailable while copying failed message.",
                          ),
                          failureMessage: msg("Failed to copy failed message to the clipboard."),
                        },
                        failedFragment
                          ? { [COMPOSER_CONTEXT_CLIPBOARD_MIME]: failedFragment }
                          : undefined,
                        { requireHtml: failedFragment !== null },
                      ).catch((error: unknown) => {
                        toastManager.add(
                          stackedThreadToast({
                            type: "error",
                            title:
                              error instanceof Error
                                ? error.message
                                : m(msg("Failed to copy failed message to the clipboard.")),
                          }),
                        );
                      });
                    },
                  },
                }
              : {}),
          }),
        );
      } else {
        const retryComposerImages = restoreComposerDraft(composerDraftTarget, sendSnapshot);
        if (wasFollowUpDraft) markFollowUpDraft(composerDraftTarget);
        const cursor = collapseExpandedComposerCursor(
          sendSnapshot.draftText,
          sendSnapshot.draftText.length,
        );
        if (writeToEditor(sendSnapshot.draftText, { cursor, detectTrigger: true })) {
          composerImagesRef.current = retryComposerImages;
          composerFilesRef.current = composerFilesSnapshot;
          composerTerminalContextsRef.current = composerTerminalContextsSnapshot;
        }
      }
      if (!isAtomCommandInterrupted(failure)) {
        const error = squashAtomCommandFailure(failure);
        setThreadError(
          threadIdForSend,
          thrownErrorMessage(error, m) ?? m(msg("Failed to send message.")),
        );
        if (
          draftId &&
          (backgroundDraftOpened || currentRouteThreadKeyRef.current !== routeThreadKey)
        ) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title:
                submissionIntent === "background"
                  ? m(msg("Background task failed"))
                  : m(msg("Could not start thread")),
              description: thrownErrorMessage(error, m) ?? m(msg("Failed to send message.")),
              actionProps: {
                children: m(msg("Open draft")),
                onClick: () => {
                  void navigate({ to: "/draft/$draftId", params: { draftId } });
                },
              },
            }),
          );
        }
      }
    }
    messageSent.resolve();
    sendInFlightRef.current = false;
    setSetupQueueSendThreadKey((current) => (current === activeThreadKey ? null : current));
    if (!turnStartSucceeded) {
      setDockedDraftHeroThreadKey((currentThreadKey) =>
        currentThreadKey === activeThreadKey ? null : currentThreadKey,
      );
      if (!sendQueuesBehindSetup && isCurrentRouteThread()) resetLocalDispatch();
    }
  };

  const onSendLatest = useStableCallback(onSend);
  const reportDraftChangedBeforeSend = () => {
    if (currentRouteThreadKeyRef.current !== routeThreadKey || !activeThread) return;
    setThreadError(
      activeThread.id,
      m(msg("Draft changed while preparing this message. Review it and send again.")),
    );
  };
  const waitBeforeSend = async <T>(pending: Promise<T>) => {
    const finishWatching = watchComposerSendEdits(composerDraftTarget);
    const fanoutSelectionsAtom = draftFanoutSelectionsAtom(routeThreadKey);
    const fanoutSelections = appAtomRegistry.get(fanoutSelectionsAtom);
    sendInFlightRef.current = true;
    const result = await pending
      .catch((error: unknown) => {
        finishWatching();
        return Promise.reject(error);
      })
      .finally(() => {
        sendInFlightRef.current = false;
      });
    const watchedStatus = finishWatching();
    const draftStatus =
      watchedStatus === "ready" &&
      !Equal.equals(fanoutSelections, appAtomRegistry.get(fanoutSelectionsAtom))
        ? "edited"
        : watchedStatus;
    const sameRoute = currentRouteThreadKeyRef.current === routeThreadKey;
    if (draftStatus === "edited") reportDraftChangedBeforeSend();
    return { result, draftReady: draftStatus === "ready", sameRoute };
  };
  const sendWithEnvironmentRefresh = async (...args: Parameters<typeof onSend>) => {
    const refresh =
      args[3] || sendInFlightRef.current || readPendingEnvironmentChange() !== null
        ? null
        : refreshBeforeSend(isGitRepo);
    if (refresh === null) return onSend(...args);
    const { result, draftReady } = await waitBeforeSend(refresh);
    if (!draftReady) return;
    if (result === "changed") return reportDraftChangedBeforeSend();
    if (result) return onSendLatest(...args);
  };
  const sendWithEnvironmentRefreshLatest = useStableCallback(sendWithEnvironmentRefresh);
  const onSendWithRouting = async (...args: Parameters<typeof onSend>) => {
    args[0]?.preventDefault();
    const workspaceDefault =
      draftId && !sendInFlightRef.current ? readPendingWorkspaceDefault(draftId) : null;
    if (workspaceDefault === null) return sendWithEnvironmentRefresh(...args);
    const { result, draftReady, sameRoute } = await waitBeforeSend(workspaceDefault);
    if (result === "moved") reportDraftChangedBeforeSend();
    if (result === false || result === "moved" || !draftReady || !sameRoute) return;
    return sendWithEnvironmentRefreshLatest(...args);
  };
  // No load-balancing refresh: it bails once the draft is no longer displayed, which is the
  // only time a detached send runs, so the draft keeps the environment it was dictated for.
  const captureDetachedSend = useStableCallback(() => onSend);
  return { onSend: onSendWithRouting, captureDetachedSend };
}
