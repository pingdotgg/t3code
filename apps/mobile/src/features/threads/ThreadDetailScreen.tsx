import { leadingBoundary } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { ChildThreadApprovals } from "./ChildThreadApprovals";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import {
  captainCounts,
  type CaptainCounts,
  captainMenuState,
  canRemoveFromCaptain,
  captainStatus,
  captainStatusText,
  composerQuestions,
  selectCaptainConversation,
} from "@t3tools/client-runtime/state/captain";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { FORK_UNAVAILABLE } from "@t3tools/client-runtime/state/composer-dispatch";
import { watchShownPage } from "./threadForkNavigation";
import { useForkFromRun } from "./useForkFromRun";
import { useOpenThreadInspector } from "./thread-inspector-navigation";
import { useSidebarWorkspaceTabs } from "../layout/workspace/useSystemWorkspaceTabBar";
import { useWorkspaceTabs } from "../layout/workspace/WorkspaceTabsContext";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Dialog from "../../components/ui/Dialog";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { mobilePreferencesAtom } from "../../state/preferences";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { createThreadVisitTracker } from "@t3tools/client-runtime/state/thread-visits";
import {
  useChildThreadInputs,
  useEnvironmentServerConfig,
  useThreadReportedModelSelection,
} from "../../state/entities";
import { MissingWorkspaceCard } from "./ThreadWorkspaceSheet";
import type { useMissingWorkspace } from "./useThreadWorkspace";
import { UsageLimitRecoveryCard } from "./UsageLimitRecoveryCard";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import { ThreadHandoffCard } from "./ThreadHandoffCard";
import { useFocusEffect, useIsFocused, useNavigation } from "@react-navigation/native";
import { useStableCallback } from "../../lib/useStableCallback";
import { isAppActive, subscribeAppState, useAppActive } from "../../lib/appState";
import {
  effectiveSnoozed,
  threadWokeAt,
  isThreadWokeUnseen,
  snoozeRemainingLabel,
} from "@t3tools/client-runtime/state/thread-settled";
import type { WorktreeSetupCardProps } from "./worktree-setup-card";
import type { ComposerTextPaste } from "../../native/T3ComposerEditor.types";
import { type EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { cutOffRun } from "@t3tools/client-runtime/state/thread-history-merge";
import { hasPendingMergeBack } from "@t3tools/client-runtime/state/thread-workflows";
import { queuedRunEditBlockedReason } from "@t3tools/client-runtime/queued-run-edit";
import {
  childThreadInputsTitle,
  type CodexFeedbackSubmission,
  resolveLatestForkTarget,
} from "@t3tools/client-runtime/state/threads";
import { useKeyboardScrollToEnd } from "@legendapp/list/keyboard";
import { resolveProviderMentionSkillsForCwd } from "@t3tools/client-runtime/providerSkills";
import type { LegendListRef } from "@legendapp/list/react-native";
import { NativeLayoutObserver } from "../../native/NativeLayoutObserver";
import {
  deriveBottomControlInsets,
  deriveContentSideInsets,
  type NativeLayoutMetrics,
} from "../../lib/reserved-regions";
import { htmlRenderFromToolItem, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type {
  EnvironmentId,
  MessageId,
  RuntimeRequestId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2PromptSuggestion,
  type OrchestrationV2ProviderSession,
} from "@t3tools/contracts/orchestrationV2";
import type { UsageLimitsReport } from "@t3tools/contracts/providerUsageLimits";
import type { ServerConfig as T3ServerConfig } from "@t3tools/contracts/server";
import {
  codexArtifactTemplatePromptToAppend,
  type CodexArtifactTemplate,
} from "@t3tools/shared/codexArtifactTemplates";
import {
  declinePendingApprovals,
  sendApprovalFeedback,
  type ApprovalResponder,
  type ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import { useDeadlinePassed } from "../../lib/clock";
import {
  BACKGROUND_WORK_STOP_RETRY_AFTER_MS,
  type BackgroundWorkStopRequest,
  isBackgroundWorkStopPending,
  threadLimitRecoveryOwnsSnooze,
  compactBackgroundWorkLabels,
  splitPendingBackgroundWork,
  presentProviderGoal,
  providerGoalControls,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  formatModelSelectionEffort,
  type ProviderSubagentStatus,
} from "@t3tools/client-runtime/state/thread-execution";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import { getQueuedRunEdit, type QueuedRunEdit } from "../../state/queued-run-edit";
import type { FollowUpBehavior } from "../../lib/followUpBehavior";
import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";
import * as Haptics from "expo-haptics";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import { useGT, useLocale, useMessages, plural, part } from "gt-react-native";

import {
  AppState,
  Keyboard,
  Platform,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from "react-native";
import {
  KeyboardController,
  KeyboardStickyView,
  useKeyboardState,
  useReanimatedKeyboardAnimation,
} from "react-native-keyboard-controller";
import Animated, {
  Easing,
  FadeInDown,
  FadeOut,
  measure,
  ReduceMotion,
  useAnimatedReaction,
  useAnimatedRef,
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnUI } from "react-native-worklets";
import { useBarOverlap } from "../../components/ui/useBarInset";
import {
  useWorkspaceContentWidth,
  WorkspaceSettledContentWidthContext,
  useWorkspaceSettledContentWidth,
} from "../layout/workspace-content-width";
import { useNativeWorkspaceColumnsSupported } from "../../native/NativeWorkspaceColumns";
import { useDeviceType, useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { collectProviderUsageLimits } from "@t3tools/shared/usageLimits";
import type { ComposerEditorHandle } from "../../components/ComposerEditor";
import type { StatusTone } from "../../components/StatusPill";
import {
  getComposerDraftSnapshot,
  rememberComposerDraftSelection,
  setComposerDraftText,
  setFreshSessionPending,
  updateComposerDraftSettings,
  useComposerDraftSettings,
} from "../../state/use-composer-drafts";
import { assistantCitationDraftWithinLimit } from "../../lib/composerContext";
import type { AttachPreviewFile } from "../../lib/mediaActionsSource";
import type { ComposerMediaSource } from "../../lib/composerImages";
import { AssistantCitationSheet } from "../../components/AssistantCitationSheet";
import {
  citeInDraft,
  freshCitationAtom,
  freshCitationSource,
  freshCitationStart,
  type FreshCitation,
} from "./freshCitation";
import { RenderErrorBoundary, RenderFailureView } from "../../components/RenderErrorBoundary";
import {
  ANDROID_READING_MAX_WIDTH,
  CHAT_CONTENT_MAX_WIDTH,
  type LayoutVariant,
} from "../../lib/layout";
import { editPendingThreadMessage } from "../../state/edit-pending-thread-message";
import { environmentCatalog } from "../../connection/catalog";
import { useThreadDevicePreviewCount } from "../../state/device";
import { ThreadBrowserFloat } from "../browser/ThreadBrowserFloat";
import { previewEnvironment, useThreadServerBrowserTabCount } from "../../state/preview";
import { useHtmlRenderTheme } from "./HtmlRenderWebView";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  finishThreadMessageJump,
  highlightJumpedCitation,
  pendingThreadMessageJump,
  subscribeThreadMessageJump,
} from "@t3tools/client-runtime/thread-message-jump";
import {
  clearThreadComposerError,
  threadComposerErrorsAtom,
} from "../../state/thread-composer-error";
import {
  captainRequestThreadsAtom,
  environmentThreadDetails,
  environmentThreadShells,
  runningCaptainAtom,
  threadActiveAgentCountAtom,
  threadEnvironment,
} from "../../state/threads";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadStreamHaptics } from "./threadStreamHaptics";
import { useAtomCommand } from "../../state/use-atom-command";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied } from "../../state/session";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import type { RunStopPresentation } from "@t3tools/client-runtime/state/thread-execution";
import {
  buildThreadFeed,
  createThreadFeedCache,
  threadFeedEntryMatchesSource,
  type PendingApproval,
  type PendingUserInput,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { acknowledgedThreadMessagesAtom } from "../../state/acknowledged-thread-messages";
import { pendingThreadCreationMessage } from "../../state/pending-thread-creation";
import {
  useQuietThreadStructure,
  useQuietVisibleTurnItemsValue,
  useTimelineVisibleTurnItems,
} from "../../state/use-thread-detail";
import {
  appendAcceptedThreadMessages,
  selectPendingAcknowledgedMessages,
} from "./pending-thread-feed";
import { PendingApprovalCard } from "./PendingApprovalCard";
import { ComposerErrorNotice } from "./ComposerErrorNotice";
import { ManagedRuntimeModeNotice } from "./ManagedRuntimeModeNotice";
import { CaptainDraftNotice } from "./CaptainDraftNotice";
import { CaptainRequests } from "./CaptainRequests";
import { CaptainUndoToast } from "./CaptainUndoToast";
import { CaptainWorkerBar } from "./CaptainWorkerBar";
import { FreshSessionNotice } from "./FreshSessionNotice";
import { moveThreadToCaptain, setThreadCaptain } from "./threadCaptainActions";
import { ComposerFeedback } from "./ComposerFeedback";
import { ComposerUsageLimits } from "./ComposerUsageLimits";
import { PendingUserInputCard } from "./PendingUserInputCard";
import { ProviderSubagentBar } from "./ProviderSubagentBar";
import { ThreadCreationFailedCard } from "./ThreadCreationFailedCard";
import {
  FLOATING_WORKING_CONTROL_COVERAGE,
  FloatingWorkingControl,
} from "./floating-working-control";
import {
  connectionFloatingStatus,
  type FloatingStatusAction,
  type FloatingWorkingStatus,
} from "./floating-working-status";
import { ThreadGoalSheet } from "./ThreadGoalSheet";
import { ThreadStatusLine, type ThreadStatusLineModel } from "./thread-context-divider";
import {
  derivePendingUserInputMaxHeight,
  ESTIMATED_KEYBOARD_HEIGHT,
  USER_INPUT_TOGGLE_DURATION_MS,
} from "./pendingUserInputLayout";
import { useComposerBottomInset } from "../../components/ComposerSurface";
import {
  COMPOSER_COLLAPSED_CHROME,
  ThreadComposer,
  type ThreadComposerProps,
} from "./ThreadComposer";
import { ComposerPopoverHost } from "./ComposerPopoverHost";
import { ThreadFeed, type CiteAssistantText, type ThreadFeedHistoryControls } from "./ThreadFeed";
import { WorkspaceMutationIdProvider } from "./WorkspaceMutationIdProvider";
import { useThreadHasSubagents } from "./ThreadAgentsSheet";
import { ComposerQueuedEditBanner } from "./ComposerQueuedEdit";
import { useThreadQueuedCount } from "./ThreadQueueControl";
import { ThreadGuestShareBar } from "./ThreadGuestShareBar";
import { ThreadSideChatsRow } from "./ThreadSideChatsRow";
import { ReadAloudBar } from "../read-aloud/ReadAloudBar";
import type { ThreadContentPresentation } from "./threadContentPresentation";
import { resolveThreadFeedSubmissionAnchor } from "./thread-feed-scroll-position";
import { useOpenLinkedThread } from "./useOpenLinkedThread";
import { useGlobalVoiceInput } from "../voice-input/VoiceInputProvider";
import { threadOpens } from "../../state/threadOpens";
import { reviewPrompt } from "../app-store/reviewPrompt";
import { McpServerIconsProvider } from "./McpServerIconsContext";

export interface ThreadDetailScreenProps {
  readonly draftMode?: {
    /** viewportHeight excludes the composer so draft chrome can resize it without feedback. */
    readonly content: (
      headerInset: number,
      bottomInset: number,
      viewportHeight: number,
    ) => React.ReactNode;
    readonly controls: (viewportHeight: number) => React.ReactNode;
    readonly editorRef: React.RefObject<ComposerEditorHandle | null>;
    readonly sendBlockedReason: string | null;
    readonly interactionLocked: boolean;
  };
  readonly worktreeSetup?: WorktreeSetupCardProps | null;
  readonly canOperateThread: boolean;
  readonly selectedThread: EnvironmentThreadShell;
  /** Use this for detail reads; it stays null until queued creation reaches the server. */
  readonly selectedThreadDetailRef: ScopedThreadRef | null;
  readonly sideChats?: ReadonlyArray<EnvironmentThreadShell>;
  readonly onCloseSideChats?: (() => void) | undefined;
  readonly onCloseBackground?: (() => void) | undefined;
  readonly onOpenAgentsInspector?: () => void;
  readonly contentPresentation: ThreadContentPresentation;
  /** The thread's cached messages are checking in; see `ThreadFeedProps.syncing`. */
  readonly syncing?: boolean;
  readonly screenTone: StatusTone;
  readonly connectionError: string | null;
  readonly environmentLabel: string | null;
  readonly feedbackSubmissions: ReadonlyArray<CodexFeedbackSubmission>;
  readonly onDismissFeedback: (id: MessageId) => void;
  readonly selectedThreadFeed?: ReadonlyArray<ThreadFeedEntry>;
  readonly pendingCreationMessage?: QueuedThreadMessage | null;
  readonly activityRun: ThreadFeedLatestRun | null;
  readonly activeWorkStartedAt: string | null;
  readonly runlessWorkActive?: boolean;
  readonly providerSubagentStatus?: ProviderSubagentStatus | null;
  readonly extensionStatuses?: NonNullable<OrchestrationV2ProviderSession["extensionStatuses"]>;
  readonly isCompacting: boolean;
  /** Set while the next send compacts the thread first. */
  readonly compactBeforeSend?: ThreadComposerProps["compactBeforeSend"];
  readonly creationState:
    | {
        readonly kind: "preparing";
        readonly preparingWorktree: boolean;
        readonly serverOwned: boolean;
      }
    | { readonly kind: "failed"; readonly reason: string; readonly onEditTask: () => void }
    | null;
  readonly activePendingApproval: PendingApproval | null;
  readonly activePendingApprovals: ReadonlyArray<PendingApproval>;
  readonly respondingApprovalId: RuntimeRequestId | null;
  readonly activePendingUserInput: PendingUserInput | null;
  readonly activePendingUserInputDrafts: Record<string, PendingUserInputDraftAnswer>;
  readonly activePendingUserInputAnswers: Record<string, string | ReadonlyArray<string>> | null;
  readonly respondingUserInputId: RuntimeRequestId | null;
  readonly connectionStateLabel: EnvironmentConnectionPhase;
  readonly historyControls?: ThreadFeedHistoryControls;
  readonly activeThreadBusy: boolean;
  readonly canStopThread: boolean;
  readonly queuedRunEdit: QueuedRunEdit | null;
  readonly composerDraftKey: string | null;
  readonly followUpBehavior: FollowUpBehavior;
  readonly canSteerActiveTurn: boolean;
  readonly isSavingQueuedEdit: boolean;
  readonly onCancelQueuedRunEdit: () => void;
  readonly onRemoveQueuedEditAttachment: (attachmentId: string) => void;
  readonly environmentId: EnvironmentId;
  readonly projectWorkspaceRoot: string | null;
  readonly threadCwd: string | null;
  readonly selectedThreadQueueCount: number;
  /** The provider's predicted next prompt, offered while the composer is empty. */
  readonly promptSuggestion?: OrchestrationV2PromptSuggestion;
  readonly queuedMessages: ReadonlyArray<QueuedThreadMessage>;
  readonly dispatchingMessageId: MessageId | null;
  readonly serverConfig: T3ServerConfig | null;
  readonly layoutVariant?: LayoutVariant;
  readonly usesAutomaticContentInsets?: boolean;
  readonly onHeaderMaterialVisibilityChange?: (visible: boolean) => void;
  readonly onOpenConnectionEditor: () => void;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onPickDraftMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickDraftFiles: () => Promise<void>;
  readonly onNativePasteImages: (uris: ReadonlyArray<string>) => Promise<boolean>;
  readonly onAttachPreviewFile?: AttachPreviewFile;
  readonly onNativePasteText: (paste: ComposerTextPaste) => Promise<boolean>;
  readonly onRemoveDraftImage: (imageId: string) => void;
  readonly onStopThread: () => void;
  /** Present while the thread's queue is held. */
  readonly onResumeQueue: (() => Promise<void>) | null;
  readonly missingWorkspace?: ReturnType<typeof useMissingWorkspace>;
  readonly offersSideChat: boolean;
  readonly onSendMessage: (
    followUp?: ActiveTurnComposerAction,
    beforeDispatch?: (
      text: string,
      hasAttachmentsOrContext: boolean,
    ) => Promise<boolean | "responded">,
    onWillEnqueue?: () => void,
  ) => Promise<MessageId | null>;
  /** Queues a standalone text command, such as `/goal clear`, without touching the draft. */
  readonly onSendCommand: (text: string) => Promise<MessageId | null>;
  readonly onReconnectEnvironment: () => void;
  readonly canSwitchThreadProvider: boolean;
  readonly onRespondToApproval: ApprovalResponder;
  readonly onSelectUserInputOption: (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => void;
  readonly onChangeUserInputCustomAnswer: (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmitUserInput: () => Promise<unknown>;
  readonly onDismissUserInput: () => Promise<unknown>;
  readonly showContent?: boolean;
}

// iOS questions overlay the controls; Android questions stack with child approvals.
const ComposerPanels = Platform.OS === "android" ? Animated.ScrollView : Animated.View;

// A child, so focus and app state changes do not re-render the thread body.
// The native stack keeps covered screens mounted, so gate on focus too.
function ThreadViewEffects(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly visitRef: ScopedThreadRef | null;
}) {
  const screenIsFocused = useIsFocused();
  const appIsActive = useAppActive();
  const threadRef = screenIsFocused && appIsActive ? props.threadRef : null;
  const config = useEnvironmentServerConfig(threadRef?.environmentId ?? null);
  const theme = useHtmlRenderTheme();
  useAtomMount(threadStreamHaptics(threadRef));
  // The tracker follows focus and the app state itself, so returning is not a new open.
  const navigation = useNavigation();
  const [threadVisitTracker] = useState(() => createScreenVisitTracker(navigation));
  useAtomMount(threadVisitTracker(props.visitRef));
  useAtomMount(
    previewEnvironment.htmlPreviewTheme(
      config?.environment.capabilities.htmlPreviewTheme === true ? threadRef : null,
      theme,
    ),
  );
  return null;
}

/**
 * Hands the feed the screen width measured for a native column; elsewhere keeps the inherited one.
 * Always the same element, so the feed below is not remounted when the width arrives.
 */
function ColumnWidth(props: { readonly width: number | null; readonly children: React.ReactNode }) {
  const inherited = useWorkspaceSettledContentWidth();
  return (
    <WorkspaceSettledContentWidthContext value={props.width ?? inherited}>
      {props.children}
    </WorkspaceSettledContentWidthContext>
  );
}
const USAGE_LIMITS_PANEL_GAP = 12;
const FEED_END_GAP = 12;
const USAGE_LIMITS_PANEL_MIN_HEIGHT = 44;

const USER_INPUT_TOGGLE_TIMING = {
  duration: USER_INPUT_TOGGLE_DURATION_MS,
  easing: Easing.out(Easing.cubic),
};

// A scheduled wake can happen without a newer server update, so the tracker
// is told when one takes effect. The shell's updatedAt ticks while a run
// streams; the tracker follows it outside React.
const wakeAwareVisitShell = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get) => {
    const shell = get(environmentThreadShells.threadShellAtom(ref));
    if (shell === null) return null;
    const nowMs = Date.now();
    const wokeAt = threadWokeAt(shell, { now: new Date(nowMs).toISOString() });
    const wakeAtMs = shell.snoozedUntil == null ? NaN : Date.parse(shell.snoozedUntil);
    if (wokeAt === null && wakeAtMs > nowMs) {
      const timer = setTimeout(
        () => get.refreshSelf(),
        Math.min(wakeAtMs - nowMs + 50, 2_147_483_647),
      );
      get.addFinalizer(() => clearTimeout(timer));
    }
    return { ...shell, wokeAt };
  }).pipe(Atom.withLabel(`mobile-thread-visit-shell:${key}`));
});

// A result that lands in the background or under another screen is still unread, and its phone
// alert must go out.
function createScreenVisitTracker(screen: {
  readonly isFocused: () => boolean;
  readonly addListener: (type: "focus" | "blur", listener: () => void) => () => void;
}) {
  return createThreadVisitTracker({
    threadOpens,
    threadShellAtom: (ref) => wakeAwareVisitShell(threadKey(ref)),
    sessionGenerationAtom: environmentCatalog.sessionGenerationAtom,
    visit: threadEnvironment.visit,
    viewingAtom: Atom.make((get) => {
      const isViewed = () => screen.isFocused() && isAppActive();
      const update = () => get.setSelf(isViewed());
      get.addFinalizer(subscribeAppState(update));
      get.addFinalizer(screen.addListener("focus", update));
      get.addFinalizer(screen.addListener("blur", update));
      return isViewed();
    }).pipe(Atom.withLabel("mobile:thread-viewed")),
  });
}

// Past the composer's 180 ms height animation.
const COMPOSER_HEIGHT_SETTLE_MS = 220;
// Android's default long-press timeout, when a TextView starts its selection.
const ANDROID_LONG_PRESS_MS = 400;
const NO_WORKFLOW_AGENTS_ATOM = Atom.make(undefined);
const NO_RUN_STOP_ATOM = Atom.make<RunStopPresentation | null>(null).pipe(
  Atom.withLabel("mobile-thread-run-stop:empty"),
);
const NO_RUNNING_CAPTAIN_ATOM = Atom.make<EnvironmentThreadShell | null>(null);
const NO_REQUEST_THREADS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]);
const NOT_CATCHING_UP_ATOM = Atom.make(false).pipe(
  Atom.withLabel("mobile-thread-catching-up:empty"),
);
const EMPTY_TIMELINE_SEQUENCE_ATOM = Atom.make(0).pipe(
  Atom.withLabel("mobile-thread-timeline-sequence:empty"),
);

const selectHasCompactableMessage = (rows: ReadonlyArray<ThreadStructureVisibleTurnItem>) =>
  rows.some(
    ({ item }) =>
      item.type === "user_message" &&
      ((item.attachments?.length ?? 0) > 0 || item.text.trim().toLowerCase() !== "/compact"),
  );

/**
 * Isolated sibling that owns `isolatedTimelineVisibleTurnItemsAtom` and `buildThreadFeed` so
 * tool updates stay inside the timeline instead of cascading through `ThreadDetailScreen`,
 * its header, or `ThreadComposer`, while streamed assistant and reasoning deltas stay inside
 * their individual rows.
 */
function ThreadTimelineFeed(
  props: Omit<ComponentProps<typeof ThreadFeed>, "feed"> & {
    readonly pendingCreationMessage: QueuedThreadMessage | null;
    readonly captainWorking: boolean;
    readonly captainCounts: CaptainCounts;
  },
) {
  const { pendingCreationMessage, captainWorking, captainCounts: counts, ...feedProps } = props;
  const resolve = useMessages();
  const locale = useLocale();
  const timelineVisibleTurnItems = useTimelineVisibleTurnItems(feedProps.detailRef);
  const structure = useQuietThreadStructure(feedProps.detailRef);
  const acknowledgedMessages = useAtomValue(acknowledgedThreadMessagesAtom);
  const threadKey = scopedThreadKey(feedProps.environmentId, feedProps.threadId);
  const hasAcknowledgedForThread = acknowledgedMessages.some(
    (entry) =>
      entry.environmentId === feedProps.environmentId && entry.threadId === feedProps.threadId,
  );
  const sequence = useAtomValue(
    feedProps.detailRef === null || !hasAcknowledgedForThread
      ? EMPTY_TIMELINE_SEQUENCE_ATOM
      : environmentThreadDetails.sequenceAtom(feedProps.detailRef),
  );
  const [feedCache] = useState(createThreadFeedCache);
  const projectedMessages = structure?.projection.messages;
  const pendingCreation =
    pendingCreationMessage !== null &&
    !projectedMessages?.some((message) => message.id === pendingCreationMessage.messageId)
      ? [pendingThreadCreationMessage(pendingCreationMessage)]
      : [];
  const captain = structure?.projection.thread.captain ?? null;
  const shownTurnItems = selectCaptainConversation(timelineVisibleTurnItems, captain);
  const baseFeed = buildThreadFeed(shownTurnItems, {
    anchoredMessages: pendingCreation,
    attempts: structure?.projection.attempts,
    nodes: structure?.projection.nodes,
    cache: feedCache,
    resolve,
    locale,
  });
  const pendingAcknowledgments = selectPendingAcknowledgedMessages(acknowledgedMessages, {
    threadKey,
    queuedMessages: feedProps.queuedMessages.filter((message) => message.creation === undefined),
    sequence,
    projectedMessages,
  });
  const feed = appendAcceptedThreadMessages(
    baseFeed,
    pendingAcknowledgments,
    pendingCreation.length > 0 ? pendingCreationMessage : null,
  );
  // A message on its way is already taking the merged context along.
  const mergeBackPending =
    feedProps.queuedMessages.length === 0 &&
    pendingAcknowledgments.length === 0 &&
    hasPendingMergeBack(feedProps.threadId, structure?.projection.contextTransfers);
  const threadFeedProps = {
    ...feedProps,
    feed,
    cutOffRun: cutOffRun(
      feedProps.historyControls?.hasMoreHistory ? timelineVisibleTurnItems[0]?.item : undefined,
      structure?.projection.runs ?? [],
    ),
    mergeBackPending,
  };
  if (captain === null) return <ThreadFeed {...threadFeedProps} />;
  const status = captainStatus(
    {
      rows: timelineVisibleTurnItems,
      shown: shownTurnItems,
      sending: pendingAcknowledgments.length > 0 && captainWorking,
      working: captainWorking,
      counts,
    },
    resolve,
  );
  return (
    <ThreadFeed
      {...threadFeedProps}
      // Its turns are hidden, so the line below stands in for the feed's own working row.
      activeWorkStartedAt={null}
      runlessWorkActive={false}
      onOpenAgents={undefined}
      statusLines={[
        ...(status === null
          ? []
          : [
              {
                key: "captain",
                icon:
                  status.kind === "unanswered"
                    ? ("exclamationmark.circle" as const)
                    : status.kind === "threads" && status.needsYou
                      ? ("questionmark.circle.fill" as const)
                      : ("circle.dashed" as const),
                label: captainStatusText(status, resolve),
                active: status.kind === "working",
                attention: status.kind === "threads" && status.needsYou,
                ...(feedProps.onOpenAgents ? { onOpen: feedProps.onOpenAgents } : {}),
              },
            ]),
        ...(feedProps.statusLines ?? []),
      ]}
    />
  );
}

// Anchors, the submitted message, follow state and pending scrolls belong to
// one thread, so the body remounts when the thread changes.
export function ThreadDetailScreen(props: ThreadDetailScreenProps) {
  const [statusRequests, setStatusRequests] = useState<
    Record<string, BackgroundWorkStopRequest | undefined>
  >({});
  return (
    <ThreadDetailBody
      key={scopedThreadKey(props.environmentId, props.selectedThread.id)}
      {...props}
      statusRequests={statusRequests}
      setStatusRequests={setStatusRequests}
    />
  );
}

function ThreadDetailBody(
  props: ThreadDetailScreenProps & {
    statusRequests: Record<string, BackgroundWorkStopRequest | undefined>;
    setStatusRequests: React.Dispatch<
      React.SetStateAction<Record<string, BackgroundWorkStopRequest | undefined>>
    >;
  },
) {
  const gt = useGT();
  const messages = useMessages();
  const formattingLocale = useFormattingLocale();
  const usesNativeWorkspaceColumns = useNativeWorkspaceColumnsSupported();
  const deviceType = useDeviceType();
  const workspace = useWorkspaceTabs();
  const sidebarSearchActive =
    deviceType === "duo-unfolded" &&
    workspace?.state.tabs[workspace.state.selectedTab].searchMode === "active";
  // Keep the last input owner through keyboard dismissal, so closing sidebar
  // search cannot briefly lift the composer into the keyboard's closing frame.
  const [composerOwnsKeyboard, setComposerOwnsKeyboard] = useState(false);
  if (sidebarSearchActive && composerOwnsKeyboard) setComposerOwnsKeyboard(false);
  const navigation = useNavigation();
  const openLinkedThread = useOpenLinkedThread();
  const openInspector = useOpenThreadInspector();
  const { session: voiceInputSession, pendingSendOwnerKey } = useGlobalVoiceInput();
  const reportedModelSelection = useThreadReportedModelSelection(props.selectedThreadDetailRef);
  const deviceSupportEnabled =
    !props.draftMode && props.serverConfig?.settings.enableDeviceSupport === true;
  const devicePreviewCount = useThreadDevicePreviewCount({
    environmentId: props.environmentId,
    threadId: props.selectedThread.id,
    enabled: deviceSupportEnabled,
  });
  const openDevicePreview = () => {
    Keyboard.dismiss();
    if (
      openInspector(
        { environmentId: props.environmentId, threadId: props.selectedThread.id },
        { type: "device", environmentId: props.environmentId, threadId: props.selectedThread.id },
      )
    )
      return;
    navigation.navigate("ThreadDevicePreview", {
      environmentId: props.environmentId,
      threadId: props.selectedThread.id,
    });
  };
  const serverBrowserEnabled =
    !props.draftMode && props.serverConfig?.environment.capabilities.serverBrowser === true;
  const browserTabCount = useThreadServerBrowserTabCount({
    environmentId: props.environmentId,
    threadId: props.selectedThread.id,
    enabled: serverBrowserEnabled,
  });
  const openBrowserPreview = (tabId?: string) => {
    Keyboard.dismiss();
    navigation.navigate("ThreadBrowserPreview", {
      environmentId: props.environmentId,
      threadId: props.selectedThread.id,
      ...(tabId === undefined ? {} : { tabId }),
    });
  };
  const isKeyboardVisible = useKeyboardState((state) => state.isVisible);
  const liveKeyboardHeight = useKeyboardState((state) => state.height);
  // Android can lose IME hide callbacks on backgrounding. Quarantine translation on resume unless focused input retained its keyboard.
  const [keyboardStateSuspect, setKeyboardStateSuspect] = useState(false);
  const ownedInputFocusedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to AppState on Android to mark keyboard state suspect when the app resumes
  useEffect(() => {
    if (Platform.OS !== "android") {
      return;
    }
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        setKeyboardStateSuspect(!ownedInputFocusedRef.current);
      }
    });
    return () => {
      subscription.remove();
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the suspect flag whenever the native keyboard reports a visibility or height change
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- Any native keyboard report clears the suspect flag set when the app resumed.
    setKeyboardStateSuspect(false);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Any keyboard visibility or height report clears the suspect flag set when the app resumed.
  }, [isKeyboardVisible, liveKeyboardHeight]);
  const handleOwnedInputFocusChange = (focused: boolean) => {
    ownedInputFocusedRef.current = focused;
    if (focused) {
      if (deviceType === "duo-folded" || deviceType === "duo-unfolded")
        setComposerOwnsKeyboard(true);
      setKeyboardStateSuspect(false);
    }
  };
  const windowHeight = useWindowDimensions().height;
  const navigationHeaderHeight = useBarOverlap();
  const [screenMetrics, setScreenMetrics] = useState<NativeLayoutMetrics | null>(null);
  const columnMetrics = useNativeColumnLayoutMetrics();
  const nativeMetrics = usesNativeWorkspaceColumns ? columnMetrics : screenMetrics;
  const controlInsets = deriveBottomControlInsets(nativeMetrics);
  const selectedThreadKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
  const childThreadInputs = useChildThreadInputs({
    environmentId: props.environmentId,
    threadId: props.selectedThread.id,
  });
  const composerError = messages(
    useAtomValue(threadComposerErrorsAtom)[selectedThreadKey]?.message ?? null,
  );
  const preferences = useAtomValue(mobilePreferencesAtom);
  const toolCallVisibility = AsyncResult.isSuccess(preferences)
    ? (preferences.value.toolCallVisibility ?? "showAll")
    : "showAll";
  const foldBackgroundUpdates =
    AsyncResult.isSuccess(preferences) && preferences.value.foldBackgroundUpdates === true;
  const openAtLastUserMessage = AsyncResult.isSuccess(preferences)
    ? preferences.value.openThreadsAtLastUserMessage === true
    : false;
  const queuedCount = useThreadQueuedCount(props.selectedThreadDetailRef);
  const hasSubagents = useThreadHasSubagents(props.selectedThreadDetailRef);
  const activeAgentCount = useAtomValue(threadActiveAgentCountAtom(props.selectedThreadDetailRef));
  const workflowAgents = useAtomValue(
    props.selectedThreadDetailRef === null
      ? NO_WORKFLOW_AGENTS_ATOM
      : environmentThreadDetails.workflowAgentCountsAtom(props.selectedThreadDetailRef),
  );
  const defaultComposerEditorRef = useRef<ComposerEditorHandle>(null);
  const composerEditorRef = props.draftMode?.editorRef ?? defaultComposerEditorRef;
  const isProviderSubagent = isProviderNativeSubagentThread(props.selectedThread.source);
  const runningCaptain = useAtomValue(
    props.selectedThreadDetailRef === null
      ? NO_RUNNING_CAPTAIN_ATOM
      : runningCaptainAtom(props.selectedThreadDetailRef),
  );
  const isCaptain = props.selectedThread.captain != null;
  const captainRequestThreads = useAtomValue(
    isCaptain && props.selectedThreadDetailRef !== null
      ? captainRequestThreadsAtom(props.selectedThreadDetailRef)
      : NO_REQUEST_THREADS_ATOM,
  );
  const editingRunId = props.queuedRunEdit?.runId ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the composer editor on the next animation frame when a queued run edit starts
  useEffect(() => {
    if (editingRunId === null) return;
    const frame = requestAnimationFrame(() => composerEditorRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [editingRunId, composerEditorRef]);
  const listRef = useRef<LegendListRef>(null);
  const feedTouchStartRef = useRef<{ pageX: number; pageY: number; timestamp: number } | null>(
    null,
  );
  const feedLongPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Aborted when this thread's body unmounts, so async work started for it
  // stops touching a list or composer that now shows another thread.
  // Aborted when the screen hides or unmounts; a hidden Activity pane keeps its state but re-runs
  // effects when shown, so each show arms a fresh scope.
  const threadScope = useRef(new AbortController());
  const [composerHeight, setComposerHeight] = useState<number | null>(null);
  // The composer animates its height and reports a layout every frame. The feed follows those
  // frames on the UI thread through measureComposerOverlay; this is only an estimate, so committing
  // each frame would re-render the whole screen for the length of the animation.
  const composerHeightSettle = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveComposerHeight = useSharedValue(0);
  const handleComposerHeightChange = (height: number) => {
    liveComposerHeight.set(height);
    setComposerHeight((current) => current ?? height);
    if (composerHeightSettle.current !== null) clearTimeout(composerHeightSettle.current);
    composerHeightSettle.current = setTimeout(() => {
      composerHeightSettle.current = null;
      setComposerHeight(height);
    }, COMPOSER_HEIGHT_SETTLE_MS);
  };
  const [anchorMessageId, setAnchorMessageId] = useState<MessageId | null>(null);
  const [isAtEnd, setIsAtEnd] = useState(true);
  const [sendingWithKeyboard, setSendingWithKeyboard] = useState(false);
  if (sendingWithKeyboard && !isKeyboardVisible) setSendingWithKeyboard(false);
  const hasSidebarTabBar = useSidebarWorkspaceTabs() === "picker";
  const composerBottomInset = useComposerBottomInset();
  const composerKeyboardOffset = composerBottomInset;
  const contentPresentationKind = props.contentPresentation.kind;
  const interruptThreadTurn = useAtomCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const unsnoozeThread = useAtomCommand(threadEnvironment.unsnooze, { reportFailure: false });
  const unsettleThread = useAtomCommand(threadEnvironment.unsettle, { reportFailure: false });
  const canTriageThread = !useEnvironmentScopeDenied(
    props.environmentId,
    AuthOrchestrationOperateScope,
  );
  const visitThread = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const latestRun = props.selectedThread.latestRun;
  useFocusEffect(useCallback(() => reviewPrompt.threadShown(latestRun), [latestRun]));
  const anyRunStop = useAtomValue(
    props.selectedThreadDetailRef === null
      ? NO_RUN_STOP_ATOM
      : environmentThreadDetails.runStopAtom(props.selectedThreadDetailRef),
  );
  // A background Stop matters only while that work is still pending.
  const runStop =
    anyRunStop?.background && props.selectedThread.pendingBackgroundTasks.length === 0
      ? null
      : anyRunStop;
  const forceStopThread = useAtomCommand(orchestrationEnvironment.forceStopThread, {
    reportFailure: false,
  });
  const canForceStop =
    useAtomValue(orchestrationEnvironment.forceStopThread.permissionAtom(props.environmentId)) &&
    props.serverConfig?.environment.capabilities.threadForceStop === true;
  const [forceStoppingKey, setForceStoppingKey] = useState<string | null>(null);
  // The run that ignored Stop, so a confirmation left open cannot hit a newer run.
  const forceStop = async (runId: RunId | undefined) => {
    const threadKey = selectedThreadKey;
    setForceStoppingKey(threadKey);
    const result = await forceStopThread({
      environmentId: props.environmentId,
      input:
        runId === undefined
          ? { threadId: props.selectedThread.id }
          : { threadId: props.selectedThread.id, runId },
    });
    setForceStoppingKey((current) => (current === threadKey ? null : current));
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) Dialog.alert(gt`Could not force stop the agent`);
      return;
    }
    const others = result.value.sharedWithThreadIds.length;
    if (result.value.outcome === "releasing") {
      Dialog.alert(gt`Turn stopped; the agent is still shutting down`);
    }
    if (result.value.outcome === "shared") {
      Dialog.alert(
        gt`Turn stopped; the agent process kept running`,
        gt`${plural(
          { count: others },
          {
            "=0": "It is shared with other working threads. Stop those to free it.",
            one: part`It is shared with ${{ count: others }} working thread. Stop that thread to free it.`,
            other: part`It is shared with ${{ count: others }} working threads. Stop those to free it.`,
          },
        )}`,
      );
    }
  };
  const statusRequest = props.statusRequests[selectedThreadKey] ?? null;
  const statusPending = isBackgroundWorkStopPending(
    statusRequest,
    selectedThreadKey,
    props.selectedThread.pendingBackgroundTasks,
    useDeadlinePassed(statusRequest?.retryAt ?? null),
  );
  const [lifecycleNow, setLifecycleNow] = useState(() => new Date().toISOString());
  useFocusEffect(
    useCallback(() => {
      setLifecycleNow(new Date().toISOString());
      const timer = setInterval(() => setLifecycleNow(new Date().toISOString()), 60_000);
      return () => clearInterval(timer);
    }, []),
  );
  const configLoaded = props.serverConfig !== null;
  const snoozed = configLoaded && effectiveSnoozed(props.selectedThread, { now: lifecycleNow });
  const snoozedUntil = props.selectedThread.snoozedUntil;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- arms a timer that refreshes the lifecycle clock when the thread's snooze expires
  useEffect(() => {
    if (!snoozed || snoozedUntil === null) return;
    const timer = setTimeout(
      () => setLifecycleNow(new Date().toISOString()),
      Math.min(Math.max(0, Date.parse(snoozedUntil) - Date.now()) + 50, 2_147_483_647),
    );
    return () => clearTimeout(timer);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Re-arm if timer clamping fires before the wake time.
  }, [snoozed, snoozedUntil, lifecycleNow]);
  // The usage-limit recovery card shows this snooze and its Wake now.
  const lifecycleSnoozed =
    snoozed && !threadLimitRecoveryOwnsSnooze(props.selectedThread, Date.parse(lifecycleNow));
  const settled = configLoaded && props.selectedThread.settledOverride === "settled";
  const wokeAt = configLoaded ? threadWokeAt(props.selectedThread, { now: lifecycleNow }) : null;
  const woke = isThreadWokeUnseen({
    wokeAt,
    settled,
    lastVisitedAt: props.selectedThread.lastVisitedAt,
    latestRunCompletedAt: props.selectedThread.latestRun?.completedAt ?? null,
  });
  const runStatusAction = async (action: "stop" | "wake" | "unsettle" | "dismiss") => {
    const permitted =
      action === "wake" || action === "unsettle" ? canTriageThread : props.canOperateThread;
    if (statusPending || !permitted) return;
    const request: BackgroundWorkStopRequest = {
      threadKey: selectedThreadKey,
      taskIds:
        action === "stop"
          ? props.selectedThread.pendingBackgroundTasks.map((task) => task.taskId)
          : [],
      retryAt: null,
    };
    props.setStatusRequests((current) => ({ ...current, [request.threadKey]: request }));
    const target = {
      environmentId: props.environmentId,
      input: { threadId: props.selectedThread.id },
    };
    const result =
      action === "stop"
        ? await interruptThreadTurn(target)
        : action === "wake"
          ? await unsnoozeThread({ ...target, input: { ...target.input, reason: "user" } })
          : action === "unsettle"
            ? await unsettleThread({ ...target, input: { ...target.input, reason: "user" } })
            : await visitThread({
                ...target,
                input: { ...target.input, visitedAt: wokeAt ?? lifecycleNow },
              });
    props.setStatusRequests((current) =>
      current[request.threadKey] !== request
        ? current
        : {
            ...current,
            [request.threadKey]:
              action === "stop" && result._tag !== "Failure"
                ? { ...request, retryAt: Date.now() + BACKGROUND_WORK_STOP_RETRY_AFTER_MS }
                : undefined,
          },
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Could not update thread`,
        errorDisplayMessage(error, messages) ?? gt`Try again.`,
      );
    }
  };
  const [goalCommandPending, setGoalCommandPending] = useState(false);
  const [goalSheetThreadKey, setGoalSheetThreadKey] = useState<string | null>(null);
  const runGoalCommand = async (command: string) => {
    if (goalCommandPending || !props.canOperateThread) return;
    setGoalCommandPending(true);
    // No `finally`: React Compiler cannot lower it.
    try {
      await props.onSendCommand(command);
    } catch (error) {
      Dialog.alert(
        gt`Could not update goal`,
        error instanceof Error ? error.message : gt`Try again.`,
      );
    }
    setGoalCommandPending(false);
  };
  const tasks = props.selectedThread.pendingBackgroundTasks;
  const { userAction, background } = splitPendingBackgroundWork(tasks, messages);
  const extensionStatus = props.extensionStatuses?.length
    ? {
        label: `Pi · ${props.extensionStatuses.map((status) => status.text).join(" · ")}`,
        onPress: () =>
          Dialog.alert("Pi", props.extensionStatuses?.map((status) => status.text).join("\n\n")),
      }
    : null;
  // One Stop interrupts the whole run, so only one line offers it.
  const workLine = (
    key: "user-action" | "background",
    work: typeof background,
    showStop: boolean,
  ): ThreadStatusLineModel | null => {
    if (work === null || contentPresentationKind !== "ready") return null;
    return {
      key,
      icon: key === "user-action" ? "user.exclamation" : work.waiting ? "person.2" : "terminal",
      label: work.title,
      // The user's title already names its tasks.
      accessibilityLabel:
        key === "user-action"
          ? work.title
          : `${work.title}: ${compactBackgroundWorkLabels(work.items, messages)
              .map((item) => item.label)
              .join(", ")}`,
      onOpen: () => {
        Keyboard.dismiss();
        props.onCloseBackground?.();
        navigation.navigate("ThreadBackgroundWork", {
          environmentId: props.environmentId,
          threadId: props.selectedThread.id,
        });
      },
      action: showStop
        ? {
            label: statusPending ? gt`Stopping...` : gt({ context: "verb, button" })`Stop`,
            accessibilityLabel: gt`Stop background work`,
            disabled: !props.canOperateThread || statusPending,
            onPress: () => void runStatusAction("stop"),
          }
        : undefined,
    };
  };
  // The background line shows only while its toggle is on; the user's line always shows.
  const backgroundLine = props.onCloseBackground ? workLine("background", background, true) : null;
  const userActionLine = workLine("user-action", userAction, backgroundLine === null);
  const lifecycleLine = ((): ThreadStatusLineModel | null => {
    if (contentPresentationKind !== "ready" || !(lifecycleSnoozed || settled || woke)) return null;
    const actionLabel = lifecycleSnoozed
      ? gt`Wake now`
      : settled
        ? gt({ context: "verb, thread action" })`Un-settle`
        : gt`Dismiss`;
    return {
      key: "lifecycle",
      icon: settled && !lifecycleSnoozed ? "checkmark.circle" : "alarm",
      label: lifecycleSnoozed
        ? (snoozeRemainingLabel(snoozedUntil, { now: lifecycleNow }, messages) ??
          gt({ context: "thread state" })`Snoozed`)
        : settled
          ? gt({ context: "thread state" })`Settled`
          : gt`Woke from snooze`,
      action: {
        label: statusPending
          ? lifecycleSnoozed
            ? gt`Waking...`
            : settled
              ? gt`Un-settling...`
              : gt`Dismissing...`
          : actionLabel,
        accessibilityLabel: actionLabel,
        disabled:
          !(lifecycleSnoozed || settled ? canTriageThread : props.canOperateThread) ||
          statusPending,
        onPress: () =>
          void runStatusAction(lifecycleSnoozed ? "wake" : settled ? "unsettle" : "dismiss"),
      },
    };
  })();
  const statusLines = [userActionLine, lifecycleLine].filter((line) => line !== null);
  const goalPresentation =
    props.selectedThread.goal !== null && contentPresentationKind === "ready"
      ? presentProviderGoal(
          props.selectedThread.goal,
          props.activeThreadBusy,
          messages,
          formattingLocale,
        )
      : null;
  const goalControls =
    props.selectedThread.goal !== null
      ? providerGoalControls({
          goal: props.selectedThread.goal,
          driver: props.serverConfig?.providers.find(
            (provider) => provider.instanceId === props.selectedThread.modelSelection.instanceId,
          )?.driver,
          busy: props.activeThreadBusy,
        })
      : null;
  const goalActionsDisabled = !props.canOperateThread || goalCommandPending;
  const canClearGoal = goalControls?.canClear ?? false;
  const canResumeGoal = goalControls?.canResume ?? false;
  if (
    goalSheetThreadKey !== null &&
    (goalPresentation === null || goalSheetThreadKey !== selectedThreadKey)
  ) {
    setGoalSheetThreadKey(null);
  }
  const goalSheetOpen = goalSheetThreadKey === selectedThreadKey && goalPresentation !== null;
  const floatingStatus = ((): FloatingWorkingStatus | null => {
    const connectionStatus = connectionFloatingStatus(
      {
        connectionError: props.connectionError,
        connectionState: props.connectionStateLabel,
        environmentLabel: props.environmentLabel,
        onReconnect: props.onReconnectEnvironment,
      },
      messages,
    );
    if (connectionStatus !== null && !props.draftMode) {
      return connectionStatus;
    }
    // Before the request check: an agent stuck on an approval may also ignore Stop.
    if (runStop !== null && contentPresentationKind === "ready") {
      const unresponsive = runStop.state === "unresponsive";
      return {
        kind: "stop",
        unresponsive,
        label: unresponsive ? gt`Not responding to Stop` : gt`Stopping…`,
        action:
          unresponsive && canForceStop
            ? {
                label:
                  forceStoppingKey === selectedThreadKey ? gt`Force stopping...` : gt`Force stop`,
                accessibilityLabel: gt`Force stop the agent`,
                disabled: forceStoppingKey === selectedThreadKey,
                onPress: () =>
                  Dialog.confirm({
                    title: gt`Force stop the agent?`,
                    message: gt`It has not answered Stop. Force stop ends the turn and kills the agent's processes, unless other working threads share them.`,
                    confirmText: gt`Force stop`,
                    destructive: true,
                    onConfirm: () => void forceStop(runStop.runId),
                  }),
              }
            : null,
      };
    }
    if (props.activePendingApproval !== null || props.activePendingUserInput !== null) {
      return null;
    }
    if (props.creationState?.kind === "preparing") {
      // The feed shows worktree setup in place, so only a plain start needs the pill.
      if (props.worktreeSetup || props.creationState.preparingWorktree) return null;
      return { kind: "preparing", label: gt`Starting…` };
    }
    if (props.creationState?.kind === "failed") {
      return null;
    }
    const childInput = childThreadInputs[0];
    // A captain's card above the composer already shows what its threads ask.
    if (childInput && !isCaptain && contentPresentationKind === "ready") {
      return {
        kind: "child-input",
        label: childThreadInputsTitle(childThreadInputs, messages),
        accessibilityLabel: childInput.hasPendingApprovals
          ? gt`Open approval from ${{ title: childInput.title }}`
          : gt`Open question from ${{ title: childInput.title }}`,
        onPress: () => {
          Keyboard.dismiss();
          openLinkedThread({ environmentId: childInput.environmentId, threadId: childInput.id });
        },
      };
    }
    if (goalPresentation !== null) {
      const goalAction = (
        label: string,
        accessibilityLabel: string,
        command: string,
      ): FloatingStatusAction => ({
        label,
        accessibilityLabel,
        disabled: goalActionsDisabled,
        onPress: () => void runGoalCommand(command),
      });
      const goalActions = [
        ...(canResumeGoal ? [goalAction(gt`Resume`, gt`Resume goal`, "/goal resume")] : []),
        ...(canClearGoal ? [goalAction(gt`Clear`, gt`Clear goal`, "/goal clear")] : []),
      ];
      return {
        kind: "goal",
        label: goalPresentation.title,
        usage: goalPresentation.usage,
        objective: goalPresentation.objective,
        accessibilityLabel:
          goalPresentation.usage === null
            ? `${goalPresentation.title}: ${goalPresentation.objective}`
            : `${goalPresentation.title}, ${goalPresentation.usage}: ${goalPresentation.objective}`,
        onPress: () => {
          Keyboard.dismiss();
          setGoalSheetThreadKey(selectedThreadKey);
        },
        actions: goalActions,
      };
    }
    if (extensionStatus !== null && contentPresentationKind === "ready") {
      return { kind: "extension", ...extensionStatus };
    }
    return null;
  })();
  const showWorkingControl = floatingStatus !== null;
  const showFloatingStatus =
    showWorkingControl || queuedCount > 0 || devicePreviewCount > 0 || browserTabCount > 0;
  const selectedThreadFeed = props.selectedThreadFeed;
  const rowsRef = selectedThreadFeed === undefined ? props.selectedThreadDetailRef : null;
  // A palette message result opens the thread at that message: earlier
  // history loads until the message is in the feed, which then scrolls to it.
  const jumpMessageId = useSyncExternalStore(subscribeThreadMessageJump, () =>
    pendingThreadMessageJump(selectedThreadKey),
  );
  const selectJumpMessageInRows = useMemo(
    () => (rows: ReadonlyArray<ThreadStructureVisibleTurnItem>) =>
      rows.some(({ item }) => {
        if (item.type === "user_message" || item.type === "assistant_message") {
          return item.messageId === jumpMessageId;
        }
        return (
          String(item.id) === String(jumpMessageId) &&
          (item.type === "proposed_plan" ||
            (item.type === "dynamic_tool" &&
              item.status === "completed" &&
              (sentMessageFromToolItem(item) !== undefined ||
                htmlRenderFromToolItem(item) !== undefined)))
        );
      }),
    [jumpMessageId],
  );
  const jumpMessageInRows = useQuietVisibleTurnItemsValue(
    jumpMessageId === null ? null : rowsRef,
    selectJumpMessageInRows,
  );
  const jumpMessageLoaded =
    jumpMessageId !== null &&
    (selectedThreadFeed !== undefined
      ? selectedThreadFeed.some((entry) => threadFeedEntryMatchesSource(entry, jumpMessageId))
      : props.pendingCreationMessage?.messageId === jumpMessageId || jumpMessageInRows);
  const historyForJump = props.historyControls;
  // History down to the message in one request; another page if it is not
  // there yet.
  const loadEarlierForJump = useEffectEvent(() => {
    if (jumpMessageId !== null) historyForJump?.onLoadThrough(jumpMessageId);
  });
  // A message the feed lacks is above its top, in a gap an earlier jump left, or inside a deferred turn.
  const jumpHistoryUnloaded =
    historyForJump !== undefined &&
    (historyForJump.hasMoreHistory ||
      historyForJump.gaps.length > 0 ||
      historyForJump.hasDeferredTurnWork);
  // Read only for a jump, so a plain open does not render again when its sync answers.
  const catchingUp = useAtomValue(
    jumpMessageId === null || props.selectedThreadDetailRef === null
      ? NOT_CATCHING_UP_ATOM
      : environmentThreadDetails.catchingUpAtom(props.selectedThreadDetailRef),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- requests earlier history from the server until the jump target message loads, or ends the jump
  useEffect(() => {
    if (jumpMessageId === null || jumpMessageLoaded || contentPresentationKind !== "ready") return;
    if (historyForJump?.loading) return;
    if (!jumpHistoryUnloaded || historyForJump?.error !== null) {
      // The message can be newer than the saved copy on screen, so let the thread catch up first.
      if (catchingUp) return;
      finishThreadMessageJump(selectedThreadKey);
      return;
    }
    loadEarlierForJump();
  }, [
    catchingUp,
    contentPresentationKind,
    historyForJump?.error,
    historyForJump?.loading,
    jumpHistoryUnloaded,
    jumpMessageId,
    jumpMessageLoaded,
    selectedThreadKey,
  ]);
  const canRunThreadCommand =
    !props.draftMode &&
    props.canOperateThread &&
    props.queuedRunEdit === null &&
    props.activePendingApproval === null &&
    props.activePendingUserInput === null;
  const { fork, busy: forking } = useForkFromRun(props.environmentId, props.selectedThread.title);
  const forkTargetAtom = environmentThreadDetails.latestForkTargetAtom(
    canRunThreadCommand ? props.selectedThreadDetailRef : null,
  );
  const forkTarget = useAtomValue(forkTargetAtom);
  const forkLatest = async (consumeCommand: () => boolean) => {
    const stillOnSourcePage = watchShownPage();
    const target = await resolveLatestForkTarget(
      appAtomRegistry,
      forkTargetAtom,
      threadEnvironment.loadEarlierHistory,
    );
    if (
      !stillOnSourcePage() ||
      !props.selectedThreadDetailRef ||
      getQueuedRunEdit(selectedThreadKey)
    )
      return;
    const pending = appAtomRegistry.get(
      environmentThreadDetails.pendingRequestsAtom(props.selectedThreadDetailRef),
    );
    const questions = pending?.userInputs ?? [];
    const blocking = props.selectedThread.captain ? composerQuestions(questions) : questions;
    if (pending?.approvals.length || blocking.length) return;
    if (!target) Dialog.alert(messages(FORK_UNAVAILABLE));
    else if (consumeCommand()) fork(target);
  };
  const captainsEnabled = props.serverConfig?.settings.captainsEnabled === true;
  const captainDraftKey =
    props.draftMode && captainsEnabled ? (props.composerDraftKey ?? null) : null;
  const startsAsCaptain = useComposerDraftSettings(captainDraftKey).captain === true;
  const becomeCaptain =
    captainDraftKey !== null
      ? startsAsCaptain
        ? undefined
        : () => updateComposerDraftSettings(captainDraftKey, { captain: true })
      : canRunThreadCommand && captainMenuState(props.selectedThread, captainsEnabled) === false
        ? () => void setThreadCaptain(props.selectedThread, true, messages)
        : undefined;
  const freshSessionAvailable =
    canRunThreadCommand &&
    props.selectedThread.latestRun != null &&
    props.serverConfig?.environment.capabilities.freshContext === true;
  const rowsHaveCompactableMessage = useQuietVisibleTurnItemsValue(
    rowsRef,
    selectHasCompactableMessage,
  );
  const hasCompactableConversation =
    (selectedThreadFeed !== undefined
      ? selectedThreadFeed.some(
          (entry) =>
            entry.type === "message" &&
            entry.message.role === "user" &&
            ((entry.message.attachments?.length ?? 0) > 0 ||
              entry.message.text.trim().toLowerCase() !== "/compact"),
        )
      : rowsHaveCompactableMessage) ||
    (props.historyControls?.hasMoreHistory === true &&
      props.selectedThread.latestUserMessageAt !== null);
  const composerOverlapHeight =
    composerHeight ??
    COMPOSER_COLLAPSED_CHROME +
      (!isProviderSubagent && (deviceType === "pad" || hasSidebarTabBar) ? 14 : 0) +
      composerBottomInset;
  // The last collapse toggle; it only applies to the request it was made on.
  const [userInputToggle, setUserInputToggle] = useState<{
    readonly requestId: RuntimeRequestId;
    readonly collapsed: boolean;
  } | null>(null);
  const activeUserInputRequestId = props.activePendingUserInput?.requestId ?? null;
  const questionInFlow = Platform.OS === "android" && activeUserInputRequestId !== null;
  const composerSlotHidden =
    activeUserInputRequestId !== null ||
    props.creationState?.kind === "failed" ||
    threadHandoffClosesComposer(props.selectedThread.handoff);
  const pendingMessageEditBlocked =
    composerSlotHidden ||
    queuedRunEditBlockedReason(
      { openQuestionCount: activeUserInputRequestId === null ? 0 : 1 },
      messages,
    ) !== null;
  const [usageLimitsPanel, setUsageLimitsPanel] = useState<{
    readonly key: string;
    readonly threadKey: string;
    readonly now: number;
  } | null>(null);
  // Approval/question identity invalidates quota: answering on any client resumes spending.
  const usageLimitsKey = [
    selectedThreadKey,
    props.selectedThread.modelSelection.instanceId,
    props.selectedThread.latestRun?.runId ?? "",
    props.activePendingApproval?.requestId ?? props.activePendingUserInput?.requestId ?? "",
  ].join(":");
  if (usageLimitsPanel !== null && usageLimitsPanel.key !== usageLimitsKey) {
    setUsageLimitsPanel(null);
  }
  const usageLimitsReport =
    usageLimitsPanel !== null && usageLimitsPanel.key === usageLimitsKey
      ? collectProviderUsageLimits(
          props.selectedThread.modelSelection.instanceId,
          props.serverConfig?.providers ?? [],
          props.serverConfig?.usageLimitSources ?? [],
          usageLimitsPanel.now,
          props.selectedThread.modelSelection.model,
        )
      : null;
  const showUsageLimits = (report: UsageLimitsReport | null) =>
    setUsageLimitsPanel(
      report === null
        ? null
        : {
            key: usageLimitsKey,
            threadKey: selectedThreadKey,
            now: Date.parse(report.createdAt),
          },
    );
  const dismissUsageLimits = () => setUsageLimitsPanel(null);
  // Late sends clear only their originating thread's limits panel.
  const clearUsageLimitsFor = (threadKey: string) =>
    setUsageLimitsPanel((current) =>
      current !== null && current.threadKey === threadKey ? null : current,
    );
  const userInputToggled =
    userInputToggle !== null && userInputToggle.requestId === activeUserInputRequestId;
  const userInputCollapsed = userInputToggled && userInputToggle.collapsed;
  // A height React sets from keyboard state lags the sticky translation by a Yoga pass and
  // flashes over the nav header on the way up, so the usage panel reserves the keyboard instead.
  const [lastKnownKeyboardHeight, setLastKnownKeyboardHeight] = useState(0);
  if (liveKeyboardHeight > 0 && liveKeyboardHeight !== lastKnownKeyboardHeight) {
    setLastKnownKeyboardHeight(liveKeyboardHeight);
  }
  const reservedKeyboardHeight =
    lastKnownKeyboardHeight > 0 ? lastKnownKeyboardHeight : ESTIMATED_KEYBOARD_HEIGHT;
  // Waiting for a visibility render misses the first keyboard frames.
  const keyboardStickyEnabled =
    Platform.OS === "ios"
      ? deviceType !== "duo-unfolded" || (composerOwnsKeyboard && !sidebarSearchActive)
      : !keyboardStateSuspect;
  const estimatedOverlayHeight = composerOverlapHeight;
  const contentInsetEndAdjustment = useSharedValue(estimatedOverlayHeight);
  const composerOverlayRef = useAnimatedRef<Animated.View>();
  const composerRowRef = useAnimatedRef<Animated.View>();
  // Null until the composer publishes it, which can be after the overlay's first layout.
  const composerRowHeight = useSharedValue<number | null>(null);
  // Android lays the screen out below its opaque header and reports a zero
  // header height, so the window height overstates the room by the header.
  const [screenHeight, setScreenHeight] = useState<number | null>(null);
  const [screenWidth, setScreenWidth] = useState<number | null>(null);
  const handleScreenLayout = (event: LayoutChangeEvent) => {
    setScreenHeight(event.nativeEvent.layout.height);
    const width = Math.round(event.nativeEvent.layout.width);
    setScreenWidth((current) =>
      current !== null && Math.abs(current - width) <= 1 ? current : width,
    );
  };
  const screenAreaHeight = screenHeight ?? windowHeight;
  const draftViewportHeight = screenAreaHeight - navigationHeaderHeight - liveKeyboardHeight;
  const { height: keyboardTranslation, progress: keyboardProgress } =
    useReanimatedKeyboardAnimation();
  // Match KeyboardStickyView's translation so the menu stays below the header as the keyboard moves.
  const commandMenuStyle = useAnimatedStyle(() => {
    const keyboardOffset = keyboardStickyEnabled
      ? keyboardTranslation.value + keyboardProgress.value * composerKeyboardOffset
      : 0;
    const composerTop =
      screenAreaHeight + keyboardOffset - controlInsets.bottom - liveComposerHeight.value;
    return { maxHeight: Math.max(0, composerTop - navigationHeaderHeight - 12) };
  });
  // A send keeps the JS thread busy, so the composer's layout events arrive late, and the feed
  // caught up on its collapse in one jump after the keyboard had closed. Follow the editor row's
  // animated height on the UI thread instead; it leads the measured layout by a frame.
  const measureComposerOverlay = () => {
    "worklet";
    const overlay = measure(composerOverlayRef);
    if (overlay === null) return;
    const row = measure(composerRowRef);
    const rowHeight = composerRowHeight.get();
    contentInsetEndAdjustment.set(
      overlay.height + (row === null || rowHeight === null ? 0 : rowHeight - row.height),
    );
  };
  useAnimatedReaction(
    () => composerRowHeight.get(),
    (height, previous) => {
      if (!questionInFlow && previous !== null && height !== previous) measureComposerOverlay();
    },
    [questionInFlow],
  );
  // An in-flow question shares the room above it with the floating control.
  const inFlowControlReserve =
    questionInFlow && showFloatingStatus ? FLOATING_WORKING_CONTROL_COVERAGE : 0;
  // The question card reads the keyboard frame on the UI thread, in the same frame the sticky
  // view translates, so it gets the full height while the keyboard is closed and never crosses
  // the header while the keyboard moves.
  const pendingUserInputMaxHeight = useDerivedValue(() =>
    derivePendingUserInputMaxHeight({
      windowHeight: screenAreaHeight,
      keyboardHeight: keyboardStickyEnabled ? -keyboardTranslation.value : 0,
      navigationHeaderHeight,
      composerOverlapHeight: composerBottomInset + inFlowControlReserve,
      // Reserved even while no control shows: resizing when scroll-to-end appears could loop.
      growthReserve:
        activeUserInputRequestId !== null
          ? FLOATING_WORKING_CONTROL_COVERAGE - inFlowControlReserve + controlInsets.bottom
          : null,
    }),
  );
  // A question pads itself clear of the bottom inset, below the card's own height limit.
  const questionBottomInset = activeUserInputRequestId !== null ? composerBottomInset : 0;
  const composerPanelsHeightStyle = useAnimatedStyle(() => ({
    maxHeight: pendingUserInputMaxHeight.value + questionBottomInset,
    flexGrow: 0,
  }));
  // Questions overlay the composer on iOS; an approval sits above it, so it gives up its height.
  const approvalHeightStyle = useAnimatedStyle(() => ({
    maxHeight: derivePendingUserInputMaxHeight({
      windowHeight: screenAreaHeight,
      keyboardHeight: keyboardStickyEnabled ? -keyboardTranslation.value : 0,
      navigationHeaderHeight,
      composerOverlapHeight,
      growthReserve: null,
    }),
    flexGrow: 0,
  }));
  // The usage panel stacks with the composer and any approval card, so it gets
  // whatever room they leave below the header. Measured only while it is open
  // so typing in the composer does not re-render the screen.
  const usageLimitsOpen = usageLimitsReport !== null && activeUserInputRequestId === null;
  const [usageLimitsLayout, setUsageLimitsLayout] = useState({ overlay: 0, panel: 0 });
  const handleComposerOverlayLayout = (event: LayoutChangeEvent) => {
    if (!questionInFlow) scheduleOnUI(measureComposerOverlay);
    if (!usageLimitsOpen) return;
    const overlay = event.nativeEvent.layout.height;
    setUsageLimitsLayout((current) =>
      current.overlay === overlay ? current : { ...current, overlay },
    );
  };
  const handleUsageLimitsLayout = (event: LayoutChangeEvent) => {
    const panel = event.nativeEvent.layout.height;
    setUsageLimitsLayout((current) => (current.panel === panel ? current : { ...current, panel }));
  };
  const overlayBesideUsageLimits =
    usageLimitsLayout.overlay > 0
      ? usageLimitsLayout.overlay - usageLimitsLayout.panel
      : composerOverlapHeight;
  // The floor keeps the close row on screen when the stack below leaves no room at all.
  const usageLimitsMaxHeight = Math.max(
    USAGE_LIMITS_PANEL_MIN_HEIGHT,
    Math.min(
      Math.round(screenAreaHeight * 0.4),
      screenAreaHeight -
        navigationHeaderHeight -
        reservedKeyboardHeight -
        overlayBesideUsageLimits -
        USAGE_LIMITS_PANEL_GAP * 2,
    ),
  );
  // A toggle animates the card; a new request starts expanded at once.
  const userInputMotion = !userInputToggled
    ? "fresh"
    : userInputCollapsed
      ? "collapsed"
      : "expanded";
  const userInputCardProgress = useDerivedValue<number>(
    () =>
      userInputMotion === "fresh"
        ? 1
        : withTiming(userInputMotion === "collapsed" ? 0 : 1, USER_INPUT_TOGGLE_TIMING),
    [userInputMotion],
  );
  // Collapsing the inset is instant: the sinking card still covers the strip
  // being revealed, and animating the inset downward drifted the short-content
  // end anchor.
  const userInputInsetProgress = useDerivedValue<number>(() => {
    if (userInputMotion === "collapsed") return 0;
    return userInputMotion === "fresh" ? 1 : withTiming(1, USER_INPUT_TOGGLE_TIMING);
  }, [userInputMotion]);
  const userInputCardCoverage = useSharedValue(0);
  // The control already sits above every panel row, so it lifts only by how far the iOS card rises past the top of the panels.
  const userInputPanelsTop = useSharedValue(0);
  const userInputCardTop = useSharedValue(0);
  const composerPopoverHeight = useSharedValue(0);
  const { freeze, scrollMessageToEnd } = useKeyboardScrollToEnd({ listRef });
  const reduceMotion = useReducedMotion();
  const floatingCoverageTarget = showFloatingStatus ? FLOATING_WORKING_CONTROL_COVERAGE : 0;
  const floatingControlCoverage = useDerivedValue(
    () => withTiming(floatingCoverageTarget, { duration: 180, reduceMotion: ReduceMotion.System }),
    [floatingCoverageTarget],
  );
  const userInputCoverageApplies = Platform.OS === "ios" && activeUserInputRequestId !== null;
  const questionStatusSpace = useAnimatedStyle(() => ({ height: floatingControlCoverage.value }));
  const combinedContentInsetEndAdjustment = useSharedValue(estimatedOverlayHeight);
  useAnimatedReaction(
    () =>
      questionInFlow
        ? 0
        : contentInsetEndAdjustment.value +
          // The feed's last row keeps a gap above the composer; the status row grows from it.
          Math.max(FEED_END_GAP, floatingControlCoverage.value) +
          (userInputCoverageApplies
            ? userInputInsetProgress.value * userInputCardCoverage.value
            : 0),
    (value) => {
      combinedContentInsetEndAdjustment.set(value);
    },
    [questionInFlow, userInputCoverageApplies],
  );
  const composerPopoverLift = useDerivedValue(() =>
    withTiming(
      !composerSlotHidden && composerPopoverHeight.value > 0 ? composerPopoverHeight.value + 8 : 0,
      { duration: 180, easing: Easing.out(Easing.cubic), reduceMotion: ReduceMotion.System },
    ),
  );
  const floatingControlLift = useDerivedValue(
    () =>
      Math.max(
        userInputCoverageApplies
          ? userInputCardProgress.value * userInputCardCoverage.value -
              userInputPanelsTop.value -
              userInputCardTop.value
          : 0,
        composerPopoverLift.value,
      ),
    [userInputCoverageApplies],
  );
  // A jump this thread never reached lets go when it closes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts the thread scope, clears its timers and ends a pending message jump when the thread changes
  useEffect(() => {
    if (threadScope.current.signal.aborted) threadScope.current = new AbortController();
    const scope = threadScope.current;
    return () => {
      scope.abort();
      if (composerHeightSettle.current !== null) clearTimeout(composerHeightSettle.current);
      finishThreadMessageJump(selectedThreadKey);
    };
  }, [selectedThreadKey]);
  const handleToggleUserInputCollapsed = () => {
    if (activeUserInputRequestId === null) {
      return;
    }
    if (userInputCollapsed) {
      setUserInputToggle({ requestId: activeUserInputRequestId, collapsed: false });
    } else {
      Keyboard.dismiss();
      setUserInputToggle({ requestId: activeUserInputRequestId, collapsed: true });
    }
  };
  const showContent = props.showContent ?? true;
  const layoutVariant = props.layoutVariant ?? "compact";
  const isSplitLayout = layoutVariant !== "compact";
  const contentMaxWidth =
    Platform.OS === "android"
      ? ANDROID_READING_MAX_WIDTH
      : isSplitLayout
        ? CHAT_CONTENT_MAX_WIDTH
        : undefined;
  const providerSubagentProvider = props.serverConfig?.providers.find(
    (provider) => provider.instanceId === props.selectedThread.modelSelection.instanceId,
  );
  const providerSubagentModelSlug = providerSubagentProvider
    ? resolveSelectableModel(
        providerSubagentProvider.driver,
        props.selectedThread.modelSelection.model,
        providerSubagentProvider.models,
      )
    : null;
  const providerSubagentCatalogModel = providerSubagentProvider?.models.find(
    (model) => model.slug === providerSubagentModelSlug,
  );
  const workspaceContentWidth = useWorkspaceContentWidth();
  // Clearing animated width can retain the unfolded width after Android resumes folded.
  const composerWidthStyle = useAnimatedStyle(() =>
    isSplitLayout && workspaceContentWidth !== null
      ? {
          width: Math.max(
            0,
            workspaceContentWidth.value - controlInsets.left - controlInsets.right,
          ),
          right: undefined,
        }
      : { width: "auto", right: controlInsets.right },
  );
  // A native column resizes the screen before JS hears of it. The feed and the composer take the
  // measured width in one render, so they change size together rather than the composer first.
  const columnWidth = usesNativeWorkspaceColumns && isSplitLayout ? screenWidth : null;
  const columnComposerWidthStyle =
    columnWidth === null
      ? null
      : { width: Math.max(0, columnWidth - controlInsets.left - controlInsets.right) };
  const selectedInstanceId = props.selectedThread.modelSelection.instanceId;
  const retainedSkillMentions = useAtomValue(
    serverEnvironment.skillMentionsAtom(props.environmentId),
  );
  const selectedProviderSkills = (() => {
    const provider = props.serverConfig?.providers.find(
      (candidate) => candidate.instanceId === selectedInstanceId,
    );
    return provider
      ? resolveProviderMentionSkillsForCwd(
          provider,
          props.threadCwd ?? props.projectWorkspaceRoot,
          retainedSkillMentions,
        )
      : [];
  })();

  const currentPendingApprovals = () =>
    props.selectedThreadDetailRef === null
      ? []
      : (appAtomRegistry.get(
          environmentThreadDetails.pendingRequestsAtom(props.selectedThreadDetailRef),
        )?.approvals ?? []);
  const handleSendMessage = async (
    followUp?: ActiveTurnComposerAction,
    stillSendable?: () => boolean,
  ) => {
    const scope = threadScope.current.signal;
    const targetThreadKey = selectedThreadKey;
    const hasUserMessage =
      selectedThreadFeed !== undefined
        ? selectedThreadFeed.some(
            (entry) => entry.type === "message" && entry.message.role === "user",
          )
        : props.pendingCreationMessage != null ||
          (props.selectedThreadDetailRef !== null &&
            appAtomRegistry
              .get(
                environmentThreadDetails.quietVisibleTurnItemsAtom(props.selectedThreadDetailRef),
              )
              .some(({ item }) => item.type === "user_message"));
    // Runs only once the send path has validated the draft and is about to deliver it, so an
    // empty submit, a queued-message edit, or `/feedback` leaves approvals alone.
    const approvalsToDecline = props.activePendingApprovals;
    const declineBeforeDispatch =
      approvalsToDecline.length > 0 && props.activePendingUserInput === null
        ? async (text: string, hasAttachmentsOrContext: boolean) => {
            if (scope.aborted || stillSendable?.() === false || props.respondingApprovalId !== null)
              return false;
            const feedbackTarget = approvalsToDecline[0];
            if (feedbackTarget?.supportsFeedback) {
              if (hasAttachmentsOrContext) {
                Dialog.alert(
                  gt`Approval feedback`,
                  gt`Send approval feedback without attachments or added context.`,
                );
                return false;
              }
              return (await sendApprovalFeedback(feedbackTarget, text, props.onRespondToApproval))
                ? ("responded" as const)
                : false;
            }
            return (
              props.respondingApprovalId === null &&
              (await declinePendingApprovals(approvalsToDecline, props.onRespondToApproval)) &&
              !scope.aborted &&
              // A draft edited or pasted into during the decline isn't what the user sent.
              stillSendable?.() !== false &&
              // An approval that arrived during the decline would block the redirect; the draft
              // stays so the next send declines it too.
              !currentPendingApprovals().some(
                (approval) =>
                  !approvalsToDecline.some((declined) => declined.requestId === approval.requestId),
              )
            );
          }
        : undefined;
    let dismissingKeyboard = false;
    const messageId = await props.onSendMessage(followUp, declineBeforeDispatch, () => {
      if (
        scope.aborted ||
        Platform.OS !== "ios" ||
        !hasUserMessage ||
        !isAtEnd ||
        !KeyboardController.isVisible()
      )
        return;
      setSendingWithKeyboard(true);
      dismissingKeyboard = true;
    });
    if (messageId === null || scope.aborted) {
      return messageId;
    }

    clearUsageLimitsFor(targetThreadKey);

    const nextAnchorMessageId = resolveThreadFeedSubmissionAnchor({
      currentAnchorMessageId: anchorMessageId,
      submittedMessageId: messageId,
      hasStartedTurn: props.selectedThread.latestRun !== null,
      hasUserMessage,
      queuedMessageCount: props.selectedThreadQueueCount,
      deliveryDeferred: props.connectionStateLabel !== "connected",
    });
    setAnchorMessageId(nextAnchorMessageId);
    if (!dismissingKeyboard) composerEditorRef.current?.blur();
    const followSubmission =
      contentPresentationKind === "ready" &&
      (dismissingKeyboard || nextAnchorMessageId === messageId);
    if (dismissingKeyboard || followSubmission) {
      // Commit the optimistic row before UIKit chooses the closing scroll offset.
      requestAnimationFrame(() => {
        if (scope.aborted) return;
        // Scrolling freezes the keyboard inset, so wait until dismissal has removed it.
        void KeyboardController.dismiss()
          .then(() => {
            if (!followSubmission || scope.aborted) return;
            return scrollMessageToEnd({ animated: !reduceMotion, closeKeyboard: false });
          })
          .catch(() => {
            if (!scope.aborted) freeze.set(false);
          });
      });
    }
    return messageId;
  };

  const handleEditPendingMessage = async (message: QueuedThreadMessage) => {
    if (pendingMessageEditBlocked) return;
    const scope = threadScope.current.signal;
    const edited = await settlePromise(() => editPendingThreadMessage(message));
    if (AsyncResult.isFailure(edited)) {
      const error = squashAtomCommandFailure(edited);
      Dialog.alert(
        gt`Could not edit message`,
        errorDisplayMessage(error, messages) ?? gt`Please try again.`,
      );
      return;
    }
    if (
      edited.value &&
      !scope.aborted &&
      selectedThreadKey === scopedThreadKey(message.environmentId, message.threadId)
    ) {
      composerEditorRef.current?.focus();
    }
  };

  const collapseComposer = () => {
    composerEditorRef.current?.blur();
  };

  const bodyIsFocused = useIsFocused();
  const latestCitation = useAtomValue(freshCitationAtom);
  // A full-screen preview cites before it closes, and a sheet can only open on the screen in front.
  const freshCitation =
    bodyIsFocused && latestCitation?.draftKey === props.composerDraftKey ? latestCitation : null;
  const canCiteInThread =
    props.composerDraftKey !== null &&
    !isProviderSubagent &&
    !composerSlotHidden &&
    !props.draftMode?.interactionLocked;
  const canCiteAssistantText =
    canCiteInThread && !props.isSavingQueuedEdit && pendingSendOwnerKey !== props.composerDraftKey;
  const handleCiteAssistantText = useStableCallback<Parameters<CiteAssistantText>, boolean>(
    (citation) => {
      if (!canCiteAssistantText || props.composerDraftKey === null) return false;
      if (citeInDraft(props.composerDraftKey, citation)) return true;
      Dialog.alert(
        gt`Could not add quote`,
        gt`This quote would make the message too long to send. Shorten the draft or select less text.`,
      );
      return false;
    },
  );

  // Rewrites the just-cited chip in place, unless the draft changed under it.
  const replaceFreshCitation = (fresh: FreshCitation, next: string) => {
    const { text } = getComposerDraftSnapshot(fresh.draftKey);
    const start = freshCitationStart(text, fresh);
    if (start === null) return;
    const updated = text.slice(0, start) + next + text.slice(start + fresh.source.length);
    // A paste can land after the sheet last checked the limit.
    if (!assistantCitationDraftWithinLimit(updated)) {
      Dialog.alert(
        gt`Could not update quote`,
        gt`This comment would make the message too long to send. Shorten the comment or draft.`,
      );
      return;
    }
    // After the space inserted with the chip.
    const cursor = Math.min(start + next.length + 1, updated.length);
    setComposerDraftText(fresh.draftKey, updated);
    rememberComposerDraftSelection(fresh.draftKey, updated, { start: cursor, end: cursor });
  };

  const closeFreshCitation = () => {
    appAtomRegistry.set(freshCitationAtom, null);
    composerEditorRef.current?.focus();
  };

  const handleUseArtifactTemplate = useStableCallback((template: CodexArtifactTemplate) => {
    const draftMessage =
      props.composerDraftKey === null ? "" : getComposerDraftSnapshot(props.composerDraftKey).text;
    const prompt = codexArtifactTemplatePromptToAppend(draftMessage, template);
    const nextDraft =
      prompt === null
        ? draftMessage
        : `${draftMessage}${leadingBoundary(draftMessage, draftMessage.length)}${prompt}`;
    if (nextDraft !== draftMessage) props.onChangeDraftMessage(nextDraft);
    requestAnimationFrame(() => {
      composerEditorRef.current?.focus();
      composerEditorRef.current?.setSelection({ start: nextDraft.length, end: nextDraft.length });
    });
  });

  const handleScrollToEnd = () => {
    void Haptics.selectionAsync();
    void scrollMessageToEnd({ animated: !reduceMotion, closeKeyboard: false }).catch(() => {
      freeze.set(false);
    });
  };

  const showScrollToEndButton = !props.draftMode && contentPresentationKind === "ready" && !isAtEnd;
  const { themeAppearance, themeVariables } = useAppearancePreferences();
  const isDarkMode = themeAppearance === "dark";

  const clearFeedLongPress = () => {
    if (feedLongPressTimerRef.current !== null) clearTimeout(feedLongPressTimerRef.current);
    feedLongPressTimerRef.current = null;
  };

  // Android drops a text selection once its row scrolls away and is recycled, so a long press
  // releases end following as a scroll would. cancelScroll alone re-arms following after a pause
  // in output; the held anchor keeps the row still until a scroll or scroll to end releases it.
  const releaseEndFollowForSelection = () => {
    clearFeedLongPress();
    const list = listRef.current;
    list?.cancelScroll();
    list?.anchorVisibleContent();
  };

  const handleFeedTouchStart = (event: GestureResponderEvent) => {
    feedTouchStartRef.current = {
      pageX: event.nativeEvent.pageX,
      pageY: event.nativeEvent.pageY,
      timestamp: event.nativeEvent.timestamp,
    };
    clearFeedLongPress();
    if (Platform.OS === "android") {
      feedLongPressTimerRef.current = setTimeout(
        releaseEndFollowForSelection,
        ANDROID_LONG_PRESS_MS,
      );
    }
  };

  const handleFeedTouchMove = (event: GestureResponderEvent) => {
    const start = feedTouchStartRef.current;
    if (!start) {
      return;
    }
    const deltaX = event.nativeEvent.pageX - start.pageX;
    const deltaY = event.nativeEvent.pageY - start.pageY;
    if (Math.hypot(deltaX, deltaY) > 8) {
      feedTouchStartRef.current = null;
      clearFeedLongPress();
    }
  };

  const handleFeedTouchEnd = (event: GestureResponderEvent) => {
    const start = feedTouchStartRef.current;
    // A busy JS thread can deliver the release before the timer runs; native timestamps still tell.
    if (
      feedLongPressTimerRef.current !== null &&
      start &&
      event.nativeEvent.timestamp - start.timestamp >= ANDROID_LONG_PRESS_MS
    ) {
      releaseEndFollowForSelection();
    }
    clearFeedLongPress();
    if (start) {
      collapseComposer();
    }
    feedTouchStartRef.current = null;
  };

  const handleFeedTouchCancel = () => {
    clearFeedLongPress();
    feedTouchStartRef.current = null;
  };

  const feedProps = {
    toolCallVisibility,
    foldBackgroundUpdates,
    windowsHost: props.serverConfig?.environment.platform.os === "windows",
    environmentId: props.environmentId,
    threadId: props.selectedThread.id,
    detailRef: props.selectedThreadDetailRef,
    workspaceRoot: props.threadCwd,
    childThreadInputs,
    activeAgentCount,
    workflowAgents,
    onOpenAgents: hasSubagents
      ? () => {
          Keyboard.dismiss();
          if (props.onOpenAgentsInspector) {
            props.onOpenAgentsInspector();
            return;
          }
          navigation.navigate("ThreadAgents", {
            environmentId: props.environmentId,
            threadId: props.selectedThread.id,
          });
        }
      : undefined,
    statusLines,
    footer: props.missingWorkspace ? (
      <MissingWorkspaceCard thread={props.selectedThread} workspace={props.missingWorkspace} />
    ) : null,
    worktreeSetup: props.worktreeSetup,
    preparingWorktree:
      props.creationState?.kind === "preparing" &&
      props.creationState.preparingWorktree &&
      !props.worktreeSetup,
    queuedMessages: props.queuedMessages,
    dispatchingMessageId: props.dispatchingMessageId,
    // A native subagent has no composer to edit a pending message in;
    // Cancel on the edit banner would discard it.
    onEditPendingMessage:
      isProviderSubagent || pendingMessageEditBlocked ? null : handleEditPendingMessage,
    contentPresentation: props.contentPresentation,
    syncing: props.syncing,
    threadTitle: props.selectedThread.title,
    latestRun: props.activityRun,
    activeWorkStartedAt: props.activeWorkStartedAt,
    runlessWorkActive: props.runlessWorkActive ?? false,
    listRef,
    freeze,
    anchorMessageId,
    openAtLastUserMessage,
    jumpToMessageId: jumpMessageLoaded ? jumpMessageId : null,
    onJumpedToMessage: () => {
      // The keyboard would cover the passage a quote's jump just highlighted.
      if (highlightJumpedCitation(selectedThreadKey)) collapseComposer();
      finishThreadMessageJump(selectedThreadKey);
    },
    contentInsetEndAdjustment: combinedContentInsetEndAdjustment,
    keyboardOffset: composerKeyboardOffset,
    sendingWithKeyboard,
    fitShortFeedToViewport: questionInFlow && !isKeyboardVisible,
    contentBottomInset: questionInFlow
      ? 0
      : estimatedOverlayHeight +
        (showFloatingStatus ? FLOATING_WORKING_CONTROL_COVERAGE : FEED_END_GAP),
    contentMaxWidth,
    historyControls: props.historyControls,
    contentSideInsets: deriveContentSideInsets(nativeMetrics),
    layoutVariant,
    usesAutomaticContentInsets: props.usesAutomaticContentInsets,
    onHeaderMaterialVisibilityChange: props.onHeaderMaterialVisibilityChange,
    onIsAtEndChange: setIsAtEnd,
    skills: selectedProviderSkills,
    canCiteInThread,
    onCiteAssistantText: canCiteAssistantText ? handleCiteAssistantText : undefined,
    onAttachPreviewFile:
      props.canOperateThread &&
      !isProviderSubagent &&
      !composerSlotHidden &&
      !props.isSavingQueuedEdit &&
      props.composerDraftKey !== null
        ? props.onAttachPreviewFile
        : undefined,
    onUseArtifactTemplate: handleUseArtifactTemplate,
  } satisfies Omit<ComponentProps<typeof ThreadFeed>, "feed">;

  return (
    <View className="flex-1" onLayout={handleScreenLayout}>
      <ThreadViewEffects
        threadRef={props.selectedThreadDetailRef}
        // Showing the thread counts as viewing it, before its live shell arrives too.
        visitRef={
          showContent && !props.draftMode
            ? { environmentId: props.environmentId, threadId: props.selectedThread.id }
            : null
        }
      />
      {!usesNativeWorkspaceColumns ? <NativeLayoutObserver onChange={setScreenMetrics} /> : null}
      {props.draftMode ? (
        props.draftMode.content(
          navigationHeaderHeight,
          liveKeyboardHeight + estimatedOverlayHeight + 24,
          draftViewportHeight,
        )
      ) : showContent ? (
        <View
          style={{ flex: 1 }}
          onTouchStart={handleFeedTouchStart}
          onTouchMove={handleFeedTouchMove}
          onTouchEnd={handleFeedTouchEnd}
          onTouchCancel={handleFeedTouchCancel}
        >
          <View
            pointerEvents="none"
            className={
              Platform.OS === "android"
                ? "absolute inset-0 bg-thread-canvas"
                : "absolute inset-0 bg-screen"
            }
          />
          <RenderErrorBoundary
            key={selectedThreadKey}
            resetKeys={[props.threadCwd]}
            renderFallback={(fallback) => (
              <RenderFailureView
                {...fallback}
                title={gt`The conversation couldn't be displayed`}
                bottomInset={estimatedOverlayHeight}
              />
            )}
          >
            <WorkspaceMutationIdProvider threadRef={props.selectedThreadDetailRef}>
              <ColumnWidth width={columnWidth}>
                <McpServerIconsProvider environmentId={props.environmentId}>
                  {props.selectedThreadFeed !== undefined ? (
                    <ThreadFeed {...feedProps} feed={props.selectedThreadFeed} />
                  ) : (
                    <ThreadTimelineFeed
                      {...feedProps}
                      pendingCreationMessage={props.pendingCreationMessage ?? null}
                      captainWorking={props.activeThreadBusy || props.activeWorkStartedAt !== null}
                      captainCounts={captainCounts(props.selectedThread, captainRequestThreads)}
                    />
                  )}
                </McpServerIconsProvider>
              </ColumnWidth>
            </WorkspaceMutationIdProvider>
          </RenderErrorBoundary>
        </View>
      ) : (
        <View className="flex-1" />
      )}

      {showContent ? (
        <ThreadBrowserFloat
          key={selectedThreadKey}
          environmentId={props.environmentId}
          threadId={props.selectedThread.id}
          enabled={serverBrowserEnabled}
          top={navigationHeaderHeight + 8}
          onOpen={openBrowserPreview}
        />
      ) : null}

      {showContent ? (
        <KeyboardStickyView
          enabled={keyboardStickyEnabled}
          pointerEvents="box-none"
          style={
            questionInFlow
              ? {
                  marginLeft: controlInsets.left,
                  marginRight: controlInsets.right,
                  marginBottom: controlInsets.bottom,
                }
              : { position: "absolute", bottom: 0, left: 0, right: 0, top: 0 }
          }
          offset={{ closed: 0, opened: composerKeyboardOffset }}
        >
          <ComposerPopoverHost
            hidden={composerSlotHidden}
            popoverHeight={composerPopoverHeight}
            inFlow={questionInFlow}
          >
            {/* The fixed sticky host gives this bottom-anchored child a stable
              coordinate space. Its top and height can then animate together
              instead of the auto-sized host jumping to Yoga's destination. */}
            <Animated.View
              pointerEvents="box-none"
              style={
                questionInFlow
                  ? (columnComposerWidthStyle ?? (isSplitLayout ? composerWidthStyle : undefined))
                  : columnComposerWidthStyle
                    ? [
                        {
                          position: "absolute",
                          bottom: controlInsets.bottom,
                          left: controlInsets.left,
                          paddingTop: FLOATING_WORKING_CONTROL_COVERAGE,
                        },
                        columnComposerWidthStyle,
                      ]
                    : [
                        {
                          position: "absolute",
                          bottom: controlInsets.bottom,
                          left: controlInsets.left,
                          right: controlInsets.right,
                          paddingTop: FLOATING_WORKING_CONTROL_COVERAGE,
                        },
                        composerWidthStyle,
                      ]
              }
            >
              {/* Android clips accessibility bounds to the parent, so the floating control's
                space stays inside this host, or TalkBack cannot reach the pill. */}
              {questionInFlow ? (
                <Animated.View pointerEvents="none" style={questionStatusSpace} />
              ) : null}
              {/* No paddingTop here: the overlay's measured height becomes the
                list's bottom inset, so any padding above the pill/composer
                pushes the resting content floor up by the same amount. */}
              <Animated.View
                ref={composerOverlayRef}
                onLayout={handleComposerOverlayLayout}
                className="w-full"
              >
                <View className="w-full self-center" style={{ maxWidth: contentMaxWidth }}>
                  <FloatingWorkingControl
                    colorScheme={isDarkMode ? "dark" : "light"}
                    status={floatingStatus}
                    extensionStatus={
                      floatingStatus !== null && floatingStatus.kind === "goal"
                        ? extensionStatus
                        : null
                    }
                    lift={floatingControlLift}
                    devicePreview={
                      devicePreviewCount > 0
                        ? { count: devicePreviewCount, onPress: openDevicePreview }
                        : null
                    }
                    browserPreview={
                      browserTabCount > 0
                        ? { count: browserTabCount, onPress: () => openBrowserPreview() }
                        : null
                    }
                    showScrollToEnd={showScrollToEndButton}
                    onScrollToEnd={handleScrollToEnd}
                    queuedCount={queuedCount}
                    onOpenQueue={() => {
                      Keyboard.dismiss();
                      navigation.navigate("ThreadQueue", {
                        environmentId: props.environmentId,
                        threadId: props.selectedThread.id,
                      });
                    }}
                  />
                  <ComposerPanels
                    className="w-full"
                    style={Platform.OS === "android" ? composerPanelsHeightStyle : undefined}
                    keyboardShouldPersistTaps="handled"
                    nestedScrollEnabled
                  >
                    {props.queuedRunEdit !== null ? (
                      <Animated.View
                        className="shrink-0"
                        entering={FadeInDown.duration(180)}
                        exiting={FadeOut.duration(120)}
                      >
                        <ComposerQueuedEditBanner
                          saving={props.isSavingQueuedEdit}
                          onCancel={() => {
                            voiceInputSession.cancel(props.composerDraftKey);
                            props.onCancelQueuedRunEdit();
                          }}
                        />
                      </Animated.View>
                    ) : null}
                    <View
                      // With the composer closed, the card pads the home indicator itself.
                      style={
                        threadHandoffClosesComposer(props.selectedThread.handoff)
                          ? { paddingBottom: composerBottomInset }
                          : undefined
                      }
                    >
                      <ThreadHandoffCard thread={props.selectedThread} />
                    </View>
                    <UsageLimitRecoveryCard
                      key={props.selectedThread.latestRun?.runId}
                      thread={props.selectedThread}
                      environmentId={props.environmentId}
                    />
                    {!isCaptain ? (
                      <ChildThreadApprovals
                        threadRef={props.selectedThreadDetailRef}
                        maxHeight={pendingUserInputMaxHeight}
                      />
                    ) : props.selectedThreadDetailRef !== null &&
                      props.activePendingUserInput === null ? (
                      // The captain's own question takes the composer's place, so its threads' wait.
                      <CaptainRequests
                        threadRef={props.selectedThreadDetailRef}
                        maxHeight={pendingUserInputMaxHeight}
                        iconColor={themeVariables["--color-icon-subtle"]}
                        onInputFocusChange={handleOwnedInputFocusChange}
                      />
                    ) : null}
                    <ThreadGuestShareBar
                      threadRef={props.selectedThreadDetailRef}
                      canOperateThread={props.canOperateThread}
                    />
                    {props.sideChats?.length ? (
                      <ThreadSideChatsRow
                        sideChats={props.sideChats}
                        onClose={props.onCloseSideChats}
                      />
                    ) : null}
                    {props.onCloseBackground && backgroundLine ? (
                      <ThreadStatusLine
                        line={backgroundLine}
                        iconColor={themeVariables["--color-icon-subtle"]}
                        onClose={props.onCloseBackground}
                      />
                    ) : null}
                    {props.feedbackSubmissions.map((submission) => (
                      <ComposerFeedback
                        key={submission.id}
                        submission={submission}
                        onDismiss={() => props.onDismissFeedback(submission.id)}
                      />
                    ))}
                    {freshSessionAvailable ? (
                      <FreshSessionNotice threadKey={selectedThreadKey} />
                    ) : null}
                    {captainDraftKey !== null && startsAsCaptain ? (
                      <CaptainDraftNotice draftKey={captainDraftKey} />
                    ) : null}
                    {props.canOperateThread ? (
                      <ManagedRuntimeModeNotice
                        threadKey={selectedThreadKey}
                        threadRuntimeMode={props.selectedThread.runtimeMode}
                        supportedRuntimeModes={
                          props.serverConfig?.providers.find(
                            (provider) =>
                              provider.instanceId ===
                              props.selectedThread.modelSelection.instanceId,
                          )?.supportedRuntimeModes
                        }
                        policy={props.serverConfig?.managedPolicy}
                      />
                    ) : null}
                    {composerError !== null ? (
                      <Animated.View
                        className="shrink-0"
                        entering={FadeInDown.duration(180)}
                        exiting={FadeOut.duration(120)}
                      >
                        <ComposerErrorNotice
                          message={composerError}
                          onDismiss={() => clearThreadComposerError(selectedThreadKey)}
                        />
                      </Animated.View>
                    ) : null}
                    {usageLimitsReport && activeUserInputRequestId === null ? (
                      <Animated.View
                        className="shrink-0 px-4"
                        style={{ paddingBottom: USAGE_LIMITS_PANEL_GAP }}
                        onLayout={handleUsageLimitsLayout}
                        entering={FadeInDown.duration(220)}
                        exiting={FadeOut.duration(140)}
                      >
                        <ComposerUsageLimits
                          report={usageLimitsReport}
                          environmentId={props.environmentId}
                          maxHeight={usageLimitsMaxHeight}
                          onClose={dismissUsageLimits}
                        />
                      </Animated.View>
                    ) : null}
                    {props.creationState?.kind === "failed" ? (
                      <Animated.View
                        className="shrink-0 px-4"
                        style={{ paddingBottom: composerBottomInset }}
                        entering={FadeInDown.duration(220)}
                        exiting={FadeOut.duration(140)}
                      >
                        <ThreadCreationFailedCard
                          reason={props.creationState.reason}
                          onEditTask={props.creationState.onEditTask}
                        />
                      </Animated.View>
                    ) : null}
                    <ReadAloudBar
                      environmentId={props.environmentId}
                      threadId={props.selectedThread.id}
                    />
                    {props.activePendingApproval || props.activePendingUserInput ? (
                      <Animated.View
                        className="shrink-0 gap-3 px-4 pb-3"
                        style={
                          activeUserInputRequestId !== null
                            ? { paddingBottom: composerBottomInset }
                            : undefined
                        }
                        onLayout={
                          Platform.OS === "ios"
                            ? (event) => userInputPanelsTop.set(event.nativeEvent.layout.y)
                            : undefined
                        }
                        entering={FadeInDown.duration(220)}
                        exiting={FadeOut.duration(140)}
                      >
                        {props.activePendingApproval ? (
                          <Animated.ScrollView
                            key={props.activePendingApproval.requestId}
                            style={approvalHeightStyle}
                            keyboardShouldPersistTaps="handled"
                            nestedScrollEnabled
                          >
                            <PendingApprovalCard
                              environmentId={props.environmentId}
                              canOperateThread={props.canOperateThread}
                              approval={props.activePendingApproval}
                              respondingApprovalId={props.respondingApprovalId}
                              onRespond={props.onRespondToApproval}
                            />
                          </Animated.ScrollView>
                        ) : null}
                        {props.activePendingUserInput ? (
                          <PendingUserInputCard
                            environmentId={props.environmentId}
                            threadId={props.selectedThread.id}
                            workspaceRoot={props.threadCwd}
                            canOperateThread={props.canOperateThread}
                            pendingUserInput={props.activePendingUserInput}
                            maxHeight={pendingUserInputMaxHeight}
                            collapsed={userInputCollapsed}
                            onToggleCollapsed={handleToggleUserInputCollapsed}
                            onStopThread={props.onStopThread}
                            cardProgress={userInputCardProgress}
                            cardCoverage={userInputCardCoverage}
                            onLayout={
                              Platform.OS === "ios"
                                ? (event) => userInputCardTop.set(event.nativeEvent.layout.y)
                                : undefined
                            }
                            onInputFocusChange={handleOwnedInputFocusChange}
                            drafts={props.activePendingUserInputDrafts}
                            answers={props.activePendingUserInputAnswers}
                            respondingUserInputId={props.respondingUserInputId}
                            onSelectOption={props.onSelectUserInputOption}
                            onChangeCustomAnswer={props.onChangeUserInputCustomAnswer}
                            onSubmit={props.onSubmitUserInput}
                            onDismiss={props.onDismissUserInput}
                          />
                        ) : null}
                      </Animated.View>
                    ) : null}
                  </ComposerPanels>
                </View>

                <View style={composerSlotHidden ? { display: "none" } : undefined}>
                  {isProviderSubagent ? (
                    <View
                      className="self-center px-3 pt-1.5"
                      style={{
                        width: "100%",
                        maxWidth: contentMaxWidth,
                        paddingBottom: composerBottomInset + 6,
                      }}
                    >
                      <ProviderSubagentBar
                        provider={providerSubagentProvider ?? null}
                        modelLabel={
                          providerSubagentCatalogModel?.name ??
                          formatModelSlugName(props.selectedThread.modelSelection.model)
                        }
                        effortLabel={formatModelSelectionEffort(
                          props.selectedThread.modelSelection,
                          providerSubagentProvider?.models,
                          reportedModelSelection,
                        )}
                        environmentId={props.environmentId}
                        status={props.providerSubagentStatus ?? null}
                        inspect={
                          providerSubagentProvider?.driver === "antigravity"
                            ? {
                                environmentId: props.environmentId,
                                threadId: props.selectedThread.id,
                              }
                            : null
                        }
                        onOpenParent={
                          props.selectedThread.lineage.parentThreadId === null
                            ? null
                            : () =>
                                openLinkedThread({
                                  environmentId: String(props.environmentId),
                                  threadId: String(props.selectedThread.lineage.parentThreadId),
                                })
                        }
                      />
                    </View>
                  ) : (
                    <>
                      {runningCaptain !== null ? (
                        <View
                          className="self-center"
                          style={{ width: "100%", maxWidth: contentMaxWidth }}
                        >
                          <CaptainWorkerBar
                            captainTitle={runningCaptain.title}
                            onRemove={
                              props.canOperateThread &&
                              canRemoveFromCaptain(props.selectedThread.source, runningCaptain.id)
                                ? () =>
                                    void moveThreadToCaptain(
                                      props.selectedThread,
                                      {
                                        from: {
                                          environmentId: runningCaptain.environmentId,
                                          threadId: runningCaptain.id,
                                        },
                                      },
                                      messages,
                                    )
                                : undefined
                            }
                            onOpenCaptain={() =>
                              openLinkedThread({
                                environmentId: String(runningCaptain.environmentId),
                                threadId: String(runningCaptain.id),
                              })
                            }
                          />
                        </View>
                      ) : null}
                      <ThreadComposer
                        isDraft={Boolean(props.draftMode)}
                        canOperateThread={props.canOperateThread}
                        reportedModelSelection={reportedModelSelection}
                        editorRef={composerEditorRef}
                        promptSuggestion={
                          props.draftMode ||
                          !props.canOperateThread ||
                          props.activePendingApproval !== null ||
                          props.activePendingUserInput !== null
                            ? null
                            : (props.promptSuggestion ?? null)
                        }
                        placeholder={
                          props.activePendingApproval
                            ? props.activePendingApproval.supportsFeedback
                              ? gt`Send feedback to decline this request`
                              : gt`Send a message to decline and redirect the agent`
                            : gt`Ask anything`
                        }
                        contentMaxWidth={contentMaxWidth}
                        draftControls={props.draftMode?.controls(draftViewportHeight)}
                        commandMenuStyle={commandMenuStyle}
                        connectionState={props.connectionStateLabel}
                        environmentLabel={props.environmentLabel}
                        selectedThread={props.selectedThread}
                        compactBeforeSend={props.compactBeforeSend ?? null}
                        hasCompactableConversation={
                          hasCompactableConversation && !props.isCompacting
                        }
                        onForkLatest={forkTarget && !forking ? forkLatest : undefined}
                        {...(freshSessionAvailable
                          ? {
                              onFreshSession: () => setFreshSessionPending(selectedThreadKey, true),
                            }
                          : {})}
                        onBecomeCaptain={becomeCaptain}
                        offersSideChat={props.offersSideChat && canRunThreadCommand}
                        serverConfig={props.serverConfig}
                        queueCount={props.selectedThreadQueueCount}
                        activeThreadBusy={props.activeThreadBusy}
                        approvalsToDecline={
                          props.activePendingUserInput === null
                            ? props.activePendingApprovals
                            : undefined
                        }
                        canStopThread={props.canStopThread}
                        environmentId={props.environmentId}
                        projectCwd={props.threadCwd ?? props.projectWorkspaceRoot}
                        // Keep follow-ups in the draft until server creation succeeds, or rejection strands them in the outbox.
                        sendBlockedReason={
                          props.draftMode
                            ? props.draftMode.sendBlockedReason
                            : props.missingWorkspace && props.queuedRunEdit === null
                              ? gt`Workspace folder missing`
                              : props.creationState?.kind === "preparing" &&
                                  !props.creationState.serverOwned
                                ? gt`Starting the task…`
                                : null
                        }
                        interactionLocked={props.draftMode?.interactionLocked}
                        draftKey={props.composerDraftKey ?? undefined}
                        followUpBehavior={
                          props.activePendingApprovals.length > 0 &&
                          props.activePendingUserInput === null
                            ? "steer"
                            : props.followUpBehavior
                        }
                        canSteerActiveTurn={props.canSteerActiveTurn}
                        hidden={composerSlotHidden}
                        queuedEdit={
                          props.queuedRunEdit === null
                            ? null
                            : {
                                edit: props.queuedRunEdit,
                                saving: props.isSavingQueuedEdit,
                                onRemoveExistingAttachment: props.onRemoveQueuedEditAttachment,
                              }
                        }
                        bottomInset={composerBottomInset}
                        rowRef={composerRowRef}
                        rowHeight={composerRowHeight}
                        onChangeDraftMessage={props.onChangeDraftMessage}
                        onPickDraftMedia={props.onPickDraftMedia}
                        onPickDraftFiles={props.onPickDraftFiles}
                        onNativePasteImages={props.onNativePasteImages}
                        onNativePasteText={props.onNativePasteText}
                        onRemoveDraftImage={props.onRemoveDraftImage}
                        onStopThread={props.onStopThread}
                        onResumeQueue={props.onResumeQueue}
                        onSendMessage={handleSendMessage}
                        onShowUsageLimits={showUsageLimits}
                        canSwitchProvider={props.canSwitchThreadProvider}
                        onHeightChange={handleComposerHeightChange}
                        onEditorFocusChange={handleOwnedInputFocusChange}
                      />
                    </>
                  )}
                </View>
              </Animated.View>
            </Animated.View>
          </ComposerPopoverHost>
        </KeyboardStickyView>
      ) : null}
      {goalSheetOpen ? (
        <ThreadGoalSheet
          presentation={goalPresentation}
          actionsDisabled={goalActionsDisabled}
          onClose={() => setGoalSheetThreadKey(null)}
          {...(canResumeGoal ? { onResume: () => void runGoalCommand("/goal resume") } : {})}
          {...(canClearGoal ? { onClear: () => void runGoalCommand("/goal clear") } : {})}
        />
      ) : null}
      {freshCitation ? (
        <AssistantCitationSheet
          citation={freshCitation.citation}
          threadRef={props.selectedThreadDetailRef}
          justCited
          onClose={closeFreshCitation}
          onCommentChange={(comment) =>
            replaceFreshCitation(freshCitation, freshCitationSource(freshCitation, comment))
          }
          canChangeComment={(comment) => {
            const { text } = getComposerDraftSnapshot(freshCitation.draftKey);
            const start = freshCitationStart(text, freshCitation);
            if (start === null) return true;
            return assistantCitationDraftWithinLimit(
              text.slice(0, start) +
                freshCitationSource(freshCitation, comment) +
                text.slice(start + freshCitation.source.length),
            );
          }}
        />
      ) : null}
      <CaptainUndoToast bottom={composerOverlapHeight + 12} besideList={isSplitLayout} />
    </View>
  );
}
